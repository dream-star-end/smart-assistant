/** Browser adapters for templates, graph editing, runs and director SSE. */
import { sendJson } from '../http/primitives.js'
import { HttpError, readJsonBody } from '../transport/requestBody.js'
import {
  type StudioRequest,
  UUID,
  bodyRecord,
  isHttpDisconnected,
  notFound,
} from './httpContext.js'
import { getStudioVoiceService } from './voices/index.js'
import { DIRECTOR_BODY_BYTES } from './workflow/directorAttachments.js'
import { streamStudioDirector } from './workflow/directorStream.js'
import { enqueueWorkflowRun } from './workflow/runner.js'
import {
  type StudioWorkflowStore,
  type WorkflowGraphPatch,
  validateWorkflowPatchKeys,
} from './workflow/store.js'
import type { DirectorReference } from './workflow/types.js'

const WORKFLOW_RE = new RegExp(`^/projects/(${UUID})/workflow(?:/(run|receipt|apply-template))?$`)
const WORKFLOW_NODE_TAKES_RE = new RegExp(`^/projects/(${UUID})/workflow/nodes/(${UUID})/takes$`)
const WORKFLOW_NODE_SELECT_RE = new RegExp(
  `^/projects/(${UUID})/workflow/nodes/(${UUID})/select-take$`,
)
const WORKFLOW_TEMPLATE_RE = new RegExp(`^/workflow-templates(?:/(${UUID}))?$`)
const DIRECTOR_ROUTE_RE = new RegExp(`^/projects/(${UUID})/director/(turns|stream)$`)

function workflowStore({ studio }: StudioRequest): StudioWorkflowStore {
  if (!studio.workflowStore)
    throw new HttpError(503, 'STUDIO_WORKFLOW_OFF', 'workflow store is not available')
  return studio.workflowStore
}

async function handleTemplate(ctx: StudioRequest, templateId?: string): Promise<void> {
  const {
    req,
    res,
    method,
    user: { id: uid },
  } = ctx
  const store = workflowStore(ctx)
  if (!templateId && method === 'GET') {
    sendJson(res, 200, await store.listTemplates(uid))
    return
  }
  if (!templateId && method === 'POST') {
    const body = bodyRecord(await readJsonBody(req))
    const template = await store.saveTemplate(uid, {
      name: String(body.name ?? ''),
      description: typeof body.description === 'string' ? body.description : undefined,
      category: typeof body.category === 'string' ? body.category : undefined,
      projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
      graph:
        body.graph && typeof body.graph === 'object'
          ? (body.graph as Parameters<StudioWorkflowStore['saveTemplate']>[1]['graph'])
          : undefined,
    })
    sendJson(res, 201, { template })
    return
  }
  if (templateId && method === 'DELETE') {
    await store.deleteTemplate(uid, templateId)
    sendJson(res, 200, { ok: true })
    return
  }
  throw notFound()
}

async function handleNodeTakes(
  ctx: StudioRequest,
  projectId: string,
  nodeId: string,
): Promise<void> {
  const {
    req,
    res,
    method,
    url,
    user: { id: uid },
  } = ctx
  const store = workflowStore(ctx)
  if (method === 'GET') {
    const before = url.searchParams.get('before') || undefined
    sendJson(res, 200, await store.listNodeTakes(uid, projectId, nodeId, before))
    return
  }
  const body = bodyRecord(await readJsonBody(req))
  const takeId = typeof body.takeId === 'string' ? body.takeId : ''
  sendJson(res, 200, await store.selectNodeTake(uid, projectId, nodeId, takeId))
}

async function runWorkflow(
  { req, res, studio, user }: StudioRequest,
  store: StudioWorkflowStore,
  projectId: string,
  lookup: boolean,
): Promise<void> {
  if (!studio.pool || !studio.providers)
    throw new HttpError(503, 'STUDIO_ORCHESTRATOR_OFF', 'workflow runner is not configured')
  const body = bodyRecord(await readJsonBody(req))
  const mode =
    body.mode === 'single' || body.mode === 'downstream' || body.mode === 'dirty'
      ? body.mode
      : 'dirty'
  const receiptOnly = lookup || body.receiptOnly === true
  const nodeId = typeof body.nodeId === 'string' ? body.nodeId : undefined
  const nodeIds = Array.isArray(body.nodeIds)
    ? body.nodeIds.filter((x): x is string => typeof x === 'string')
    : undefined
  const result = await enqueueWorkflowRun({
    pool: studio.pool,
    store,
    providers: studio.providers,
    creative: studio.creative,
    userId: user.id,
    projectId,
    mode,
    nodeId,
    nodeIds,
    restrictToNodeIds: body.restrictToNodeIds === true,
    ...(body.expectedRevisionId !== undefined ? { expectedRevisionId: body.expectedRevisionId === null
      ? null : typeof body.expectedRevisionId === 'string' ? body.expectedRevisionId : '' } : {}),
    receiptOnly,
    ...(body.operationId !== undefined ? {operationId: typeof body.operationId === 'string' ? body.operationId : ''} : {}),
  })
  if (!receiptOnly) studio.orchestrator?.kick(projectId)
  sendJson(res, receiptOnly ? 200 : 202, result)
}

async function handleGraph(ctx: StudioRequest, projectId: string, action?: string): Promise<void> {
  const {
    req,
    res,
    method,
    user: { id: uid },
  } = ctx
  const store = workflowStore(ctx)
  if (!action && method === 'GET') {
    sendJson(res, 200, await store.getGraph(uid, projectId))
    return
  }
  if (!action && method === 'PATCH') {
    const body = validateWorkflowPatchKeys(
      bodyRecord(await readJsonBody(req)),
    ) as WorkflowGraphPatch
    sendJson(res, 200, await store.patchGraph(uid, projectId, body, undefined, 'user'))
    return
  }
  if (action === 'apply-template' && method === 'POST') {
    const body = bodyRecord(await readJsonBody(req))
    const templateId = typeof body.templateId === 'string' ? body.templateId : ''
    const replace = body.replace !== false
    sendJson(res, 200, await store.applyTemplate(uid, projectId, templateId, replace))
    return
  }
  if ((action === 'run' || action === 'receipt') && method === 'POST') {
    return runWorkflow(ctx, store, projectId, action === 'receipt')
  }
  throw notFound()
}

function directorReferences(body: Record<string, unknown>): DirectorReference[] {
  if (Array.isArray(body.references)) return body.references as DirectorReference[]
  if (!Array.isArray(body.selectedNodeIds)) return []
  return body.selectedNodeIds
    .filter((id): id is string => typeof id === 'string')
    .map((id) => ({ key: `node:${id}`, kind: 'node', label: id, nodeId: id }))
}

async function handleDirector(
  { req, res, studio, user, method, tracker }: StudioRequest,
  projectId: string,
  action: string,
): Promise<void> {
  if (!studio.workflowStore || !studio.pool)
    throw new HttpError(503, 'STUDIO_WORKFLOW_OFF', 'director workflow store is not available')
  if (action === 'turns' && method === 'GET') {
    const turns = await studio.workflowStore.listDirectorTurns(user.id, projectId)
    sendJson(res, 200, { turns })
    return
  }
  if (action !== 'stream' || method !== 'POST') throw notFound()
  // Up to 24k document characters + 8k instruction + canvas references (UTF-8).
  // Media bytes still go exclusively through the bounded project upload route.
  const body = bodyRecord(await readJsonBody(req, DIRECTOR_BODY_BYTES))
  const text = typeof body.text === 'string' ? body.text.trim() : ''
  if (!text) throw new HttpError(400, 'BAD_REQUEST', 'text is required')
  const references = directorReferences(body)
  if (isHttpDisconnected(req, res)) return
  const release = tracker.begin('studio', res)
  const ac = new AbortController()
  const onClose = () => ac.abort()
  req.on('close', onClose)
  res.on('close', onClose)
  try {
    await streamStudioDirector({
      req,
      res,
      pool: studio.pool,
      store: studio.workflowStore,
      blobs: studio.blobs,
      compose: studio.compose,
      providers: studio.providers,
      creative: studio.creative,
      voiceService: getStudioVoiceService(studio),
      grok: studio.grok,
      catalog: studio.catalog,
      userId: user.id,
      userRole: user.role,
      projectId,
      text,
      model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined,
      references,
      signal: ac.signal,
      kick: (pid) => studio.orchestrator?.kick(pid),
    })
  } finally {
    req.off('close', onClose)
    res.off('close', onClose)
    release()
  }
}

/** A matched handler owns the response, including its error and disconnect paths.
 * Template, graph and director availability is checked even for an unsupported verb;
 * node-take routes, in contrast, match both path and verb before testing availability.
 */
export function matchWorkflowRoute(ctx: StudioRequest): Promise<void> | undefined {
  const { path, method } = ctx
  const template = WORKFLOW_TEMPLATE_RE.exec(path)
  if (template) return handleTemplate(ctx, template[1])

  const takes = WORKFLOW_NODE_TAKES_RE.exec(path)
  if (takes && method === 'GET') return handleNodeTakes(ctx, takes[1]!, takes[2]!)
  const select = WORKFLOW_NODE_SELECT_RE.exec(path)
  if (select && method === 'POST') return handleNodeTakes(ctx, select[1]!, select[2]!)

  const graph = WORKFLOW_RE.exec(path)
  if (graph) return handleGraph(ctx, graph[1]!, graph[2])
  const director = DIRECTOR_ROUTE_RE.exec(path)
  if (director) return handleDirector(ctx, director[1]!, director[2]!)
}

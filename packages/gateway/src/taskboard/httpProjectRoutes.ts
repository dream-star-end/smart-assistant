/**
 * Taskboard `/api/board/projects*` HTTP route handlers extracted from `taskboard/http.ts`
 * (OCV5-1185 P2-1C).
 */
import type { ServerResponse } from 'node:http'
import {
  commitProjectSkillOverlay,
  parseBoardProjectId,
  parseProjectWorkspace,
  paths,
  resolveProjectCwd,
  writeProjectInstructions,
} from '@openclaude/storage'
import { previewProjectContext, summarizeProjectContext } from '../projectContextPreview.js'
import {
  type TaskboardDb,
  TaskboardNotFound,
  TaskboardValidationError,
} from './db/index.js'
import { getDefaultPipeline, listPipelines, listStages } from './db/pipelines.js'
import {
  archiveProject,
  createProject,
  getProject,
  listProjects,
  updateProject,
} from './db/projects.js'
import { listBuiltinPipelineTemplates, seedDefaultPipelines } from './db/seed.js'
import { applyTemplates } from './db/templates.js'
import { countTicketsByTypeForBoardDefault, listTickets } from './db/tickets.js'
import {
  type Actor,
  type Ticket,
  type TicketType,
  normalizeTicketType,
} from './domain.js'
import { assertTemplatesValidForApply } from './httpPipelines.js'
import {
  type TaskboardHttpContext,
  asNullableNumber,
  asNullableString,
  asString,
  asStringArray,
  isUniqueConstraint,
  resolveProject,
  sendError,
  sendJson,
} from './httpShared.js'
import { decorateTicketMoves, toMoveStageRef } from './httpValidators.js'
import {
  listProjectWorkspaceDir,
  openProjectWorkspaceFile,
  resolveProjectWorkspaceRoot,
} from './projectWorkspaceFiles.js'

const WORKSPACE_ERROR_STATUS: Record<string, number> = {
  no_workspace: 404,
  invalid_path: 400,
  not_found: 404,
  not_directory: 400,
  not_file: 400,
  too_large: 413,
}

export async function ensureReservedProjectIfNeeded(
  db: TaskboardDb,
  rawId: string,
): Promise<void> {
  const scopedId = parseBoardProjectId(rawId)
  if ('present' in scopedId && scopedId.present && scopedId.value && !getProject(db, scopedId.value)) {
    const { resolveTurnProjectContext } = await import('../projectContextRuntime.js')
    await resolveTurnProjectContext({ boardProjectId: scopedId.value }).catch(() => null)
  }
}

export async function handleEnsureProject(
  res: ServerResponse,
  db: TaskboardDb,
  rawId: string,
): Promise<void> {
  const id = parseBoardProjectId(rawId)
  if (!('present' in id) || !id.present || !id.value) {
    sendError(res, 400, 'invalid project id')
    return
  }
  const { resolveTurnProjectContext } = await import('../projectContextRuntime.js')
  await resolveTurnProjectContext({ boardProjectId: id.value })
  const project = getProject(db, id.value)
  if (!project) throw new TaskboardNotFound('project', id.value)
  sendJson(res, 200, { project })
}

export function handleListProjects(res: ServerResponse, url: URL, db: TaskboardDb): void {
  const includeArchived = url.searchParams.get('includeArchived') === 'true'
  sendJson(res, 200, { items: listProjects(db, { includeArchived }) })
}

export async function handleCreateProject(
  res: ServerResponse,
  body: Record<string, unknown>,
  db: TaskboardDb,
  actor: Actor,
  ctx: TaskboardHttpContext,
): Promise<void> {
  const key = asString(body.key)
  const name = asString(body.name)
  if (!key || !name) throw new TaskboardValidationError('key and name are required')
  const templateIds = asStringArray(body.templateIds)
  const executionAgentId = asNullableString(body.executionAgentId)?.trim() || null
  if (
    actor !== 'human' &&
    (Object.hasOwn(body, 'executionAgentId') ||
      (templateIds !== undefined && templateIds.length > 0))
  ) {
    sendError(res, 403, 'forbidden', { code: 'forbidden' })
    return
  }
  const options = { executionAgentId }
  const selectedTemplates =
    templateIds ?? listBuiltinPipelineTemplates().map((template) => template.id)
  const validated =
    actor === 'human' && selectedTemplates.length > 0
      ? await assertTemplatesValidForApply(db, selectedTemplates, ctx, options)
      : null
  try {
    const created = db.transaction(() => {
      validated?.assertUnchanged()
      const project = createProject(db, {
        key,
        name,
        description: asNullableString(body.description) ?? null,
        workspace: asNullableString(body.workspace) ?? null,
        workspaceSpec: parseProjectWorkspace(body.workspaceSpec),
        labels: asStringArray(body.labels) ?? [],
      })
      if (templateIds === undefined) {
        seedDefaultPipelines(db, project.id, undefined, options)
      } else if (templateIds.length > 0) {
        applyTemplates(db, project.id, validated?.templateIds ?? templateIds, options)
      }
      return project
    })()
    sendJson(res, 201, { ok: true, project: created })
  } catch (err) {
    if (isUniqueConstraint(err, 'tb_project.key') || isUniqueConstraint(err, 'key')) {
      sendError(res, 409, 'project key already exists')
      return
    }
    throw err
  }
}

export async function handleProjectWorkspace(
  res: ServerResponse,
  url: URL,
  db: TaskboardDb,
  idOrKey: string,
  file: boolean,
): Promise<void> {
  const project = resolveProject(db, idOrKey)
  if (!project) throw new TaskboardNotFound('project', idOrKey)
  const root = resolveProjectWorkspaceRoot(project)
  if (!root.ok) return sendError(res, 404, root.error)
  const rel = url.searchParams.get('path') ?? ''
  if (!file) {
    const listed = await listProjectWorkspaceDir(root.root, rel)
    if (!listed.ok) {
      return sendError(res, WORKSPACE_ERROR_STATUS[listed.error] ?? 400, listed.error)
    }
    return sendJson(res, 200, { kind: root.kind, shared: root.kind === 'default', ...listed })
  }
  const opened = await openProjectWorkspaceFile(root.root, rel)
  if (!opened.ok) {
    return sendError(res, WORKSPACE_ERROR_STATUS[opened.error] ?? 400, opened.error)
  }
  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-length': String(opened.size),
    'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(opened.name)}`,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  })
  if (opened.size === 0) {
    await opened.handle.close().catch(() => {})
    res.end()
    return
  }
  const stream = opened.handle.createReadStream({ end: opened.size - 1 })
  stream.on('error', () => res.destroy())
  stream.pipe(res)
}

export function handleGetProject(res: ServerResponse, db: TaskboardDb, idOrKey: string): void {
  const project = resolveProject(db, idOrKey)
  if (!project) throw new TaskboardNotFound('project', idOrKey)
  sendJson(res, 200, { project })
}

export async function handlePatchProject(
  res: ServerResponse,
  body: Record<string, unknown>,
  db: TaskboardDb,
  idOrKey: string,
): Promise<void> {
  const project = resolveProject(db, idOrKey)
  if (!project) throw new TaskboardNotFound('project', idOrKey)
  const workspaceSpec =
    body.workspaceSpec === undefined ? undefined : parseProjectWorkspace(body.workspaceSpec)
  if (body.workspaceSpec !== undefined && body.workspaceSpec !== null && !workspaceSpec) {
    throw new TaskboardValidationError('invalid workspaceSpec')
  }
  if (workspaceSpec) {
    const cwd = resolveProjectCwd(workspaceSpec, project.id)
    if (!cwd.ok) {
      throw new TaskboardValidationError(
        `workspaceSpec rejected: ${cwd.error} (${cwd.detail}). 项目数据目录 ~/.openclaude/projects 不能当工作区；仅允许 workspace/ 或 repos/ 下的绝对路径。`,
      )
    }
  }
  const updated = updateProject(db, project.id, {
    name: asString(body.name),
    description: asNullableString(body.description),
    workspace: asNullableString(body.workspace),
    workspaceSpec,
    labels: asStringArray(body.labels),
    archivedAt: asNullableNumber(body.archivedAt),
  })
  if (workspaceSpec !== undefined) {
    const { incrementProjectContextVersion } = await import('@openclaude/storage')
    await incrementProjectContextVersion(project.id).catch(() => {})
  }
  sendJson(res, 200, { ok: true, project: updated })
}

export async function handleGetProjectContext(
  res: ServerResponse,
  db: TaskboardDb,
  idOrKey: string,
): Promise<void> {
  const project = resolveProject(db, idOrKey)
  if (!project) throw new TaskboardNotFound('project', idOrKey)
  sendJson(res, 200, await summarizeProjectContext(project.id, db))
}

export async function handlePreviewProjectContext(
  res: ServerResponse,
  db: TaskboardDb,
  idOrKey: string,
  agentId?: string | null,
): Promise<void> {
  const project = resolveProject(db, idOrKey)
  if (!project) throw new TaskboardNotFound('project', idOrKey)
  sendJson(
    res,
    200,
    await previewProjectContext({
      boardProjectId: project.id,
      agentId: agentId && /^[A-Za-z0-9_-]{1,64}$/.test(agentId) ? agentId : undefined,
    }),
  )
}

export async function handlePutProjectContext(
  res: ServerResponse,
  body: Record<string, unknown>,
  db: TaskboardDb,
  actor: Actor,
  idOrKey: string,
): Promise<void> {
  const project = resolveProject(db, idOrKey)
  if (!project) throw new TaskboardNotFound('project', idOrKey)
  const expectedVersion = asNullableNumber(body.expectedVersion)
  if (expectedVersion == null || !Number.isFinite(expectedVersion)) {
    throw new TaskboardValidationError('expectedVersion is required')
  }
  if (body.instructions !== undefined) {
    const text = body.instructions === null ? null : (asString(body.instructions) ?? '')
    const written = await writeProjectInstructions(project.id, text, expectedVersion, {
      key: project.key,
    })
    if (!written.ok) {
      sendError(res, written.error === 'version_conflict' ? 409 : 400, written.error, {
        current: written.current ?? null,
      })
      return
    }
    sendJson(res, 200, { ok: true, context: written.snapshot })
    return
  }
  if (Array.isArray(body.skillNames)) {
    if (actor !== 'human') {
      sendError(res, 403, 'human approval required', { code: 'human_required' })
      return
    }
    const names = body.skillNames.filter((n): n is string => typeof n === 'string')
    const written = await commitProjectSkillOverlay(project.id, names, expectedVersion, {
      sourceFor: (name) => `${paths.sharedSkillsDir}/${name}`,
      db,
      actor: 'user:default',
    })
    if (!written.ok) {
      sendError(res, written.error === 'version_conflict' ? 409 : 400, written.error, {
        current: written.current ?? null,
      })
      return
    }
    sendJson(res, 200, { ok: true, context: written.snapshot })
    return
  }
  throw new TaskboardValidationError('instructions or skillNames required')
}

export function handleDeleteProject(res: ServerResponse, db: TaskboardDb, idOrKey: string): void {
  const project = resolveProject(db, idOrKey)
  if (!project) throw new TaskboardNotFound('project', idOrKey)
  const archived = archiveProject(db, project.id)
  sendJson(res, 200, { ok: true, project: archived })
}

export function handleProjectBoard(
  res: ServerResponse,
  url: URL,
  db: TaskboardDb,
  idOrKey: string,
): void {
  const project = resolveProject(db, idOrKey)
  if (!project) throw new TaskboardNotFound('project', idOrKey)
  const requested = url.searchParams.get('ticketType')
  let ticketType: TicketType
  if (requested) {
    const typeRes = normalizeTicketType(requested)
    if (!typeRes.ok) throw new TaskboardValidationError(typeRes.message)
    ticketType = typeRes.value
  } else {
    ticketType = pickDefaultTicketType(db, project.id)
  }
  const pipeline = getDefaultPipeline(db, project.id, ticketType)
  if (!pipeline) throw new TaskboardNotFound('pipeline', `${project.id}:${ticketType}`)
  const stages = listStages(db, pipeline.id)
  const listed = listTickets(db, { projectId: project.id, type: ticketType, limit: 200, offset: 0 })
  const ofType = listed.items
  const stageRefs = stages.map(toMoveStageRef)
  const decorate = (ticket: Ticket) => decorateTicketMoves(db, ticket, stageRefs)
  const inbox = ofType.filter((t) => t.status === 'waiting_human').map(decorate)
  const backlogTickets = ofType.filter((t) => t.status === 'backlog').map(decorate)
  sendJson(res, 200, {
    project,
    pipeline,
    ticketType,
    columns: stages.map((stage) => ({
      stage,
      tickets: ofType
        .filter(
          (t) =>
            t.stageId === stage.id &&
            t.status !== 'backlog' &&
            t.status !== 'waiting_human' &&
            t.status !== 'done' &&
            t.status !== 'canceled',
        )
        .map(decorate),
    })),
    inbox,
    backlog: { tickets: backlogTickets },
  })
}

function pickDefaultTicketType(db: TaskboardDb, projectId: string): TicketType {
  const { inPipeline, backlog } = countTicketsByTypeForBoardDefault(db, projectId)
  const pipes = listPipelines(db, projectId)
  const pickMax = (counts: Record<TicketType, number>): TicketType | null => {
    let best: TicketType | null = null
    let bestN = 0
    for (const pipe of pipes) {
      if (!pipe.ticketType) continue
      const n = counts[pipe.ticketType] ?? 0
      if (n > bestN) {
        best = pipe.ticketType
        bestN = n
      }
    }
    return bestN > 0 ? best : null
  }
  return (
    pickMax(inPipeline) ?? pickMax(backlog) ?? pipes.find((p) => p.ticketType)?.ticketType ?? 'bug'
  )
}

/**
 * Taskboard HTTP Router Shell (`/api/board/*`, OCV5-1185 P2-1C).
 *
 * Delegates route groups and validators to `./httpValidators.ts`, `./httpProjectRoutes.ts`,
 * `./httpTicketRoutes.ts`, `./httpTicketMoveRoutes.ts`, `./httpRelationAndRunRoutes.ts`,
 * `./httpPipelines.ts`, and `./httpBoardAdmin.ts`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { verifyJwt } from '../security/sessionToken.js'
import type { TaskboardDb } from './db/index.js'
import { removeRelation } from './db/relations.js'
import { type TaskboardSettings, type TaskboardUsage, getSettings } from './db/settings.js'
import type { Actor } from './domain.js'
import {
  handleApplyTemplate, handleCostStats, handleCreateTemplate, handleDeleteTemplate,
  handleGetSettings, handleGetTemplate, handleListAgents, handleListTemplates,
  handlePatchSettings, handleWeeklyReport,
} from './httpBoardAdmin.js'
import {
  handleCreatePipeline, handleCreateStage, handleGetPipeline, handleGetRun, handleGetStage,
  handleListPipelines, handleListStages, handlePatchPipeline, handlePatchStage, handleReorderStages,
} from './httpPipelines.js'
import {
  ensureReservedProjectIfNeeded, handleCreateProject, handleDeleteProject, handleEnsureProject,
  handleGetProject, handleGetProjectContext, handleListProjects, handlePatchProject,
  handlePreviewProjectContext, handleProjectBoard, handleProjectWorkspace, handlePutProjectContext,
} from './httpProjectRoutes.js'
import {
  type PatrolExecutionHandler, type PatrolExecutionJob, type TicketCollection,
  enqueuePatrolExecution, handleGetRunContext, handleTicketCollection, setPatrolExecutionHandler,
} from './httpRelationAndRunRoutes.js'
import { type BoardAgent, type TaskboardHttpContext, sendError, sendJson } from './httpShared.js'
import {
  type TicketAction, handleCreateTicket, handleGetTicket, handleListTickets,
  handlePatchTicket, handleTicketAction,
} from './httpTicketRoutes.js'
import {
  TASKBOARD_MAX_BODY_BYTES, actorIdOf, mapHttpError, readJsonBody, resolveDb, urlOf,
} from './httpValidators.js'
import { dispatchProjectMemory } from './projectMemoryHttp.js'

export { TASKBOARD_MAX_BODY_BYTES, enqueuePatrolExecution, setPatrolExecutionHandler }
export type {
  BoardAgent, PatrolExecutionHandler, PatrolExecutionJob,
  TaskboardHttpContext, TaskboardSettings, TaskboardUsage,
}

const TICKET_ACTIONS = [
  'ready', 'claim', 'advance', 'block', 'approve', 'reject',
  'done', 'cancel', 'comment', 'patrol', 'stop', 'move',
] as const

const TICKET_COLLECTIONS = ['runs', 'relations', 'comments', 'activity', 'timeline'] as const

export interface ResolveActorOptions {
  jwtSecret?: string
  isCommercialJwt?: (token: string) => boolean
  bridgeVerified?: boolean
}

export function resolveTaskboardActor(req: IncomingMessage, opts: ResolveActorOptions = {}): Actor {
  const token = extractRequestToken(req)
  if (token) {
    if (opts.jwtSecret && verifyJwt(token, opts.jwtSecret)) return 'human'
    if (opts.isCommercialJwt?.(token)) return 'human'
  }
  if (opts.bridgeVerified === true) return 'human'
  return 'agent'
}

function extractRequestToken(req: IncomingMessage): string {
  const auth = req.headers.authorization?.replace(/^Bearer\s+/i, '') ?? ''
  if (auth) return auth
  const cookies = (req.headers.cookie || '').split(';').reduce(
    (acc, part) => {
      const [k, ...rest] = part.trim().split('=')
      if (k) acc[k] = rest.join('=')
      return acc
    },
    {} as Record<string, string>,
  )
  return cookies.oc_session || ''
}

function resolveActor(req: IncomingMessage, ctx: TaskboardHttpContext): Actor {
  if (ctx.actor) return ctx.actor
  if (ctx.resolveActor) return ctx.resolveActor(req)
  return resolveTaskboardActor(req, ctx)
}

export function resolveTaskboardActorId(
  actor: Actor,
  owner?: string | null,
  stageAgentId?: string | null,
): string {
  return actorIdOf(actor, owner, stageAgentId)
}

export async function handleTaskboardApi(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: TaskboardHttpContext = {},
): Promise<boolean> {
  const url = urlOf(req)
  if (url.pathname !== '/api/board' && !url.pathname.startsWith('/api/board/')) return false

  const db = resolveDb(ctx)
  if (!db) {
    sendError(res, 503, 'taskboard not initialized')
    return true
  }
  getSettings(db)

  const actor = resolveActor(req, ctx)
  const method = (req.method ?? 'GET').toUpperCase()
  try {
    await dispatch(req, res, url, method, db, actor, ctx)
  } catch (err) {
    if (mapHttpError(res, err)) return true
    throw err
  }
  return true
}

async function dispatch(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  db: TaskboardDb,
  actor: Actor,
  ctx: TaskboardHttpContext,
): Promise<void> {
  const path = url.pathname

  if (path === '/api/board/projects') {
    if (method === 'GET') return handleListProjects(res, url, db)
    if (method === 'POST') return handleCreateProject(res, await readJsonBody(req), db, actor, ctx)
    return sendError(res, 405, 'method not allowed')
  }

  const projectScoped = path.match(/^\/api\/board\/projects\/([^/]+)(?:\/|$)/)
  if (projectScoped) {
    await ensureReservedProjectIfNeeded(db, decodeURIComponent(projectScoped[1]!))
  }

  const projectBoard = path.match(/^\/api\/board\/projects\/([^/]+)\/board$/)
  if (projectBoard) {
    if (method === 'GET') return handleProjectBoard(res, url, db, decodeURIComponent(projectBoard[1]!))
    return sendError(res, 405, 'method not allowed')
  }

  const projectEnsure = path.match(/^\/api\/board\/projects\/([^/]+)\/ensure$/)
  if (projectEnsure) {
    if (method !== 'POST') return sendError(res, 405, 'method not allowed')
    return handleEnsureProject(res, db, decodeURIComponent(projectEnsure[1]!))
  }

  const projectWorkspaceFile = path.match(/^\/api\/board\/projects\/([^/]+)\/workspace\/file$/)
  const projectWorkspace =
    projectWorkspaceFile ?? path.match(/^\/api\/board\/projects\/([^/]+)\/workspace$/)
  if (projectWorkspace) {
    if (method !== 'GET') return sendError(res, 405, 'method not allowed')
    return handleProjectWorkspace(
      res,
      url,
      db,
      decodeURIComponent(projectWorkspace[1]!),
      projectWorkspaceFile !== null,
    )
  }

  const projectContextPreview = path.match(/^\/api\/board\/projects\/([^/]+)\/context\/preview$/)
  if (projectContextPreview) {
    if (method !== 'GET') return sendError(res, 405, 'method not allowed')
    return handlePreviewProjectContext(
      res,
      db,
      decodeURIComponent(projectContextPreview[1]!),
      url.searchParams.get('agentId'),
    )
  }

  const projectContext = path.match(/^\/api\/board\/projects\/([^/]+)\/context$/)
  if (projectContext) {
    const id = decodeURIComponent(projectContext[1]!)
    if (method === 'GET') return handleGetProjectContext(res, db, id)
    if (method === 'PUT') return handlePutProjectContext(res, await readJsonBody(req), db, actor, id)
    return sendError(res, 405, 'method not allowed')
  }

  if (await dispatchProjectMemory(req, res, url, method, db, actor)) return

  const projectItem = path.match(/^\/api\/board\/projects\/([^/]+)$/)
  if (projectItem) {
    const id = decodeURIComponent(projectItem[1]!)
    if (method === 'GET') return handleGetProject(res, db, id)
    if (method === 'PATCH') return await handlePatchProject(res, await readJsonBody(req), db, id)
    if (method === 'DELETE') return handleDeleteProject(res, db, id)
    return sendError(res, 405, 'method not allowed')
  }

  if (path === '/api/board/tickets') {
    if (method === 'GET') return handleListTickets(res, url, db)
    if (method === 'POST') return handleCreateTicket(res, await readJsonBody(req), db, actor)
    return sendError(res, 405, 'method not allowed')
  }

  const ticketAction = path.match(/^\/api\/board\/tickets\/([^/]+)\/([^/]+)$/)
  if (ticketAction) {
    const idOrIdent = decodeURIComponent(ticketAction[1]!)
    const sub = ticketAction[2]!
    if ((TICKET_COLLECTIONS as readonly string[]).includes(sub)) {
      return handleTicketCollection(req, res, url, method, db, actor, idOrIdent, sub as TicketCollection, ctx)
    }
    if ((TICKET_ACTIONS as readonly string[]).includes(sub)) {
      if (method !== 'POST') return sendError(res, 405, 'method not allowed')
      return handleTicketAction(res, await readJsonBody(req), db, actor, idOrIdent, sub as TicketAction, ctx)
    }
    return sendError(res, 404, 'not found', { code: 'not_found' })
  }

  const ticketItem = path.match(/^\/api\/board\/tickets\/([^/]+)$/)
  if (ticketItem) {
    const idOrIdent = decodeURIComponent(ticketItem[1]!)
    if (method === 'GET') return handleGetTicket(res, url, db, idOrIdent, ctx)
    if (method === 'PATCH') return handlePatchTicket(res, await readJsonBody(req), db, actor, idOrIdent)
    return sendError(res, 405, 'method not allowed')
  }

  if (path === '/api/board/pipelines') {
    if (method === 'GET') return handleListPipelines(res, url, db)
    if (method === 'POST') return handleCreatePipeline(res, await readJsonBody(req), db)
    return sendError(res, 405, 'method not allowed')
  }

  const pipelineStageOrder = path.match(/^\/api\/board\/pipelines\/([^/]+)\/reorder$/)
  if (pipelineStageOrder) {
    const id = decodeURIComponent(pipelineStageOrder[1]!)
    if (method === 'PUT') return handleReorderStages(res, await readJsonBody(req), db, id, actor)
    return sendError(res, 405, 'method not allowed')
  }

  const pipelineStages = path.match(/^\/api\/board\/pipelines\/([^/]+)\/stages$/)
  if (pipelineStages) {
    const id = decodeURIComponent(pipelineStages[1]!)
    if (method === 'GET') return handleListStages(res, db, id)
    if (method === 'POST') return handleCreateStage(res, await readJsonBody(req), db, id, actor, ctx)
    return sendError(res, 405, 'method not allowed')
  }

  const pipelineItem = path.match(/^\/api\/board\/pipelines\/([^/]+)$/)
  if (pipelineItem) {
    const id = decodeURIComponent(pipelineItem[1]!)
    if (method === 'GET') return handleGetPipeline(res, db, id)
    if (method === 'PATCH') return handlePatchPipeline(res, await readJsonBody(req), db, id)
    return sendError(res, 405, 'method not allowed')
  }

  const stageItem = path.match(/^\/api\/board\/stages\/([^/]+)$/)
  if (stageItem) {
    const id = decodeURIComponent(stageItem[1]!)
    if (method === 'GET') return handleGetStage(res, db, id)
    if (method === 'PATCH') return handlePatchStage(res, await readJsonBody(req), db, id, actor, ctx)
    return sendError(res, 405, 'method not allowed')
  }

  const runContext = path.match(/^\/api\/board\/runs\/([^/]+)\/context$/)
  if (runContext) {
    if (method !== 'GET') return sendError(res, 405, 'method not allowed')
    return handleGetRunContext(res, db, decodeURIComponent(runContext[1]!))
  }

  const runItem = path.match(/^\/api\/board\/runs\/([^/]+)$/)
  if (runItem) {
    if (method === 'GET') return handleGetRun(res, db, decodeURIComponent(runItem[1]!), ctx)
    return sendError(res, 405, 'method not allowed')
  }

  const relationItem = path.match(/^\/api\/board\/relations\/([^/]+)$/)
  if (relationItem) {
    if (method === 'DELETE') {
      removeRelation(db, decodeURIComponent(relationItem[1]!))
      return sendJson(res, 200, { ok: true })
    }
    return sendError(res, 405, 'method not allowed')
  }

  if (path === '/api/board/agents') {
    if (method === 'GET') return handleListAgents(res, ctx)
    return sendError(res, 405, 'method not allowed')
  }

  if (path === '/api/board/settings') {
    if (method === 'GET') return handleGetSettings(res, db, url.searchParams.get('longTaskProjectId'))
    if (method === 'PATCH') return handlePatchSettings(res, await readJsonBody(req), db, actor)
    return sendError(res, 405, 'method not allowed')
  }

  if (path === '/api/board/stats/cost') {
    if (method === 'GET') return handleCostStats(res, url, db)
    return sendError(res, 405, 'method not allowed')
  }

  if (path === '/api/board/reports/weekly') {
    if (method === 'GET') return handleWeeklyReport(res, url, db)
    return sendError(res, 405, 'method not allowed')
  }

  if (path === '/api/board/templates') {
    if (method === 'GET') return handleListTemplates(res, db)
    if (method === 'POST') return handleCreateTemplate(res, await readJsonBody(req), db)
    return sendError(res, 405, 'method not allowed')
  }

  const templateApply = path.match(/^\/api\/board\/templates\/([^/]+)\/apply$/)
  if (templateApply) {
    if (method === 'POST') {
      return handleApplyTemplate(res, await readJsonBody(req), db, decodeURIComponent(templateApply[1]!), actor, ctx)
    }
    return sendError(res, 405, 'method not allowed')
  }

  const templateItem = path.match(/^\/api\/board\/templates\/([^/]+)$/)
  if (templateItem) {
    const id = decodeURIComponent(templateItem[1]!)
    if (method === 'GET') return handleGetTemplate(res, db, id)
    if (method === 'DELETE') return handleDeleteTemplate(res, db, id)
    return sendError(res, 405, 'method not allowed')
  }

  sendError(res, 404, 'not found', { code: 'not_found' })
}

import type { IncomingMessage, ServerResponse } from 'node:http'
import type {
  AssistantDispatchResponse,
  AssistantInflightItem,
  AssistantInflightPushReason,
  AssistantManagedSessionSummary,
} from '@openclaude/protocol'
import type { ArtifactDirs } from '../assistant/artifacts.js'
import type { AssistantCallbackDelivery } from '../assistant/callbackDelivery.js'
import type { AssistantCallbackInbox } from '../assistant/callbackInbox.js'
import type { AssistantClusterRuntime } from '../assistant/clusterRuntime.js'
import type { DecisionRouter } from '../assistant/decisionRouter.js'
import type { MasterChatAppsPushInput } from '../assistant/masterSessionsBridge.js'
import type { AssistantOffice } from '../assistant/office.js'
import type { AssistantOperations, Body, DelegateInput } from '../assistant/operations.js'
import type { PeekProjection } from '../assistant/peekProjection.js'
import type { AssistantSchedulesPort } from '../assistant/schedules.js'
import type { PersonalCoordination } from '../assistant/sessionCoordination.js'
import type { AssistantNativeSteerResult, AssistantWorkerLiveSnapshot } from '../assistant/workerSteer.js'
import { AssistantError, OperationConflict } from '../contracts/assistantErrors.js'
import type { GatewayHttpIo } from './httpIo.js'
import type { HttpRoute, RouteMatch } from './routeTable.js'

export { shapeDispatchForExecMode, stripSwarmCommandPrefix } from '../contracts/assistantDispatch.js'

export type OwnedSession = { sessionId: string; agentId: string }
type Receipt = Pick<AssistantDispatchResponse, 'jobId' | 'agentId' | 'sessionKey' | 'status'>
export interface AssistantRoutesIo extends GatewayHttpIo {
  readCaller: typeof import('../delegateAssistantBridge.js').assistantDelegation.readCaller
  executeAction: typeof import('../assistant/actions.js').executeAssistantAction
  snapshotPeekProjection(): PeekProjection
  office?: Pick<AssistantOffice, 'handle'>
  cluster?: Pick<
    AssistantClusterRuntime,
    'handleHttp' | 'wakeConfirmedNode' | 'onConfirmationRejected' | 'handleWebhookIngress'
  >
  coordination?: PersonalCoordination
  inbox: AssistantCallbackInbox
  operations: AssistantOperations
  delivery?: AssistantCallbackDelivery
  router: Pick<DecisionRouter, 'route'> & Partial<Pick<DecisionRouter, 'resolveModelForTier'>>
  artifactDirs?: ArtifactDirs
  allowWorkspaceRootArtifacts?: (userId: string) => boolean
  warn(error: unknown): void
  owner(userId: string, id: string): Promise<OwnedSession | null>
  list(userId: string, archived: boolean, limit: number): Promise<AssistantManagedSessionSummary[]>
  peek(userId: string, id: string, limit: number, projection?: PeekProjection): Promise<unknown[]>
  archive(userId: string, id: string, archived: boolean): Promise<void>
  create(userId: string, id: string, title: string, agentId: string): Promise<void>
  send(userId: string, target: OwnedSession, message: string, operationId: string): Promise<Receipt>
  delegate(req: IncomingMessage, input: DelegateInput): Promise<Receipt>
  workers(userId: string): Promise<{ items: AssistantInflightItem[]; degraded?: boolean }>
  cancel(userId: string, jobId: string, parentKey?: string): Promise<unknown>
  inspectWorker?(
    userId: string,
    jobId: string,
    parentKey?: string,
  ): Promise<AssistantWorkerLiveSnapshot | null>
  tryNativeSteer?(
    userId: string,
    worker: AssistantWorkerLiveSnapshot,
    message: string,
  ): Promise<AssistantNativeSteerResult | null>
  emitInflightPush?(userId: string, reason: AssistantInflightPushReason, jobId?: string): void
  resolvePlatformDecision?(
    userId: string,
    input: {
      decisionId: string
      decision: 'approve' | 'deny'
      reason: string
      idempotencyKey?: string
    },
  ): Promise<{ ok: true; source: string; status: 'approved' | 'denied' }>
  syncChatAppsPrefs?(userId: string, chatAppsSyncEnabled: boolean): void
  pushChatAppsNotification?(userId: string, input: MasterChatAppsPushInput): void
  schedules?: AssistantSchedulesPort
}

const USER_ONLY_ACTIONS = new Set([
  'office',
  'mode',
  'updatePreferences',
  'resetLearning',
])

async function bodyOf(io: AssistantRoutesIo, req: IncomingMessage): Promise<Body> {
  if (req.method !== 'POST' && req.method !== 'PUT' && req.method !== 'PATCH') return {}
  try {
    const data = JSON.parse((await io.readBody(req, 256 * 1024)) || '{}')
    if (data && typeof data === 'object' && !Array.isArray(data)) return data
  } catch (error) {
    void error
    throw new AssistantError(400, 'INVALID_JSON')
  }
  throw new AssistantError(400, 'INVALID_BODY')
}

function verifyCallerHeaders(io: AssistantRoutesIo, action: string, req: IncomingMessage) {
  const { present, signed } = io.readCaller(req.headers)
  if (present && !signed) throw new AssistantError(401, 'INVALID_DELEGATE_CONTEXT')
  if (Number(req.headers['x-delegation-depth'] ?? 0) !== 0 || (signed && signed.depth !== 0)) {
    throw new AssistantError(403, 'ASSISTANT_ORCHESTRATOR_SINGLE_HOP_ONLY')
  }
  if (signed && USER_ONLY_ACTIONS.has(action)) {
    throw new AssistantError(403, 'ASSISTANT_ORCHESTRATOR_REQUIRED')
  }
  return signed
}

async function handle(
  action: string,
  io: AssistantRoutesIo,
  req: IncomingMessage,
  url: URL,
  id: string,
) {
  const userId = io.getUserId(req)
  const body = await bodyOf(io, req)
  const signed = verifyCallerHeaders(io, action, req)
  return io.executeAction(action, io, req, url, id, userId, body, signed)
}

function route(id: string, action: string, match: (url: URL) => RouteMatch | false | null): HttpRoute<AssistantRoutesIo> {
  return {
    id,
    match: (req, url) => req.method === id.split(' ')[0] && match(url),
    handle(io, req, res: ServerResponse, url, m) {
      if (action === 'artifactPreview') {
        res.setHeader('X-Content-Type-Options', 'nosniff')
      }
      void handle(action, io, req, url, m === true ? '' : m[1]).then(
        result => io.sendJson(res, 200, result),
        error => {
          const status = error instanceof AssistantError ? error.status : error instanceof OperationConflict ? 409 : 503
          const code =
            error instanceof AssistantError || error instanceof OperationConflict ? error.message : 'ASSISTANT_UNAVAILABLE'
          if (status >= 500) io.warn(error)
          io.sendJson(res, status, { ok: false, code, error: code })
        },
      )
      return true
    },
  }
}

export const ASSISTANT_ROUTES = [
  route('GET /api/assistant/primary-session', 'primarySession', url => url.pathname === '/api/assistant/primary-session'),
  route('POST /api/assistant/primary-session', 'primarySession', url => url.pathname === '/api/assistant/primary-session'),
  route('POST /api/assistant/inbox/mark-read', 'markRead', url => url.pathname === '/api/assistant/inbox/mark-read'),
  route('GET /api/assistant/inflight', 'inflight', url => url.pathname === '/api/assistant/inflight'),
  route('POST /api/assistant/dispatch', 'dispatch', url => url.pathname === '/api/assistant/dispatch'),
  route(
    'POST /api/assistant/confirmations/:id/resolve',
    'resolveConfirmation',
    url => url.pathname.match(/^\/api\/assistant\/confirmations\/([^/]+)\/resolve$/),
  ),
  route(
    'POST /api/assistant/workers/:jobId/cancel',
    'cancel',
    url => url.pathname.match(/^\/api\/assistant\/workers\/([a-zA-Z0-9_-]+)\/cancel$/),
  ),
  route(
    'POST /api/assistant/workers/:jobId/retry',
    'retry',
    url => url.pathname.match(/^\/api\/assistant\/workers\/([a-zA-Z0-9_-]+)\/retry$/),
  ),
  route(
    'POST /api/assistant/workers/:jobId/steer',
    'steer',
    url => url.pathname.match(/^\/api\/assistant\/workers\/([a-zA-Z0-9_-]+)\/steer$/),
  ),
  route('GET /api/assistant/artifacts', 'listArtifacts', url => url.pathname === '/api/assistant/artifacts'),
  route('GET /api/assistant/artifacts/preview', 'artifactPreview', url => url.pathname === '/api/assistant/artifacts/preview'),
  route('GET /api/assistant/office', 'office', url => url.pathname === '/api/assistant/office'),
  route('PUT /api/assistant/office', 'office', url => url.pathname === '/api/assistant/office'),
  route('GET /api/assistant/cluster', 'clusterGet', url => url.pathname === '/api/assistant/cluster'),
  route('POST /api/assistant/cluster/seed', 'clusterSeed', url => url.pathname === '/api/assistant/cluster/seed'),
  route('POST /api/assistant/cluster/nodes', 'clusterCreateNode', url => url.pathname === '/api/assistant/cluster/nodes'),
  route(
    'PATCH /api/assistant/cluster/nodes/:id',
    'clusterPatchNode',
    url => url.pathname.match(/^\/api\/assistant\/cluster\/nodes\/([a-zA-Z0-9_-]+)$/),
  ),
  route(
    'DELETE /api/assistant/cluster/nodes/:id',
    'clusterDeleteNode',
    url => url.pathname.match(/^\/api\/assistant\/cluster\/nodes\/([a-zA-Z0-9_-]+)$/),
  ),
  route(
    'POST /api/assistant/cluster/nodes/:id/wake',
    'clusterWakeNode',
    url => url.pathname.match(/^\/api\/assistant\/cluster\/nodes\/([a-zA-Z0-9_-]+)\/wake$/),
  ),
  route(
    'POST /api/assistant/cluster/nodes/:id/steer',
    'clusterSteerNode',
    url => url.pathname.match(/^\/api\/assistant\/cluster\/nodes\/([a-zA-Z0-9_-]+)\/steer$/),
  ),
  route(
    'POST /api/assistant/cluster/nodes/:id/webhook',
    'clusterConfigureNodeWebhook',
    url => url.pathname.match(/^\/api\/assistant\/cluster\/nodes\/([a-zA-Z0-9_-]+)\/webhook$/),
  ),
  route(
    'DELETE /api/assistant/cluster/nodes/:id/webhook',
    'clusterDeleteNodeWebhook',
    url => url.pathname.match(/^\/api\/assistant\/cluster\/nodes\/([a-zA-Z0-9_-]+)\/webhook$/),
  ),
  route(
    'POST /api/assistant/cluster/nodes/:id/webhook/test',
    'clusterTestNodeWebhook',
    url => url.pathname.match(/^\/api\/assistant\/cluster\/nodes\/([a-zA-Z0-9_-]+)\/webhook\/test$/),
  ),
  route(
    'GET /api/assistant/cluster/nodes/:id/runs',
    'clusterListNodeRuns',
    url => url.pathname.match(/^\/api\/assistant\/cluster\/nodes\/([a-zA-Z0-9_-]+)\/runs$/),
  ),
  route(
    'GET /api/assistant/cluster/nodes/:id/runs/:runId',
    'clusterGetNodeRun',
    url => url.pathname.match(/^\/api\/assistant\/cluster\/nodes\/([a-zA-Z0-9_-]+)\/runs\/([a-zA-Z0-9_-]+)$/),
  ),
  route('POST /api/assistant/cluster/edges', 'clusterCreateEdge', url => url.pathname === '/api/assistant/cluster/edges'),
  route(
    'PATCH /api/assistant/cluster/edges/:id',
    'clusterPatchEdge',
    url => url.pathname.match(/^\/api\/assistant\/cluster\/edges\/([a-zA-Z0-9_-]+)$/),
  ),
  route(
    'DELETE /api/assistant/cluster/edges/:id',
    'clusterDeleteEdge',
    url => url.pathname.match(/^\/api\/assistant\/cluster\/edges\/([a-zA-Z0-9_-]+)$/),
  ),
  route(
    'POST /api/assistant/cluster/edges/:id/test',
    'clusterTestEdge',
    url => url.pathname.match(/^\/api\/assistant\/cluster\/edges\/([a-zA-Z0-9_-]+)\/test$/),
  ),
  route('POST /api/assistant/cluster/relayout', 'clusterRelayout', url => url.pathname === '/api/assistant/cluster/relayout'),
  route('POST /api/assistant/cluster/command', 'clusterCommand', url => url.pathname === '/api/assistant/cluster/command'),
  route('GET /api/assistant/preferences', 'getPreferences', url => url.pathname === '/api/assistant/preferences'),
  route('PUT /api/assistant/preferences', 'updatePreferences', url => url.pathname === '/api/assistant/preferences'),
  route(
    'POST /api/assistant/preferences/reset-learning',
    'resetLearning',
    url => url.pathname === '/api/assistant/preferences/reset-learning',
  ),
  route('GET /api/assistant/schedules', 'listSchedules', url => url.pathname === '/api/assistant/schedules'),
  route(
    'PATCH /api/assistant/schedules/:id',
    'patchSchedule',
    url => url.pathname.match(/^\/api\/assistant\/schedules\/([a-zA-Z0-9_-]+)$/),
  ),
  route(
    'DELETE /api/assistant/schedules/:id',
    'deleteSchedule',
    url => url.pathname.match(/^\/api\/assistant\/schedules\/([a-zA-Z0-9_-]+)$/),
  ),
  route('GET /api/assistant/metrics', 'metrics', url => url.pathname === '/api/assistant/metrics'),
  route('GET /api/assistant/sessions', 'list', url => url.pathname === '/api/assistant/sessions'),
  route('GET /api/assistant/sessions/:id/peek', 'peek', url => url.pathname.match(/^\/api\/assistant\/sessions\/([a-zA-Z0-9_-]+)\/peek$/)),
  route('POST /api/assistant/sessions', 'create', url => url.pathname === '/api/assistant/sessions'),
  route('POST /api/assistant/sessions/:id/send-async', 'send', url => url.pathname.match(/^\/api\/assistant\/sessions\/([a-zA-Z0-9_-]+)\/send-async$/)),
  route('POST /api/assistant/sessions/:id/archive', 'archive', url => url.pathname.match(/^\/api\/assistant\/sessions\/([a-zA-Z0-9_-]+)\/archive$/)),
  route('POST /api/assistant/sessions/:id/orchestrator-mode', 'mode', url => url.pathname.match(/^\/api\/assistant\/sessions\/([a-zA-Z0-9_-]+)\/orchestrator-mode$/)),
] as const

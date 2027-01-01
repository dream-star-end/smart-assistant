import type {
  AssistantClusterMutateResponse,
  AssistantClusterSnapshot,
  ClusterCommandRequest,
  ClusterNodeRunDetailResponse,
  ClusterNodeRunsListResponse,
  ClusterNodeWebhookResponse,
  ConfigureClusterNodeWebhookRequest,
  CreateClusterEdgeRequest,
  CreateClusterNodeRequest,
  PatchClusterEdgeRequest,
  PatchClusterNodeRequest,
  SteerClusterNodeRequest,
  WakeClusterNodeRequest,
} from '@openclaude/protocol'
import { AssistantError } from '../contracts/assistantErrors.js'
import type { AssistantClusterStore } from './clusterStore.js'
import { MAX_NODE_RUNS } from './clusterTrace.js'

export type ClusterHttpResult =
  | AssistantClusterSnapshot
  | AssistantClusterMutateResponse
  | ClusterNodeWebhookResponse
  | ClusterNodeRunsListResponse
  | ClusterNodeRunDetailResponse

export interface ClusterSteerActiveJobResult {
  readonly replacedJobId?: string
  readonly newJobId?: string
}

export interface ClusterHttpHelpers {
  readonly purgeArchived?: boolean
  readonly steerActiveJob?: (
    jobId: string,
    message: string,
  ) => Promise<ClusterSteerActiveJobResult | undefined>
  readonly runId?: string
  readonly limit?: number
}

export interface ClusterHttpDeps {
  readonly store: AssistantClusterStore
  readonly getSnapshot: (userId: string) => AssistantClusterSnapshot
  readonly wakeNode: (
    userId: string,
    nodeId: string,
    input?: WakeClusterNodeRequest,
  ) => Promise<{
    jobId?: string
    runId?: string
    approvalPending?: boolean
    confirmationId?: string
    reply?: string
    snapshot: AssistantClusterSnapshot
  }>
  readonly steerNode: (
    userId: string,
    nodeId: string,
    input: SteerClusterNodeRequest,
    steerActiveJob?: (jobId: string, message: string) => Promise<ClusterSteerActiveJobResult | undefined>,
  ) => Promise<{ snapshot: AssistantClusterSnapshot; reply?: string }>
  readonly testEdge: (
    userId: string,
    edgeId: string,
  ) => Promise<{
    jobId?: string
    runId?: string
    approvalPending?: boolean
    confirmationId?: string
    reply?: string
    snapshot: AssistantClusterSnapshot
  }>
  readonly patchEdge: (
    userId: string,
    edgeId: string,
    patch: PatchClusterEdgeRequest,
  ) => AssistantClusterMutateResponse
  readonly relayout: (userId: string) => AssistantClusterMutateResponse
  readonly handleCommand: (
    userId: string,
    input: ClusterCommandRequest,
  ) => Promise<AssistantClusterMutateResponse>
  readonly configureNodeWebhook: (
    userId: string,
    nodeId: string,
    input: ConfigureClusterNodeWebhookRequest,
  ) => ClusterNodeWebhookResponse
  readonly deleteNodeWebhook: (userId: string, nodeId: string) => AssistantClusterMutateResponse
  readonly testNodeWebhook: (
    userId: string,
    nodeId: string,
    payload?: unknown,
  ) => Promise<AssistantClusterMutateResponse>
  readonly listNodeRuns: (userId: string, nodeId: string, limit?: number) => ClusterNodeRunsListResponse
  readonly getNodeRunDetail: (
    userId: string,
    nodeId: string,
    runId: string,
  ) => ClusterNodeRunDetailResponse
  readonly emitPush?: (userId: string, jobId?: string) => void
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function optionalStringField(
  body: Record<string, unknown>,
  key: string,
  max: number,
  code: string,
): string | undefined {
  const raw = body[key]
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || raw.includes('\0') || raw.length > max) {
    throw new AssistantError(400, code)
  }
  return raw
}

function requiredStringField(
  body: Record<string, unknown>,
  key: string,
  max: number,
  code: string,
): string {
  const raw = body[key]
  if (typeof raw !== 'string' || raw.includes('\0') || !raw.trim() || raw.length > max) {
    throw new AssistantError(400, code)
  }
  return raw.trim()
}

function requireBody(body: unknown): Record<string, unknown> {
  if (!isPlainObject(body)) throw new AssistantError(400, 'INVALID_BODY')
  return body
}

function optionalModelField(body: Record<string, unknown>): string | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(body, 'model') || body.model === undefined) return undefined
  if (body.model === null) return null
  if (typeof body.model !== 'string' || body.model.includes('\0')) {
    throw new AssistantError(400, 'INVALID_NODE_MODEL')
  }
  return body.model
}

function parseCreateNodeBody(raw: unknown): CreateClusterNodeRequest {
  const body = requireBody(raw)
  const templateKey = optionalStringField(body, 'templateKey', 64, 'INVALID_TEMPLATE_KEY')
  const name =
    body.name !== undefined
      ? (optionalStringField(body, 'name', 48, 'INVALID_NODE_NAME') ?? '')
      : templateKey
        ? ''
        : requiredStringField(body, 'name', 48, 'INVALID_NODE_NAME')
  return {
    name,
    templateKey,
    reportMode: body.reportMode as CreateClusterNodeRequest['reportMode'],
    role: optionalStringField(body, 'role', 120, 'INVALID_NODE_ROLE'),
    icon: body.icon as CreateClusterNodeRequest['icon'],
    targetAgentId: optionalStringField(body, 'targetAgentId', 64, 'INVALID_TARGET_AGENT'),
    modelTier: body.modelTier as CreateClusterNodeRequest['modelTier'],
    model: optionalModelField(body),
    duty: optionalStringField(body, 'duty', 4000, 'INVALID_NODE_DUTY'),
    x: body.x as number | undefined,
    y: body.y as number | undefined,
    scheduleMode: body.scheduleMode as CreateClusterNodeRequest['scheduleMode'],
    intervalHours: body.intervalHours as CreateClusterNodeRequest['intervalHours'],
    maxWakesPerDay: body.maxWakesPerDay as number | undefined,
    connectToNodeId: optionalStringField(body, 'connectToNodeId', 64, 'INVALID_CONNECT_NODE'),
    connectFromNodeId: optionalStringField(body, 'connectFromNodeId', 64, 'INVALID_CONNECT_NODE'),
    edgeLabel: optionalStringField(body, 'edgeLabel', 64, 'INVALID_EDGE_LABEL'),
  }
}

function parsePatchNodeBody(raw: unknown): PatchClusterNodeRequest {
  const body = requireBody(raw)
  return {
    name: body.name as string | undefined,
    reportMode: body.reportMode as PatchClusterNodeRequest['reportMode'],
    role: body.role as string | undefined,
    icon: body.icon as PatchClusterNodeRequest['icon'],
    targetAgentId: body.targetAgentId as string | undefined,
    modelTier: body.modelTier as PatchClusterNodeRequest['modelTier'],
    model: optionalModelField(body),
    duty: body.duty as string | undefined,
    memory: body.memory as string | undefined,
    x: body.x as number | undefined,
    y: body.y as number | undefined,
    paused: body.paused as boolean | undefined,
    archived: body.archived as boolean | undefined,
    scheduleAnchor: body.scheduleAnchor as number | null | undefined,
    scheduleMode: body.scheduleMode as PatchClusterNodeRequest['scheduleMode'],
    intervalHours: body.intervalHours as PatchClusterNodeRequest['intervalHours'],
    maxWakesPerDay: body.maxWakesPerDay as number | undefined,
  }
}

function parseConfigureWebhookBody(raw: unknown): ConfigureClusterNodeWebhookRequest {
  const body = isPlainObject(raw) ? raw : {}
  return {
    enabled: body.enabled as boolean | undefined,
    requireSignature: body.requireSignature as boolean | undefined,
    promptTemplate: body.promptTemplate as string | undefined,
    cooldownSeconds: body.cooldownSeconds as number | undefined,
    rotateSecret: body.rotateSecret as boolean | undefined,
  }
}

function parseCreateEdgeBody(raw: unknown): CreateClusterEdgeRequest {
  const body = requireBody(raw)
  return {
    fromNodeId: requiredStringField(body, 'fromNodeId', 64, 'INVALID_EDGE_ENDPOINT'),
    toNodeId: requiredStringField(body, 'toNodeId', 64, 'INVALID_EDGE_ENDPOINT'),
    label: optionalStringField(body, 'label', 64, 'INVALID_EDGE_LABEL'),
    trigger: body.trigger as CreateClusterEdgeRequest['trigger'],
    cooldownMinutes: body.cooldownMinutes as number | undefined,
    maxHops: body.maxHops as number | undefined,
  }
}

function parsePatchEdgeBody(raw: unknown): PatchClusterEdgeRequest {
  const body = requireBody(raw)
  return {
    label: optionalStringField(body, 'label', 64, 'INVALID_EDGE_LABEL'),
    trigger: body.trigger as PatchClusterEdgeRequest['trigger'],
    cooldownMinutes: body.cooldownMinutes as number | undefined,
    maxHops: body.maxHops as number | undefined,
  }
}

interface HttpContext {
  readonly deps: ClusterHttpDeps
  readonly userId: string
  readonly id: string
  readonly body: unknown
  readonly helpers?: ClusterHttpHelpers
}

type ActionHandler = (ctx: HttpContext) => Promise<ClusterHttpResult>

const ACTION_HANDLERS: Record<string, ActionHandler> = {
  clusterGet: async ({ deps, userId }) => deps.getSnapshot(userId),

  clusterSeed: async ({ deps, userId }) => {
    const { createdCount } = deps.store.seedStarterCluster(userId)
    deps.emitPush?.(userId)
    return {
      ok: true,
      reply: createdCount > 0 ? `已导入 ${createdCount} 个常驻岗位` : '当前已有常驻岗位',
      snapshot: deps.getSnapshot(userId),
    }
  },

  clusterCreateNode: async ({ deps, userId, body }) => {
    const created = deps.store.createNode(userId, parseCreateNodeBody(body))
    deps.emitPush?.(userId)
    return {
      ok: true,
      createdNodeId: created.node.id,
      ...(created.createdEdge ? { createdEdgeId: created.createdEdge.id } : {}),
      ...(created.cycleDetected !== undefined ? { cycleDetected: created.cycleDetected } : {}),
      ...(created.clampedMaxHops !== undefined ? { clampedMaxHops: created.clampedMaxHops } : {}),
      snapshot: deps.getSnapshot(userId),
    }
  },

  clusterPatchNode: async ({ deps, userId, id, body }) => {
    if (!id) throw new AssistantError(400, 'INVALID_NODE_ID')
    deps.store.patchNode(userId, id, parsePatchNodeBody(body))
    deps.emitPush?.(userId)
    return { ok: true, snapshot: deps.getSnapshot(userId) }
  },

  clusterDeleteNode: async ({ deps, userId, id, helpers }) => {
    if (!id) throw new AssistantError(400, 'INVALID_NODE_ID')
    const node = deps.store.getNode(userId, id)
    if (!node) throw new AssistantError(404, 'CLUSTER_NODE_NOT_FOUND')
    if (node.isHub) throw new AssistantError(400, 'CLUSTER_HUB_IMMUTABLE')
    if (helpers?.purgeArchived) {
      if (node.pauseSource !== 'archive') throw new AssistantError(409, 'CLUSTER_NOT_ARCHIVED')
      deps.store.deleteNode(userId, id)
    } else if (node.pauseSource !== 'archive') {
      deps.store.patchNode(userId, id, { archived: true })
    }
    deps.emitPush?.(userId)
    return { ok: true, snapshot: deps.getSnapshot(userId) }
  },

  clusterWakeNode: async ({ deps, userId, id, body }) => {
    if (!id) throw new AssistantError(400, 'INVALID_NODE_ID')
    const safeBody = isPlainObject(body) ? body : {}
    const prompt = optionalStringField(safeBody, 'prompt', 4000, 'INVALID_WAKE_PROMPT')
    const reason = optionalStringField(safeBody, 'reason', 200, 'INVALID_WAKE_REASON')
    if (safeBody.conversation !== undefined && typeof safeBody.conversation !== 'boolean') {
      throw new AssistantError(400, 'INVALID_CLUSTER_CONVERSATION')
    }
    if (safeBody.conversation && !prompt) throw new AssistantError(400, 'INVALID_WAKE_PROMPT')
    const res = await deps.wakeNode(userId, id, {
      ...(safeBody.conversation === true ? { conversation: true } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(reason !== undefined ? { reason } : {}),
    })
    return {
      ok: true,
      ...(res.jobId !== undefined ? { jobId: res.jobId } : {}),
      ...(res.runId !== undefined ? { runId: res.runId } : {}),
      ...(res.approvalPending !== undefined ? { approvalPending: res.approvalPending } : {}),
      ...(res.confirmationId !== undefined ? { confirmationId: res.confirmationId } : {}),
      ...(res.reply !== undefined ? { reply: res.reply } : {}),
      snapshot: res.snapshot,
    }
  },

  clusterSteerNode: async ({ deps, userId, id, body, helpers }) => {
    if (!id) throw new AssistantError(400, 'INVALID_NODE_ID')
    const message = requiredStringField(requireBody(body), 'message', 2000, 'INVALID_STEER_MESSAGE')
    const res = await deps.steerNode(userId, id, { message }, helpers?.steerActiveJob)
    return {
      ok: true,
      ...(res.reply !== undefined ? { reply: res.reply } : {}),
      snapshot: res.snapshot,
    }
  },

  clusterCreateEdge: async ({ deps, userId, body }) => {
    const created = deps.store.createEdge(userId, parseCreateEdgeBody(body))
    deps.emitPush?.(userId)
    return {
      ok: true,
      createdEdgeId: created.edge.id,
      cycleDetected: created.cycleDetected,
      ...(created.clampedMaxHops !== undefined ? { clampedMaxHops: created.clampedMaxHops } : {}),
      snapshot: deps.getSnapshot(userId),
    }
  },

  clusterPatchEdge: async ({ deps, userId, id, body }) => {
    if (!id) throw new AssistantError(400, 'INVALID_EDGE_ID')
    return deps.patchEdge(userId, id, parsePatchEdgeBody(body))
  },

  clusterDeleteEdge: async ({ deps, userId, id }) => {
    if (!id) throw new AssistantError(400, 'INVALID_EDGE_ID')
    deps.store.deleteEdge(userId, id)
    deps.emitPush?.(userId)
    return { ok: true, snapshot: deps.getSnapshot(userId) }
  },

  clusterTestEdge: async ({ deps, userId, id }) => {
    if (!id) throw new AssistantError(400, 'INVALID_EDGE_ID')
    const res = await deps.testEdge(userId, id)
    return {
      ok: true,
      ...(res.jobId !== undefined ? { jobId: res.jobId } : {}),
      ...(res.runId !== undefined ? { runId: res.runId } : {}),
      ...(res.approvalPending !== undefined ? { approvalPending: res.approvalPending } : {}),
      ...(res.confirmationId !== undefined ? { confirmationId: res.confirmationId } : {}),
      ...(res.reply !== undefined ? { reply: res.reply } : {}),
      snapshot: res.snapshot,
    }
  },

  clusterConfigureNodeWebhook: async ({ deps, userId, id, body }) => {
    if (!id) throw new AssistantError(400, 'INVALID_NODE_ID')
    return deps.configureNodeWebhook(userId, id, parseConfigureWebhookBody(body))
  },

  clusterDeleteNodeWebhook: async ({ deps, userId, id }) => {
    if (!id) throw new AssistantError(400, 'INVALID_NODE_ID')
    return deps.deleteNodeWebhook(userId, id)
  },

  clusterTestNodeWebhook: async ({ deps, userId, id, body }) => {
    if (!id) throw new AssistantError(400, 'INVALID_NODE_ID')
    const payload =
      isPlainObject(body) && Object.prototype.hasOwnProperty.call(body, 'payload')
        ? body.payload
        : isPlainObject(body) && Object.keys(body).length > 0
          ? body
          : undefined
    return deps.testNodeWebhook(userId, id, payload)
  },

  clusterListNodeRuns: async ({ deps, userId, id, body, helpers }) => {
    if (!id) throw new AssistantError(400, 'INVALID_NODE_ID')
    const rawLimit = helpers?.limit ?? (isPlainObject(body) ? body.limit : undefined)
    let limit = 10
    if (rawLimit !== undefined && rawLimit !== null && rawLimit !== '') {
      const parsed = Number(rawLimit)
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_NODE_RUNS) {
        throw new AssistantError(400, 'INVALID_RUNS_LIMIT')
      }
      limit = parsed
    }
    return deps.listNodeRuns(userId, id, limit)
  },

  clusterGetNodeRun: async ({ deps, userId, id, body, helpers }) => {
    if (!id) throw new AssistantError(400, 'INVALID_NODE_ID')
    const rawRunId = helpers?.runId ?? (isPlainObject(body) ? body.runId : undefined)
    if (typeof rawRunId !== 'string' || !rawRunId.trim() || rawRunId.includes('\0') || rawRunId.length > 64) {
      throw new AssistantError(400, 'INVALID_RUN_ID')
    }
    return deps.getNodeRunDetail(userId, id, rawRunId.trim())
  },

  clusterRelayout: async ({ deps, userId }) => deps.relayout(userId),

  clusterCommand: async ({ deps, userId, body }) => {
    const text = requiredStringField(requireBody(body), 'text', 1000, 'INVALID_COMMAND_TEXT')
    return deps.handleCommand(userId, { text })
  },
}

export async function dispatchClusterHttp(
  deps: ClusterHttpDeps,
  action: string,
  userId: string,
  id: string,
  body: Record<string, unknown>,
  helpers?: ClusterHttpHelpers,
): Promise<ClusterHttpResult> {
  const handler = ACTION_HANDLERS[action]
  if (!handler) throw new AssistantError(400, 'UNKNOWN_CLUSTER_ACTION')
  return handler({ deps, userId, id, body, helpers })
}

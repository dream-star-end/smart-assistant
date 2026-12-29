import {
  CLUSTER_DEFAULT_MAX_WAKES_PER_DAY,
  CLUSTER_DEFAULT_TEMPLATES,
  CLUSTER_HUB_NODE_ID,
  CLUSTER_MAX_WAKES_PER_DAY,
  CLUSTER_MIN_WAKES_PER_DAY,
  isClusterIntervalHours,
  isClusterModelTier,
  isClusterNodeIcon,
  type ClusterEdge,
  type ClusterEdgeHistoryEntry,
  type ClusterEdgeTrigger,
  type ClusterIntervalHours,
  type ClusterLiveEvent,
  type ClusterModelTier,
  type ClusterNode,
  type ClusterNodeApproval,
  type ClusterNodeIcon,
  type ClusterNodeLogEntry,
  type ClusterNodeStatus,
  type ClusterScheduleMode,
  type CreateClusterNodeRequest,
  type PatchClusterNodeRequest,
} from '@openclaude/protocol'
import { AssistantError } from '../contracts/assistantErrors.js'
import { isPlatformAgentId } from '../contracts/delegateTarget.js'

export const HUB_DEFAULT_X = 282
export const HUB_DEFAULT_Y = 170
export const CLUSTER_NODE_CLEARANCE_X = 264
export const CLUSTER_NODE_CLEARANCE_Y = 160
export const MAX_NODE_LOGS = 30 // limit-registered: assistant.cluster-node-logs
export const MAX_EDGE_HISTORY = 20 // limit-registered: assistant.cluster-edge-history
export const MAX_STORED_EVENTS_PER_USER = 100 // limit-registered: assistant.cluster-stored-events
export const SNAPSHOT_RECENT_EVENTS_LIMIT = 25 // limit-registered: assistant.cluster-recent-events
export const MAX_MEMORY_CHARS = 12_000 // limit-registered: assistant.cluster-memory-chars
export const HOUR_MS = 3_600_000

export const NODE_COLUMNS = `user_id AS userId, id, name, role, icon, is_hub AS isHub,
  target_agent_id AS targetAgentId, model_tier AS modelTier, duty, memory, x, y,
  status, schedule_mode AS scheduleMode, interval_hours AS intervalHours,
  next_run_at AS nextRunAt, wakes_today AS wakesToday, wakes_day_key AS wakesDayKey,
  max_wakes_per_day AS maxWakesPerDay, active_job_id AS activeJobId,
  live_bubble AS liveBubble, last_summary AS lastSummary, last_run_at AS lastRunAt,
  logs_json AS logsJson, created_at AS createdAt, updated_at AS updatedAt`

export const EDGE_COLUMNS = `user_id AS userId, id, from_node_id AS fromNodeId,
  to_node_id AS toNodeId, label, trigger, cooldown_minutes AS cooldownMinutes,
  max_hops AS maxHops, last_fired_at AS lastFiredAt, history_json AS historyJson,
  created_at AS createdAt, updated_at AS updatedAt`

export const CLUSTER_STORE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS assistant_cluster_nodes (
    user_id TEXT NOT NULL,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    icon TEXT NOT NULL,
    is_hub INTEGER NOT NULL DEFAULT 0,
    target_agent_id TEXT NOT NULL,
    model_tier TEXT NOT NULL,
    duty TEXT NOT NULL,
    memory TEXT NOT NULL DEFAULT '',
    x REAL NOT NULL,
    y REAL NOT NULL,
    status TEXT NOT NULL DEFAULT 'sleep',
    schedule_mode TEXT NOT NULL DEFAULT 'manual',
    interval_hours INTEGER NOT NULL DEFAULT 24,
    next_run_at INTEGER,
    wakes_today INTEGER NOT NULL DEFAULT 0,
    wakes_day_key TEXT NOT NULL DEFAULT '',
    max_wakes_per_day INTEGER NOT NULL DEFAULT 20,
    active_job_id TEXT,
    live_bubble TEXT,
    last_summary TEXT,
    last_run_at INTEGER,
    logs_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, id)
  );
  CREATE INDEX IF NOT EXISTS assistant_cluster_nodes_active_job
    ON assistant_cluster_nodes(active_job_id) WHERE active_job_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS assistant_cluster_nodes_due
    ON assistant_cluster_nodes(status, schedule_mode, next_run_at);

  CREATE TABLE IF NOT EXISTS assistant_cluster_edges (
    user_id TEXT NOT NULL,
    id TEXT NOT NULL,
    from_node_id TEXT NOT NULL,
    to_node_id TEXT NOT NULL,
    label TEXT NOT NULL,
    trigger TEXT NOT NULL DEFAULT 'non_silent',
    cooldown_minutes INTEGER NOT NULL DEFAULT 10,
    max_hops INTEGER NOT NULL DEFAULT 4,
    last_fired_at INTEGER,
    history_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, id),
    UNIQUE (user_id, from_node_id, to_node_id)
  );
  CREATE INDEX IF NOT EXISTS assistant_cluster_edges_from
    ON assistant_cluster_edges(user_id, from_node_id);

  CREATE TABLE IF NOT EXISTS assistant_cluster_events (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    from_node_id TEXT,
    to_node_id TEXT,
    edge_id TEXT,
    node_id TEXT,
    label TEXT NOT NULL,
    tone TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS assistant_cluster_events_user_at
    ON assistant_cluster_events(user_id, at DESC);

  CREATE TABLE IF NOT EXISTS assistant_cluster_meta (
    user_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  );
`

export interface RawNodeRow {
  userId: string
  id: string
  name: string
  role: string
  icon: ClusterNodeIcon
  isHub: number
  targetAgentId: string
  modelTier: ClusterModelTier
  duty: string
  memory: string
  x: number
  y: number
  status: ClusterNodeStatus
  scheduleMode: ClusterScheduleMode
  intervalHours: ClusterIntervalHours
  nextRunAt: number | null
  wakesToday: number
  wakesDayKey: string
  maxWakesPerDay: number
  activeJobId: string | null
  liveBubble: string | null
  lastSummary: string | null
  lastRunAt: number | null
  logsJson: string
  createdAt: number
  updatedAt: number
}

export interface RawEdgeRow {
  userId: string
  id: string
  fromNodeId: string
  toNodeId: string
  label: string
  trigger: ClusterEdgeTrigger
  cooldownMinutes: number
  maxHops: number
  lastFiredAt: number | null
  historyJson: string
  createdAt: number
  updatedAt: number
}

export interface RawEventRow {
  id: string
  at: number
  kind: ClusterLiveEvent['kind']
  fromNodeId: string | null
  toNodeId: string | null
  edgeId: string | null
  nodeId: string | null
  label: string
  tone: ClusterLiveEvent['tone']
}

export const STARTER_NODES: readonly {
  readonly id: string
  readonly name: string
  readonly role: string
  readonly icon: ClusterNodeIcon
  readonly targetAgentId: string
  readonly modelTier: ClusterModelTier
  readonly intervalHours: ClusterIntervalHours
  readonly duty: string
  readonly offsetX: number
  readonly offsetY: number
}[] = [
  {
    id: 'scout',
    name: '情报哨兵',
    role: '巡检 · 外部动态与线索雷达',
    icon: 'radar',
    targetAgentId: 'research-assistant',
    modelTier: 'fast',
    intervalHours: 24,
    duty: '定期巡检关注领域与关键项目变化，提炼高价值异动线索；无实质变化仅回复 HEARTBEAT_OK。',
    offsetX: -370,
    offsetY: -250,
  },
  {
    id: 'analyst',
    name: '深度研判员',
    role: '研究 · 被动唤醒深度拆解',
    icon: 'brain',
    targetAgentId: 'research-assistant',
    modelTier: 'heavy',
    intervalHours: 24,
    duty: '平时保持休眠节省额度；接收上游高价值线索后进行深入核验、影响评估与行动建议。',
    offsetX: 0,
    offsetY: -250,
  },
  {
    id: 'brief',
    name: '简报主笔',
    role: '写作 · 极简早报与汇总',
    icon: 'pen',
    targetAgentId: 'deep-writer-knowledge',
    modelTier: 'balanced',
    intervalHours: 24,
    duty: '将多源研判结果压缩为 3–5 条结论先行的高可读速览，剔除重复信息后汇交个人助理。',
    offsetX: 370,
    offsetY: -250,
  },
  {
    id: 'watchdog',
    name: '代码守夜人',
    role: '工程 · 构建回归与质量巡检',
    icon: 'code',
    targetAgentId: 'coding-assistant',
    modelTier: 'fast',
    intervalHours: 6,
    duty: '巡检关键仓库状态、单测回归与未决告警；一切正常仅回复 HEARTBEAT_OK，异常才定位根因并上报。',
    offsetX: -370,
    offsetY: 0,
  },
  {
    id: 'steward',
    name: '日程与账单管家',
    role: '事务 · 待办与高危审批守门',
    icon: 'shield',
    targetAgentId: 'personal-butler',
    modelTier: 'fast',
    intervalHours: 24,
    duty: '跟踪到期提醒、重要日程与资源额度异动；凡涉外发、删除或扣费一律准备建议并挂起等你拍板。',
    offsetX: 370,
    offsetY: 0,
  },
] as const

const UPSTREAM_DIRS: ReadonlyArray<readonly [number, number]> = [
  [-1, 0],
  [0, -1],
  [-1, -1],
  [-1, 1],
  [0, 1],
  [1, -1],
  [1, 0],
  [1, 1],
]

const DOWNSTREAM_DIRS: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [0, 1],
  [1, 1],
  [1, -1],
  [0, -1],
  [-1, 1],
  [-1, 0],
  [-1, -1],
]

const NEUTRAL_DIRS: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [-1, 0],
  [0, -1],
  [0, 1],
  [1, -1],
  [-1, -1],
  [1, 1],
  [-1, 1],
]

function overlapsAnyNode(
  x: number,
  y: number,
  nodes: readonly Pick<ClusterNode, 'x' | 'y'>[],
): boolean {
  return nodes.some(
    (n) => Math.abs(x - n.x) < CLUSTER_NODE_CLEARANCE_X && Math.abs(y - n.y) < CLUSTER_NODE_CLEARANCE_Y,
  )
}

function roundCoord(value: number): number {
  return Math.round(value * 10) / 10
}

function resolvePlacementAnchor(
  nodes: readonly Pick<ClusterNode, 'id' | 'isHub' | 'x' | 'y'>[],
  opts?: { connectToNodeId?: string; connectFromNodeId?: string },
): { anchor: { x: number; y: number }; dirs: ReadonlyArray<readonly [number, number]> } {
  const toNode = opts?.connectToNodeId ? nodes.find((n) => n.id === opts.connectToNodeId) : undefined
  if (toNode) return { anchor: { x: toNode.x, y: toNode.y }, dirs: UPSTREAM_DIRS }
  const fromNode = opts?.connectFromNodeId
    ? nodes.find((n) => n.id === opts.connectFromNodeId)
    : undefined
  if (fromNode) return { anchor: { x: fromNode.x, y: fromNode.y }, dirs: DOWNSTREAM_DIRS }
  const hub = nodes.find((n) => n.isHub)
  return { anchor: { x: hub?.x ?? HUB_DEFAULT_X, y: hub?.y ?? HUB_DEFAULT_Y }, dirs: NEUTRAL_DIRS }
}

function* ringOffsets(ring: number, dirs: ReadonlyArray<readonly [number, number]>) {
  const seen = new Set<string>()
  for (const [dx, dy] of dirs) {
    const gx = dx * ring
    const gy = dy * ring
    seen.add(`${gx},${gy}`)
    yield [gx, gy] as const
  }
  for (let gx = -ring; gx <= ring; gx++) {
    for (let gy = -ring; gy <= ring; gy++) {
      if (Math.max(Math.abs(gx), Math.abs(gy)) !== ring) continue
      const key = `${gx},${gy}`
      if (!seen.has(key)) {
        seen.add(key)
        yield [gx, gy] as const
      }
    }
  }
}

export function findFreeNodeCoords(
  existingNodes: readonly Pick<ClusterNode, 'id' | 'isHub' | 'x' | 'y'>[],
  opts?: { connectToNodeId?: string; connectFromNodeId?: string },
): { x: number; y: number } {
  const { anchor, dirs } = resolvePlacementAnchor(existingNodes, opts)
  const stepX = 330
  const stepY = 200
  for (let ring = 1; ring <= 8; ring++) {
    for (const [gx, gy] of ringOffsets(ring, dirs)) {
      const cx = roundCoord(anchor.x + gx * stepX)
      const cy = roundCoord(anchor.y + gy * stepY)
      if (!overlapsAnyNode(cx, cy, existingNodes)) return { x: cx, y: cy }
    }
  }
  return { x: roundCoord(anchor.x + stepX * 9), y: roundCoord(anchor.y) }
}

export const STARTER_EDGES: readonly {
  readonly id: string
  readonly fromNodeId: string
  readonly toNodeId: string
  readonly label: string
}[] = [
  { id: 'edge-scout-analyst', fromNodeId: 'scout', toNodeId: 'analyst', label: '高价值线索' },
  { id: 'edge-analyst-brief', fromNodeId: 'analyst', toNodeId: 'brief', label: '研判结论交接' },
  { id: 'edge-brief-hub', fromNodeId: 'brief', toNodeId: CLUSTER_HUB_NODE_ID, label: '极简早报推送' },
  { id: 'edge-watchdog-analyst', fromNodeId: 'watchdog', toNodeId: 'analyst', label: '回归异常线索' },
  { id: 'edge-watchdog-hub', fromNodeId: 'watchdog', toNodeId: CLUSTER_HUB_NODE_ID, label: '构建异常告警' },
  { id: 'edge-steward-hub', fromNodeId: 'steward', toNodeId: CLUSTER_HUB_NODE_ID, label: '待拍板回传' },
] as const

export function dayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10)
}

export function safeParseJsonArray<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

export function normalizeText(value: unknown, max: number, code: string, allowEmpty = false): string {
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new AssistantError(400, code)
  }
  const trimmed = value.trim()
  if ((!allowEmpty && !trimmed) || trimmed.length > max) {
    throw new AssistantError(400, code)
  }
  return trimmed
}

export function normalizeCoordinate(value: unknown, code: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AssistantError(400, code)
  }
  return Math.round(value * 10) / 10
}

export function normalizeMaxWakesPerDay(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < CLUSTER_MIN_WAKES_PER_DAY ||
    value > CLUSTER_MAX_WAKES_PER_DAY
  ) {
    throw new AssistantError(400, 'INVALID_MAX_WAKES_PER_DAY')
  }
  return value
}

export function normalizeScheduleMode(value: unknown): ClusterScheduleMode {
  if (value !== 'manual' && value !== 'interval') {
    throw new AssistantError(400, 'INVALID_SCHEDULE_MODE')
  }
  return value
}

export function normalizeEdgeTrigger(value: unknown): ClusterEdgeTrigger {
  if (value !== 'non_silent' && value !== 'always') {
    throw new AssistantError(400, 'INVALID_EDGE_TRIGGER')
  }
  return value
}

export function normalizeCooldownMinutes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 1440) {
    throw new AssistantError(400, 'INVALID_COOLDOWN_MINUTES')
  }
  return value
}

export function normalizeMaxHops(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 12) {
    throw new AssistantError(400, 'INVALID_MAX_HOPS')
  }
  return value
}

function normalizeIcon(value: unknown, fallback: ClusterNodeIcon): ClusterNodeIcon {
  if (value === undefined) return fallback
  if (!isClusterNodeIcon(value)) throw new AssistantError(400, 'INVALID_NODE_ICON')
  return value
}

function normalizeTier(value: unknown, fallback: ClusterModelTier): ClusterModelTier {
  if (value === undefined) return fallback
  if (!isClusterModelTier(value)) throw new AssistantError(400, 'INVALID_MODEL_TIER')
  return value
}

function normalizeInterval(value: unknown, fallback: ClusterIntervalHours): ClusterIntervalHours {
  if (value === undefined) return fallback
  if (!isClusterIntervalHours(value)) throw new AssistantError(400, 'INVALID_INTERVAL_HOURS')
  return value
}

function normalizeAgent(value: unknown, fallback: string): string {
  const agent = value !== undefined ? normalizeText(value, 64, 'INVALID_TARGET_AGENT') : fallback
  if (!isPlatformAgentId(agent)) throw new AssistantError(400, 'INVALID_TARGET_AGENT')
  return agent
}

export function decodeNode(
  row: RawNodeRow,
  todayKey: string,
  approval?: ClusterNodeApproval | null,
): ClusterNode {
  const resolvedApproval = approval ?? null
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    icon: row.icon,
    isHub: row.isHub === 1,
    targetAgentId: row.targetAgentId,
    modelTier: row.modelTier,
    duty: row.duty,
    memory: row.memory,
    x: row.x,
    y: row.y,
    status: resolvedApproval ? 'approval' : row.status,
    scheduleMode: row.scheduleMode,
    intervalHours: row.intervalHours,
    nextRunAt: row.nextRunAt,
    wakesToday: row.wakesDayKey === todayKey ? row.wakesToday : 0,
    maxWakesPerDay: row.maxWakesPerDay,
    activeJobId: row.activeJobId,
    liveBubble: row.liveBubble,
    lastSummary: row.lastSummary,
    lastRunAt: row.lastRunAt,
    approval: resolvedApproval,
    logs: safeParseJsonArray<ClusterNodeLogEntry>(row.logsJson),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export function decodeEdge(row: RawEdgeRow): ClusterEdge {
  return {
    id: row.id,
    fromNodeId: row.fromNodeId,
    toNodeId: row.toNodeId,
    label: row.label,
    trigger: row.trigger,
    cooldownMinutes: row.cooldownMinutes,
    maxHops: row.maxHops,
    lastFiredAt: row.lastFiredAt,
    history: safeParseJsonArray<ClusterEdgeHistoryEntry>(row.historyJson),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export function decodeEvent(row: RawEventRow): ClusterLiveEvent {
  return {
    id: row.id,
    at: row.at,
    kind: row.kind,
    ...(row.fromNodeId ? { fromNodeId: row.fromNodeId } : {}),
    ...(row.toNodeId ? { toNodeId: row.toNodeId } : {}),
    ...(row.edgeId ? { edgeId: row.edgeId } : {}),
    ...(row.nodeId ? { nodeId: row.nodeId } : {}),
    label: row.label,
    tone: row.tone,
  }
}

export interface NormalizedCreateNodeValues {
  readonly name: string
  readonly role: string
  readonly icon: ClusterNodeIcon
  readonly targetAgentId: string
  readonly modelTier: ClusterModelTier
  readonly duty: string
  readonly scheduleMode: ClusterScheduleMode
  readonly intervalHours: ClusterIntervalHours
  readonly maxWakesPerDay: number
  readonly x: number
  readonly y: number
  readonly connectToNodeId?: string
  readonly connectFromNodeId?: string
  readonly edgeLabel: string
}

function resolveOptionalText(
  value: unknown,
  max: number,
  code: string,
  fallback: string,
): string {
  if (value === undefined) return fallback
  return normalizeText(value, max, code, true) || fallback
}

function resolveOptionalConnectId(value: unknown): string | undefined {
  return value ? normalizeText(value, 64, 'INVALID_CONNECT_NODE') : undefined
}

function resolveTemplate(templateKey: unknown) {
  if (templateKey === undefined || templateKey === '') return undefined
  const template = CLUSTER_DEFAULT_TEMPLATES.find((t) => t.key === templateKey)
  if (!template) throw new AssistantError(400, 'CLUSTER_TEMPLATE_NOT_FOUND')
  return template
}

function resolveCreateNodeDefaults(templateKey: unknown) {
  const tpl = resolveTemplate(templateKey)
  if (tpl) {
    return {
      name: tpl.name as string | undefined,
      role: tpl.role,
      icon: tpl.icon,
      targetAgentId: tpl.targetAgentId,
      modelTier: tpl.modelTier,
      duty: tpl.duty,
      scheduleMode: tpl.scheduleMode,
      intervalHours: tpl.intervalHours,
      edgeLabel: tpl.defaultEdgeLabel,
    }
  }
  return {
    name: undefined as string | undefined,
    role: '常驻专员',
    icon: 'spark' as ClusterNodeIcon,
    targetAgentId: 'research-assistant',
    modelTier: 'fast' as ClusterModelTier,
    duty: '按岗位职责巡检并汇报实质变化；无实质变化仅回复 HEARTBEAT_OK。',
    scheduleMode: 'manual' as ClusterScheduleMode,
    intervalHours: 24 as ClusterIntervalHours,
    edgeLabel: '信号交接',
  }
}

export function resolveCreateNodeValues(
  input: CreateClusterNodeRequest,
  defaultCoords: { x: number; y: number },
): NormalizedCreateNodeValues {
  const defaults = resolveCreateNodeDefaults(input.templateKey)
  const rawName = input.name || defaults.name
  return {
    name: normalizeText(rawName, 48, 'INVALID_NODE_NAME'),
    role: resolveOptionalText(input.role, 120, 'INVALID_NODE_ROLE', defaults.role),
    icon: normalizeIcon(input.icon, defaults.icon),
    targetAgentId: normalizeAgent(input.targetAgentId, defaults.targetAgentId),
    modelTier: normalizeTier(input.modelTier, defaults.modelTier),
    duty: resolveOptionalText(input.duty, 4000, 'INVALID_NODE_DUTY', defaults.duty),
    scheduleMode:
      input.scheduleMode !== undefined
        ? normalizeScheduleMode(input.scheduleMode)
        : defaults.scheduleMode,
    intervalHours: normalizeInterval(input.intervalHours, defaults.intervalHours),
    maxWakesPerDay:
      input.maxWakesPerDay !== undefined
        ? normalizeMaxWakesPerDay(input.maxWakesPerDay)
        : CLUSTER_DEFAULT_MAX_WAKES_PER_DAY,
    x: input.x !== undefined ? normalizeCoordinate(input.x, 'INVALID_COORDINATE') : defaultCoords.x,
    y: input.y !== undefined ? normalizeCoordinate(input.y, 'INVALID_COORDINATE') : defaultCoords.y,
    connectToNodeId: resolveOptionalConnectId(input.connectToNodeId),
    connectFromNodeId: resolveOptionalConnectId(input.connectFromNodeId),
    edgeLabel: resolveOptionalText(input.edgeLabel, 64, 'INVALID_EDGE_LABEL', defaults.edgeLabel),
  }
}

export interface NormalizedPatchNodeValues {
  readonly name: string
  readonly role: string
  readonly icon: ClusterNodeIcon
  readonly targetAgentId: string
  readonly modelTier: ClusterModelTier
  readonly duty: string
  readonly memory: string
  readonly x: number
  readonly y: number
  readonly status: ClusterNodeStatus
  readonly scheduleMode: ClusterScheduleMode
  readonly intervalHours: ClusterIntervalHours
  readonly nextRunAt: number | null
  readonly maxWakesPerDay: number
}

function resolvePatchedScheduleAndStatus(
  existing: ClusterNode,
  patch: PatchClusterNodeRequest,
  scheduleMode: ClusterScheduleMode,
  intervalHours: ClusterIntervalHours,
  nowMs: number,
): { status: ClusterNodeStatus; nextRunAt: number | null } {
  if (patch.paused === true) {
    return { status: 'paused', nextRunAt: null }
  }
  if (patch.paused === false) {
    const status: ClusterNodeStatus =
      existing.status === 'paused' ? (existing.activeJobId ? 'running' : 'sleep') : existing.status
    const nextRunAt = scheduleMode === 'interval' ? nowMs + intervalHours * HOUR_MS : null
    return { status, nextRunAt }
  }
  if (existing.status === 'paused') {
    return { status: 'paused', nextRunAt: null }
  }
  const scheduleChanged = patch.scheduleMode !== undefined || patch.intervalHours !== undefined
  const nextRunAt = scheduleChanged
    ? scheduleMode === 'interval'
      ? nowMs + intervalHours * HOUR_MS
      : null
    : existing.nextRunAt
  return { status: existing.status, nextRunAt }
}

export function resolvePatchNodeValues(
  existing: ClusterNode,
  patch: PatchClusterNodeRequest,
  nowMs: number,
): NormalizedPatchNodeValues {
  if (patch.paused !== undefined && typeof patch.paused !== 'boolean') {
    throw new AssistantError(400, 'INVALID_PAUSED')
  }
  if (existing.isHub && patch.paused === true) {
    throw new AssistantError(400, 'CLUSTER_HUB_IMMUTABLE')
  }
  const scheduleMode =
    patch.scheduleMode !== undefined ? normalizeScheduleMode(patch.scheduleMode) : existing.scheduleMode
  const intervalHours = normalizeInterval(patch.intervalHours, existing.intervalHours)
  const { status, nextRunAt } = resolvePatchedScheduleAndStatus(
    existing,
    patch,
    scheduleMode,
    intervalHours,
    nowMs,
  )
  return {
    name: patch.name !== undefined ? normalizeText(patch.name, 48, 'INVALID_NODE_NAME') : existing.name,
    role:
      patch.role !== undefined
        ? normalizeText(patch.role, 120, 'INVALID_NODE_ROLE', true)
        : existing.role,
    icon: normalizeIcon(patch.icon, existing.icon),
    targetAgentId: normalizeAgent(patch.targetAgentId, existing.targetAgentId),
    modelTier: normalizeTier(patch.modelTier, existing.modelTier),
    duty:
      patch.duty !== undefined
        ? normalizeText(patch.duty, 4000, 'INVALID_NODE_DUTY', true)
        : existing.duty,
    memory:
      patch.memory !== undefined
        ? normalizeText(patch.memory, MAX_MEMORY_CHARS, 'INVALID_NODE_MEMORY', true)
        : existing.memory,
    x: patch.x !== undefined ? normalizeCoordinate(patch.x, 'INVALID_COORDINATE') : existing.x,
    y: patch.y !== undefined ? normalizeCoordinate(patch.y, 'INVALID_COORDINATE') : existing.y,
    status,
    scheduleMode,
    intervalHours,
    nextRunAt,
    maxWakesPerDay:
      patch.maxWakesPerDay !== undefined
        ? normalizeMaxWakesPerDay(patch.maxWakesPerDay)
        : existing.maxWakesPerDay,
  }
}

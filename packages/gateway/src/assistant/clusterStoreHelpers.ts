import {
  CLUSTER_COORD_MAX,
  CLUSTER_COORD_MIN,
  CLUSTER_CYCLE_MAX_HOPS,
  CLUSTER_CYCLE_MIN_COOLDOWN_MINUTES,
  CLUSTER_DEFAULT_MAX_WAKES_PER_DAY,
  CLUSTER_DEFAULT_TEMPLATES,
  CLUSTER_HUB_NODE_ID,
  CLUSTER_MAX_WAKES_PER_DAY,
  CLUSTER_MIN_WAKES_PER_DAY,
  CLUSTER_NODE_MODEL_MAX_CHARS,
  CLUSTER_WEBHOOK_DEFAULT_COOLDOWN_SECONDS,
  isClusterIntervalHours,
  isClusterModelTier,
  isClusterNodeIcon,
  type AssistantClusterStats,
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
  type PatchClusterEdgeRequest,
  type PatchClusterNodeRequest,
} from '@openclaude/protocol'
import { AssistantError } from '../contracts/assistantErrors.js'
import { isPlatformAgentId } from '../contracts/delegateTarget.js'
import { CLUSTER_RUNS_SCHEMA_SQL } from './clusterTrace.js'
import {
  CLUSTER_WEBHOOK_NODE_MIGRATIONS,
  CLUSTER_WEBHOOK_SELECT_COLUMNS,
  decodeNodeWebhook,
  type ClusterNodeWebhookRawRow,
} from './clusterWebhook.js'

export const HUB_DEFAULT_X = 282
export const HUB_DEFAULT_Y = 170
export const CLUSTER_NODE_CLEARANCE_X = 264
export const CLUSTER_NODE_CLEARANCE_Y = 160
export const RELAYOUT_STEP_X = 370
export const RELAYOUT_STEP_Y = 250
export const DEFAULT_TZ_OFFSET_MINUTES = 480
export const MAX_NODE_LOGS = 30 // limit-registered: assistant.cluster-node-logs
export const MAX_EDGE_HISTORY = 20 // limit-registered: assistant.cluster-edge-history
export const MAX_STORED_EVENTS_PER_USER = 100 // limit-registered: assistant.cluster-stored-events
export const SNAPSHOT_RECENT_EVENTS_LIMIT = 25 // limit-registered: assistant.cluster-recent-events
export const MAX_MEMORY_CHARS = 12_000 // limit-registered: assistant.cluster-memory-chars
export const HOUR_MS = 3_600_000

const NODE_MODEL_RE = /^[a-zA-Z0-9._:/-]+$/

export const CLUSTER_NODE_MIGRATIONS: ReadonlyArray<readonly [string, string]> = [
  ['report_mode', 'ALTER TABLE assistant_cluster_nodes ADD COLUMN report_mode TEXT'],
  ['pause_source', 'ALTER TABLE assistant_cluster_nodes ADD COLUMN pause_source TEXT'],
  ['schedule_anchor', 'ALTER TABLE assistant_cluster_nodes ADD COLUMN schedule_anchor INTEGER'],
  ['active_hop_depth', 'ALTER TABLE assistant_cluster_nodes ADD COLUMN active_hop_depth INTEGER NOT NULL DEFAULT 0'],
  ['model', 'ALTER TABLE assistant_cluster_nodes ADD COLUMN model TEXT'],
  ['active_run_id', 'ALTER TABLE assistant_cluster_nodes ADD COLUMN active_run_id TEXT'],
  ['last_run_id', 'ALTER TABLE assistant_cluster_nodes ADD COLUMN last_run_id TEXT'],
  ['last_model', 'ALTER TABLE assistant_cluster_nodes ADD COLUMN last_model TEXT'],
  ...CLUSTER_WEBHOOK_NODE_MIGRATIONS,
]

export const NODE_COLUMNS = `user_id AS userId, id, name, role, icon, is_hub AS isHub,
  target_agent_id AS targetAgentId, model_tier AS modelTier, model, duty, memory, x, y, status,
  report_mode AS reportMode, pause_source AS pauseSource, schedule_anchor AS scheduleAnchor, schedule_mode AS scheduleMode, interval_hours AS intervalHours, next_run_at AS nextRunAt,
  wakes_today AS wakesToday, wakes_day_key AS wakesDayKey, max_wakes_per_day AS maxWakesPerDay,
  active_job_id AS activeJobId, active_run_id AS activeRunId, active_hop_depth AS activeHopDepth,
  live_bubble AS liveBubble, last_summary AS lastSummary, last_run_at AS lastRunAt,
  last_run_id AS lastRunId, last_model AS lastModel, logs_json AS logsJson,
  ${CLUSTER_WEBHOOK_SELECT_COLUMNS}, created_at AS createdAt, updated_at AS updatedAt`

export const EDGE_COLUMNS = `user_id AS userId, id, from_node_id AS fromNodeId,
  to_node_id AS toNodeId, label, trigger, cooldown_minutes AS cooldownMinutes,
  max_hops AS maxHops, last_fired_at AS lastFiredAt, history_json AS historyJson,
  created_at AS createdAt, updated_at AS updatedAt`

export const CLUSTER_STORE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS assistant_cluster_nodes (
    user_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL,
    icon TEXT NOT NULL, is_hub INTEGER NOT NULL DEFAULT 0, target_agent_id TEXT NOT NULL,
    model_tier TEXT NOT NULL, model TEXT, duty TEXT NOT NULL, memory TEXT NOT NULL DEFAULT '',
    x REAL NOT NULL, y REAL NOT NULL, status TEXT NOT NULL DEFAULT 'sleep',
    schedule_mode TEXT NOT NULL DEFAULT 'manual', interval_hours INTEGER NOT NULL DEFAULT 24,
    next_run_at INTEGER, wakes_today INTEGER NOT NULL DEFAULT 0,
    wakes_day_key TEXT NOT NULL DEFAULT '', max_wakes_per_day INTEGER NOT NULL DEFAULT 20,
    active_job_id TEXT, active_run_id TEXT, active_hop_depth INTEGER NOT NULL DEFAULT 0,
    live_bubble TEXT, last_summary TEXT, last_run_at INTEGER, last_run_id TEXT, last_model TEXT,
    logs_json TEXT NOT NULL DEFAULT '[]',
    webhook_enabled INTEGER NOT NULL DEFAULT 0, webhook_id TEXT, webhook_secret TEXT,
    webhook_require_signature INTEGER NOT NULL DEFAULT 0, webhook_prompt_template TEXT NOT NULL DEFAULT '',
    webhook_cooldown_sec INTEGER NOT NULL DEFAULT ${CLUSTER_WEBHOOK_DEFAULT_COOLDOWN_SECONDS},
    webhook_fire_count INTEGER NOT NULL DEFAULT 0, webhook_last_fired_at INTEGER,
    webhook_last_status TEXT, webhook_last_error TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, id)
  );
  CREATE INDEX IF NOT EXISTS assistant_cluster_nodes_active_job
    ON assistant_cluster_nodes(active_job_id) WHERE active_job_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS assistant_cluster_nodes_due
    ON assistant_cluster_nodes(status, schedule_mode, next_run_at);

  CREATE TABLE IF NOT EXISTS assistant_cluster_edges (
    user_id TEXT NOT NULL, id TEXT NOT NULL, from_node_id TEXT NOT NULL, to_node_id TEXT NOT NULL,
    label TEXT NOT NULL, trigger TEXT NOT NULL DEFAULT 'non_silent',
    cooldown_minutes INTEGER NOT NULL DEFAULT 10, max_hops INTEGER NOT NULL DEFAULT 4,
    last_fired_at INTEGER, history_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, id),
    UNIQUE (user_id, from_node_id, to_node_id)
  );
  CREATE INDEX IF NOT EXISTS assistant_cluster_edges_from
    ON assistant_cluster_edges(user_id, from_node_id);

  CREATE TABLE IF NOT EXISTS assistant_cluster_events (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL,
    from_node_id TEXT, to_node_id TEXT, edge_id TEXT, node_id TEXT,
    label TEXT NOT NULL, tone TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS assistant_cluster_events_user_at
    ON assistant_cluster_events(user_id, at DESC);

  CREATE TABLE IF NOT EXISTS assistant_cluster_meta (
    user_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL
  );
  ${CLUSTER_RUNS_SCHEMA_SQL}
`

export interface RawNodeRow extends ClusterNodeWebhookRawRow {
  userId: string
  id: string
  name: string
  role: string
  icon: ClusterNodeIcon
  isHub: number
  reportMode: ClusterNode['reportMode'] | null
  pauseSource: ClusterNode['pauseSource']
  scheduleAnchor: number | null
  targetAgentId: string
  modelTier: ClusterModelTier
  model: string | null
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
  activeRunId: string | null
  activeHopDepth: number
  liveBubble: string | null
  lastSummary: string | null
  lastRunAt: number | null
  lastRunId: string | null
  lastModel: string | null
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

export const STARTER_NODES = [
  {
    id: 'scout', name: '情报哨兵', role: '巡检 · 外部动态与线索雷达', icon: 'radar',
    targetAgentId: 'research-assistant', modelTier: 'fast', intervalHours: 24, offsetX: -370, offsetY: -250,
    duty: '定期巡检关注领域与关键项目变化，提炼高价值异动线索；无实质变化仅回复 HEARTBEAT_OK。',
  },
  {
    id: 'analyst', name: '深度研判员', role: '研究 · 被动唤醒深度拆解', icon: 'brain',
    targetAgentId: 'research-assistant', modelTier: 'heavy', intervalHours: 24, offsetX: 0, offsetY: -250,
    duty: '平时保持休眠节省额度；接收上游高价值线索后进行深入核验、影响评估与行动建议。',
  },
  {
    id: 'brief', name: '简报主笔', role: '写作 · 极简早报与汇总', icon: 'pen',
    targetAgentId: 'deep-writer-knowledge', modelTier: 'balanced', intervalHours: 24, offsetX: 370, offsetY: -250,
    duty: '将多源研判结果压缩为 3–5 条结论先行的高可读速览，剔除重复信息后汇交个人助理。',
  },
  {
    id: 'watchdog', name: '代码守夜人', role: '工程 · 构建回归与质量巡检', icon: 'code',
    targetAgentId: 'coding-assistant', modelTier: 'fast', intervalHours: 6, offsetX: -370, offsetY: 0,
    duty: '巡检关键仓库状态、单测回归与未决告警；一切正常仅回复 HEARTBEAT_OK，异常才定位根因并上报。',
  },
  {
    id: 'steward', name: '日程与账单管家', role: '事务 · 待办与高危审批守门', icon: 'shield',
    targetAgentId: 'personal-butler', modelTier: 'fast', intervalHours: 24, offsetX: 370, offsetY: 0,
    duty: '跟踪到期提醒、重要日程与资源额度异动；凡涉外发、删除或扣费一律准备建议并挂起等你拍板。',
  },
] as const

export const STARTER_EDGES = [
  { id: 'edge-scout-analyst', fromNodeId: 'scout', toNodeId: 'analyst', label: '高价值线索' },
  { id: 'edge-analyst-brief', fromNodeId: 'analyst', toNodeId: 'brief', label: '研判结论交接' },
  { id: 'edge-brief-hub', fromNodeId: 'brief', toNodeId: CLUSTER_HUB_NODE_ID, label: '极简早报推送' },
  { id: 'edge-watchdog-analyst', fromNodeId: 'watchdog', toNodeId: 'analyst', label: '回归异常线索' },
  { id: 'edge-watchdog-hub', fromNodeId: 'watchdog', toNodeId: CLUSTER_HUB_NODE_ID, label: '构建异常告警' },
  { id: 'edge-steward-hub', fromNodeId: 'steward', toNodeId: CLUSTER_HUB_NODE_ID, label: '待拍板回传' },
] as const

const UPSTREAM_DIRS: ReadonlyArray<readonly [number, number]> = [
  [-1, 0], [0, -1], [-1, -1], [-1, 1], [0, 1], [1, -1], [1, 0], [1, 1],
]
const DOWNSTREAM_DIRS: ReadonlyArray<readonly [number, number]> = [
  [1, 0], [0, 1], [1, 1], [1, -1], [0, -1], [-1, 1], [-1, 0], [-1, -1],
]
const NEUTRAL_DIRS: ReadonlyArray<readonly [number, number]> = [
  [1, 0], [-1, 0], [0, -1], [0, 1], [1, -1], [-1, -1], [1, 1], [-1, 1],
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

function bfsAssignLayers(
  start: string,
  adj: Map<string, string[]>,
  layers: Map<string, number>,
  delta: number,
): void {
  const queue: string[] = [start]
  while (queue.length > 0) {
    const cur = queue.shift()!
    const nextLayer = (layers.get(cur) ?? 0) + delta
    for (const nxt of adj.get(cur) ?? []) {
      if (!layers.has(nxt)) {
        layers.set(nxt, nextLayer)
        queue.push(nxt)
      }
    }
  }
}

function assignNodeLayers(
  nodes: readonly Pick<ClusterNode, 'id' | 'isHub'>[],
  edges: readonly Pick<ClusterEdge, 'fromNodeId' | 'toNodeId'>[],
): Map<string, number> {
  const nodeIds = new Set(nodes.map((n) => n.id))
  const incoming = new Map<string, string[]>()
  const outgoing = new Map<string, string[]>()
  for (const e of edges) {
    if (!nodeIds.has(e.fromNodeId) || !nodeIds.has(e.toNodeId)) continue
    incoming.set(e.toNodeId, [...(incoming.get(e.toNodeId) ?? []), e.fromNodeId])
    outgoing.set(e.fromNodeId, [...(outgoing.get(e.fromNodeId) ?? []), e.toNodeId])
  }
  const hubId = nodes.find((n) => n.isHub)?.id ?? CLUSTER_HUB_NODE_ID
  const layers = new Map<string, number>([[hubId, 0]])
  bfsAssignLayers(hubId, incoming, layers, 1)
  bfsAssignLayers(hubId, outgoing, layers, -1)
  let maxLayer = 0
  for (const l of layers.values()) maxLayer = Math.max(maxLayer, l)
  for (const n of nodes) {
    if (!layers.has(n.id)) layers.set(n.id, maxLayer + 1)
  }
  return layers
}

export function computeRelayoutCoords(
  nodes: readonly Pick<ClusterNode, 'id' | 'isHub' | 'createdAt'>[],
  edges: readonly Pick<ClusterEdge, 'fromNodeId' | 'toNodeId'>[],
): Map<string, { x: number; y: number }> {
  const starterById = new Map<string, (typeof STARTER_NODES)[number]>(
    STARTER_NODES.map((n) => [n.id, n]),
  )
  const coords = new Map<string, { x: number; y: number }>()
  if (nodes.every((n) => n.isHub || starterById.has(n.id))) {
    for (const n of nodes) {
      const s = starterById.get(n.id)
      coords.set(
        n.id,
        s
          ? { x: roundCoord(HUB_DEFAULT_X + s.offsetX), y: roundCoord(HUB_DEFAULT_Y + s.offsetY) }
          : { x: HUB_DEFAULT_X, y: HUB_DEFAULT_Y },
      )
    }
    return coords
  }

  const layers = assignNodeLayers(nodes, edges)
  const byLayer = new Map<number, Array<Pick<ClusterNode, 'id' | 'isHub' | 'createdAt'>>>()
  for (const n of nodes) {
    const l = layers.get(n.id) ?? 1
    byLayer.set(l, [...(byLayer.get(l) ?? []), n])
  }
  for (const [layer, group] of byLayer) {
    group.sort(
      (a, b) => Number(b.isHub) - Number(a.isHub) || a.createdAt - b.createdAt || a.id.localeCompare(b.id),
    )
    const y = roundCoord(HUB_DEFAULT_Y - layer * RELAYOUT_STEP_Y)
    for (const [idx, node] of group.entries()) {
      coords.set(node.id, {
        x: roundCoord(HUB_DEFAULT_X + (idx - (group.length - 1) / 2) * RELAYOUT_STEP_X),
        y,
      })
    }
  }
  return coords
}

export function dayKey(nowMs: number, tzOffsetMinutes = DEFAULT_TZ_OFFSET_MINUTES): string {
  const offset = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : DEFAULT_TZ_OFFSET_MINUTES
  return new Date(nowMs + offset * 60_000).toISOString().slice(0, 10)
}

export function safeParseJsonArray<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

export function prependNodeLog(logsJson: string, entry: ClusterNodeLogEntry): string {
  const prev = safeParseJsonArray<ClusterNodeLogEntry>(logsJson)
  return JSON.stringify([entry, ...prev].slice(0, MAX_NODE_LOGS))
}

export function computeClusterStats(
  nodes: readonly ClusterNode[],
  totalApprovalCount?: number,
): AssistantClusterStats {
  let activeCount = 0
  let sleepingCount = 0
  let pausedCount = 0
  let approvalCount = 0
  let wakesToday = 0
  let dailyBudgetCap = 0
  for (const node of nodes) {
    if (node.activeJobId || node.status === 'running') activeCount++
    else if (node.status === 'sleep') sleepingCount++
    else if (node.status === 'paused') pausedCount++
    else if (node.status === 'approval') approvalCount += node.pendingApprovalCount ?? 1
    wakesToday += node.wakesToday
    dailyBudgetCap += node.maxWakesPerDay
  }
  return {
    activeCount,
    sleepingCount,
    pausedCount,
    approvalCount: totalApprovalCount ?? approvalCount,
    wakesToday,
    dailyBudgetCap,
  }
}

export function normalizeOptionalModel(value: unknown, fallback: string | null = null): string | null {
  if (value === undefined) return fallback
  if (value === null) return null
  if (typeof value !== 'string' || value.includes('\0')) throw new AssistantError(400, 'INVALID_NODE_MODEL')
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.length > CLUSTER_NODE_MODEL_MAX_CHARS || !NODE_MODEL_RE.test(trimmed)) {
    throw new AssistantError(400, 'INVALID_NODE_MODEL')
  }
  return trimmed
}

export function normalizeText(value: unknown, max: number, code: string, allowEmpty = false): string {
  if (typeof value !== 'string' || value.includes('\0')) throw new AssistantError(400, code)
  const trimmed = value.trim()
  if ((!allowEmpty && !trimmed) || trimmed.length > max) throw new AssistantError(400, code)
  return trimmed
}

export function normalizeCoordinate(value: unknown, code: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < CLUSTER_COORD_MIN ||
    value > CLUSTER_COORD_MAX
  ) {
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
  if (value !== 'manual' && value !== 'interval') throw new AssistantError(400, 'INVALID_SCHEDULE_MODE')
  return value
}

export function normalizeEdgeTrigger(value: unknown): ClusterEdgeTrigger {
  if (value !== 'non_silent' && value !== 'always') throw new AssistantError(400, 'INVALID_EDGE_TRIGGER')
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

export function resolvePatchEdgeValues(
  existing: ClusterEdge,
  patch: PatchClusterEdgeRequest,
  cycleDetected: boolean,
): { label: string; trigger: ClusterEdgeTrigger; cooldownMinutes: number; maxHops: number } {
  const label =
    patch.label !== undefined
      ? normalizeText(patch.label, 64, 'INVALID_EDGE_LABEL', true) || '信号交接'
      : existing.label
  const trigger = patch.trigger !== undefined ? normalizeEdgeTrigger(patch.trigger) : existing.trigger
  const rawCooldown =
    patch.cooldownMinutes !== undefined
      ? normalizeCooldownMinutes(patch.cooldownMinutes)
      : existing.cooldownMinutes
  const rawMaxHops = patch.maxHops !== undefined ? normalizeMaxHops(patch.maxHops) : existing.maxHops
  return {
    label,
    trigger,
    cooldownMinutes: cycleDetected
      ? Math.max(rawCooldown, CLUSTER_CYCLE_MIN_COOLDOWN_MINUTES)
      : rawCooldown,
    maxHops: cycleDetected ? Math.min(rawMaxHops, CLUSTER_CYCLE_MAX_HOPS) : rawMaxHops,
  }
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
  pendingApprovalCount?: number,
): ClusterNode {
  const resolvedApproval = approval ?? null
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    icon: row.icon,
    isHub: row.isHub === 1,
    reportMode: row.reportMode ?? 'handoff',
    pauseSource: row.pauseSource,
    scheduleAnchor: row.scheduleAnchor,
    targetAgentId: row.targetAgentId,
    modelTier: row.modelTier,
    model: row.model ?? null,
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
    activeRunId: row.activeRunId ?? null,
    liveBubble: row.liveBubble,
    lastSummary: row.lastSummary,
    lastRunAt: row.lastRunAt,
    lastRunId: row.lastRunId ?? null,
    lastModel: row.lastModel ?? null,
    webhook: decodeNodeWebhook(row),
    approval: resolvedApproval,
    ...(pendingApprovalCount && pendingApprovalCount > 0 ? { pendingApprovalCount } : {}),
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
  readonly model: string | null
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

function resolveOptionalText(value: unknown, max: number, code: string, fallback: string): string {
  if (value === undefined) return fallback
  return normalizeText(value, max, code, true) || fallback
}

function resolveCreateNodeDefaults(templateKey: unknown) {
  let tpl: (typeof CLUSTER_DEFAULT_TEMPLATES)[number] | undefined
  if (templateKey !== undefined && templateKey !== '') {
    tpl = CLUSTER_DEFAULT_TEMPLATES.find((t) => t.key === templateKey)
    if (!tpl) throw new AssistantError(400, 'CLUSTER_TEMPLATE_NOT_FOUND')
  }
  return {
    name: tpl?.name as string | undefined,
    role: tpl?.role ?? '常驻专员',
    icon: (tpl?.icon ?? 'spark') as ClusterNodeIcon,
    targetAgentId: tpl?.targetAgentId ?? 'research-assistant',
    modelTier: (tpl?.modelTier ?? 'fast') as ClusterModelTier,
    duty: tpl?.duty ?? '按岗位职责巡检并汇报实质变化；无实质变化仅回复 HEARTBEAT_OK。',
    scheduleMode: (tpl?.scheduleMode ?? 'manual') as ClusterScheduleMode,
    intervalHours: (tpl?.intervalHours ?? 24) as ClusterIntervalHours,
    edgeLabel: tpl?.defaultEdgeLabel ?? '信号交接',
  }
}

export function resolveCreateNodeValues(
  input: CreateClusterNodeRequest,
  defaultCoords: { x: number; y: number },
): NormalizedCreateNodeValues {
  const d = resolveCreateNodeDefaults(input.templateKey)
  return {
    name: normalizeText(input.name || d.name, 48, 'INVALID_NODE_NAME'),
    role: resolveOptionalText(input.role, 120, 'INVALID_NODE_ROLE', d.role),
    icon: normalizeIcon(input.icon, d.icon),
    targetAgentId: normalizeAgent(input.targetAgentId, d.targetAgentId),
    modelTier: normalizeTier(input.modelTier, d.modelTier),
    model: normalizeOptionalModel(input.model, null),
    duty: resolveOptionalText(input.duty, 4000, 'INVALID_NODE_DUTY', d.duty),
    scheduleMode:
      input.scheduleMode !== undefined ? normalizeScheduleMode(input.scheduleMode) : d.scheduleMode,
    intervalHours: normalizeInterval(input.intervalHours, d.intervalHours),
    maxWakesPerDay:
      input.maxWakesPerDay !== undefined
        ? normalizeMaxWakesPerDay(input.maxWakesPerDay)
        : CLUSTER_DEFAULT_MAX_WAKES_PER_DAY,
    x: input.x !== undefined ? normalizeCoordinate(input.x, 'INVALID_COORDINATE') : defaultCoords.x,
    y: input.y !== undefined ? normalizeCoordinate(input.y, 'INVALID_COORDINATE') : defaultCoords.y,
    connectToNodeId: input.connectToNodeId
      ? normalizeText(input.connectToNodeId, 64, 'INVALID_CONNECT_NODE')
      : undefined,
    connectFromNodeId: input.connectFromNodeId
      ? normalizeText(input.connectFromNodeId, 64, 'INVALID_CONNECT_NODE')
      : undefined,
    edgeLabel: resolveOptionalText(input.edgeLabel, 64, 'INVALID_EDGE_LABEL', d.edgeLabel),
  }
}

export interface NormalizedPatchNodeValues {
  readonly name: string
  readonly role: string
  readonly icon: ClusterNodeIcon
  readonly targetAgentId: string
  readonly modelTier: ClusterModelTier
  readonly model: string | null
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
  if (patch.paused === true) return { status: 'paused', nextRunAt: null }
  if (patch.paused === false) {
    const status: ClusterNodeStatus =
      existing.status === 'paused' ? (existing.activeJobId ? 'running' : 'sleep') : existing.status
    return { status, nextRunAt: scheduleMode === 'interval' ? nowMs + intervalHours * HOUR_MS : null }
  }
  if (existing.status === 'paused') return { status: 'paused', nextRunAt: null }
  const changed = patch.scheduleMode !== undefined || patch.intervalHours !== undefined || patch.scheduleAnchor !== undefined
  const nextRunAt = changed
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
  if (patch.scheduleAnchor !== undefined && patch.scheduleAnchor !== null &&
      (!Number.isSafeInteger(patch.scheduleAnchor) || patch.scheduleAnchor < nowMs - HOUR_MS ||
        patch.scheduleAnchor > nowMs + 24 * HOUR_MS)) throw new AssistantError(400, 'INVALID_SCHEDULE_ANCHOR')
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
      patch.role !== undefined ? normalizeText(patch.role, 120, 'INVALID_NODE_ROLE', true) : existing.role,
    icon: normalizeIcon(patch.icon, existing.icon),
    targetAgentId: normalizeAgent(patch.targetAgentId, existing.targetAgentId),
    modelTier: normalizeTier(patch.modelTier, existing.modelTier),
    model: normalizeOptionalModel(patch.model, existing.model ?? null),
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

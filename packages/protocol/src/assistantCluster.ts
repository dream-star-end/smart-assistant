/**
 * Personal Assistant Resident Agent Cluster (常驻 Agent 集群画布) shared protocol contract.
 * Node-free module: safe for both Node (@openclaude/protocol) and browser (@openclaude/protocol/browser).
 */

/** Only controls the coordinator route. Explicit specialist-to-specialist edges are work orders. */
export type ClusterReportMode = 'direct' | 'copy' | 'handoff' | 'escalate'
export interface ClusterWorkEntry {
  readonly id: number
  readonly nodeId: string
  readonly runId: string
  readonly at: number
  readonly kind: 'question' | 'reply' | 'report' | 'update' | 'alert' | 'escalate' | 'resolved' | 'failure'
  readonly text: string
  readonly topic?: string
  readonly route: 'thread' | 'inbox' | 'copy' | 'handoff' | 'merged' | 'held'
}

export type ClusterNodeIcon = 'hub' | 'radar' | 'brain' | 'pen' | 'code' | 'shield' | 'spark'
export type ClusterModelTier = 'fast' | 'balanced' | 'heavy'
export type ClusterNodeStatus = 'sleep' | 'running' | 'approval' | 'paused' | 'error'
export type ClusterScheduleMode = 'manual' | 'interval'
export type ClusterEdgeTrigger = 'non_silent' | 'always'
export type ClusterIntervalHours = 1 | 6 | 12 | 24

export const CLUSTER_HUB_NODE_ID = 'hub'
export const CLUSTER_MAX_NODES = 24
export const CLUSTER_MAX_EDGES = 64
export const CLUSTER_DEFAULT_MAX_WAKES_PER_DAY = 20
export const CLUSTER_MIN_WAKES_PER_DAY = 1
export const CLUSTER_MAX_WAKES_PER_DAY = 100
export const CLUSTER_DEFAULT_COOLDOWN_MINUTES = 10
export const CLUSTER_CYCLE_MIN_COOLDOWN_MINUTES = 15
export const CLUSTER_DEFAULT_MAX_HOPS = 4
export const CLUSTER_CYCLE_MAX_HOPS = 2
export const CLUSTER_COORD_MIN = -50_000
export const CLUSTER_COORD_MAX = 50_000 // limit-registered: assistant.cluster-coord-max
export const CLUSTER_WEBHOOK_ID_PREFIX = 'cwh_'
export const CLUSTER_WEBHOOK_DEFAULT_COOLDOWN_SECONDS = 30
export const CLUSTER_WEBHOOK_MAX_COOLDOWN_SECONDS = 3600 // limit-registered: assistant.cluster-webhook-max-cooldown-sec
export const CLUSTER_NODE_MODEL_MAX_CHARS = 128 // limit-registered: assistant.cluster-node-model-max-chars

export type ClusterRunTriggerKind = 'manual' | 'interval' | 'edge' | 'webhook' | 'approval'
export type ClusterRunStatus = 'running' | 'completed' | 'silent' | 'error' | 'approval'
export type ClusterRunStepKind =
  | 'thinking'
  | 'tool'
  | 'plan'
  | 'text'
  | 'steer'
  | 'edge_out'
  | 'error'
  | 'system'

export interface ClusterNodeLogEntry {
  readonly id: string
  readonly at: number
  readonly kind: 'wake' | 'done' | 'silent' | 'steer' | 'approval' | 'error' | 'edge' | 'system' | 'webhook'
  readonly text: string
}

export interface ClusterNodeWebhookInfo {
  readonly enabled: boolean
  readonly hookId: string
  readonly endpoint: string
  readonly ingressPath?: string
  readonly requireSignature: boolean
  readonly promptTemplate: string
  readonly cooldownSeconds: number
  readonly hasSecret: boolean
  readonly secretPreview?: string
  readonly fireCount: number
  readonly lastFiredAt: number | null
  readonly lastStatus?: 'ok' | 'error' | 'blocked'
  readonly lastError?: string
}

export interface ClusterRunStep {
  readonly id: string
  readonly kind: ClusterRunStepKind
  readonly at: number
  readonly finishedAt?: number
  readonly label: string
  readonly status?: 'running' | 'done' | 'error'
  readonly toolCallId?: string
  readonly toolName?: string
  readonly inputSummary?: string
  readonly outputPreview?: string
  readonly text?: string
}

export interface ClusterNodeRunSummary {
  readonly runId: string
  readonly nodeId: string
  readonly jobId: string | null
  readonly sessionKey: string | null
  readonly triggerKind: ClusterRunTriggerKind
  readonly triggerReason: string
  readonly model: string | null
  readonly status: ClusterRunStatus
  readonly startedAt: number
  readonly finishedAt: number | null
  readonly durationMs: number | null
  readonly stepCount: number
  readonly toolCount: number
  readonly summary: string | null
  readonly error: string | null
  readonly inputTokens?: number
  readonly outputTokens?: number
}

export interface ClusterNodeRunDetail extends ClusterNodeRunSummary {
  readonly promptPreview: string | null
  readonly outputText: string | null
  readonly steps: readonly ClusterRunStep[]
}

export interface ClusterNodeApproval {
  readonly confirmationId: string
  readonly title: string
  readonly reason: string
  readonly kind: 'risk' | 'budget'
  readonly expiresAt: number
}

export interface ClusterNode {
  readonly reportMode?: ClusterReportMode
  readonly id: string
  readonly name: string
  readonly role: string
  readonly icon: ClusterNodeIcon
  readonly isHub: boolean
  readonly pauseSource?: 'group' | 'archive' | null
  readonly scheduleAnchor?: number | null
  readonly targetAgentId: string
  readonly modelTier: ClusterModelTier
  /** Optional explicit concrete catalog model slug; null/undefined uses `modelTier` auto-mapping. */
  readonly model?: string | null
  readonly duty: string
  readonly memory: string
  readonly x: number
  readonly y: number
  readonly status: ClusterNodeStatus
  readonly scheduleMode: ClusterScheduleMode
  readonly intervalHours: ClusterIntervalHours
  readonly nextRunAt: number | null
  readonly wakesToday: number
  readonly maxWakesPerDay: number
  readonly activeJobId: string | null
  readonly activeRunId?: string | null
  readonly liveBubble: string | null
  readonly lastSummary: string | null
  readonly lastRunAt: number | null
  readonly lastRunId?: string | null
  readonly lastModel?: string | null
  readonly webhook?: ClusterNodeWebhookInfo | null
  readonly approval: ClusterNodeApproval | null
  readonly pendingApprovalCount?: number
  readonly logs: readonly ClusterNodeLogEntry[]
  readonly createdAt: number
  readonly updatedAt: number
}

export interface ClusterEdgeHistoryEntry {
  readonly id: string
  readonly at: number
  readonly text: string
  readonly blockedReason?: string
}

export interface ClusterEdge {
  readonly id: string
  readonly fromNodeId: string
  readonly toNodeId: string
  readonly label: string
  readonly trigger: ClusterEdgeTrigger
  readonly cooldownMinutes: number
  readonly maxHops: number
  readonly lastFiredAt: number | null
  readonly history: readonly ClusterEdgeHistoryEntry[]
  readonly createdAt: number
  readonly updatedAt: number
}

export interface ClusterLiveEvent {
  readonly id: string
  readonly at: number
  readonly kind: 'edge_fire' | 'node_wake' | 'node_done' | 'node_error' | 'guardrail_block' | 'approval_pending'
  readonly fromNodeId?: string
  readonly toNodeId?: string
  readonly edgeId?: string
  readonly nodeId?: string
  readonly label: string
  readonly tone: 'accent' | 'green' | 'amber' | 'red'
}

export interface ClusterTemplate {
  readonly reportMode?: ClusterReportMode
  readonly key: string
  readonly name: string
  readonly role: string
  readonly icon: ClusterNodeIcon
  readonly targetAgentId: string
  readonly modelTier: ClusterModelTier
  readonly scheduleMode: ClusterScheduleMode
  readonly intervalHours: ClusterIntervalHours
  readonly duty: string
  readonly defaultEdgeLabel: string
}

export interface AssistantClusterStats {
  readonly activeCount: number
  readonly sleepingCount: number
  readonly pausedCount: number
  readonly approvalCount: number
  readonly wakesToday: number
  readonly dailyBudgetCap: number
}

export type ClusterOutcomeState = 'open' | 'following' | 'verify' | 'closed'

// Only the currently outstanding experience decision. Internal work and
// technical verification are tracked independently from the owner's choice.
export type ClusterOutcomeReview =
  | { readonly kind: 'ui'; readonly before: string; readonly after: string; readonly impact: string }
  | { readonly kind: 'metric'; readonly name: string; readonly unit: string; readonly before: number;
      readonly after: number; readonly target?: number; readonly better: 'lower' | 'higher';
      readonly regressed: boolean; readonly missed: boolean; readonly impact: string }

export interface ClusterOutcome {
  readonly review?: ClusterOutcomeReview
  readonly id: string
  readonly version: number
  readonly topic?: string
  readonly title: string
  readonly summary: string
  readonly nextStep: string
  readonly state: ClusterOutcomeState
  readonly kind: ClusterWorkEntry['kind']
  readonly ownerNodeId: string
  readonly nodeIds: readonly string[]
  readonly latestNodeId: string
  readonly latestRunId: string
  readonly firstAt: number
  readonly updatedAt: number
  readonly count: number
  readonly merged: number
  readonly evidence?: string
  readonly ticket?: { readonly identifier: string; readonly title: string; readonly status: string }
  readonly history: readonly {
    readonly at: number
    readonly label: string
    readonly nodeId?: string
    readonly runId?: string
    readonly text?: string
  }[]
}

export interface ClusterOutcomeStats {
  readonly open: number
  readonly following: number
  readonly verify: number
  readonly closed: number
  readonly reports: number
  readonly merged: number
}

/** An explicit owner command, not a model-generated report or an instruction to mutate a ticket. */
export interface ClusterOutcomeRequest {
  readonly id: string
  readonly expectedVersion: number
  readonly action: 'follow' | 'link' | 'unlink' | 'verify' | 'close' | 'reopen' | 'accept' | 'return'
  readonly ownerNodeId?: string
  readonly identifier?: string
  readonly evidence?: string
}

export interface AssistantClusterSnapshot {
  readonly ok: true
  readonly revision: number
  readonly receipts?: readonly {
    readonly id: number
    readonly nodeId: string
    readonly state: 'pending' | 'delivered' | 'read'
    readonly createdAt: number
    readonly deliveredAt: number | null
    readonly readAt: number | null
    readonly directJobId?: string
    readonly directRunId?: string
    readonly quiet: boolean
    /** Delivery to the main session failed; the item remains in the inbox. */
    readonly deliveryFailed?: boolean
  }[]
  readonly reviewPolicy?: 'experience'
  readonly outcomes?: readonly ClusterOutcome[]
  readonly outcomeStats?: ClusterOutcomeStats
  readonly outcomeBoardAvailable?: boolean
  readonly reports?: readonly ClusterWorkEntry[]
  readonly tracking?: readonly ClusterWorkEntry[]
  readonly archivedNodes?: readonly Pick<ClusterNode, 'id' | 'name'>[]
  readonly nodes: readonly ClusterNode[]
  readonly edges: readonly ClusterEdge[]
  readonly recentEvents: readonly ClusterLiveEvent[]
  readonly templates: readonly ClusterTemplate[]
  readonly stats: AssistantClusterStats
  readonly updatedAt: number
}

export interface CreateClusterNodeRequest {
  readonly reportMode?: ClusterReportMode
  readonly name: string
  readonly role?: string
  readonly icon?: ClusterNodeIcon
  readonly targetAgentId?: string
  readonly modelTier?: ClusterModelTier
  readonly model?: string | null
  readonly duty?: string
  readonly x?: number
  readonly y?: number
  readonly scheduleMode?: ClusterScheduleMode
  readonly intervalHours?: ClusterIntervalHours
  readonly maxWakesPerDay?: number
  readonly connectToNodeId?: string
  readonly connectFromNodeId?: string
  readonly edgeLabel?: string
  readonly templateKey?: string
}

export interface PatchClusterNodeRequest {
  readonly reportMode?: ClusterReportMode
  readonly name?: string
  readonly role?: string
  readonly icon?: ClusterNodeIcon
  readonly targetAgentId?: string
  readonly modelTier?: ClusterModelTier
  readonly model?: string | null
  readonly duty?: string
  readonly memory?: string
  readonly x?: number
  readonly y?: number
  readonly paused?: boolean
  readonly archived?: boolean
  readonly scheduleAnchor?: number | null
  readonly scheduleMode?: ClusterScheduleMode
  readonly intervalHours?: ClusterIntervalHours
  readonly maxWakesPerDay?: number
}

export interface ConfigureClusterNodeWebhookRequest {
  readonly enabled?: boolean
  readonly requireSignature?: boolean
  readonly promptTemplate?: string
  readonly cooldownSeconds?: number
  readonly rotateSecret?: boolean
}

export interface TestClusterNodeWebhookRequest {
  readonly payload?: unknown
}

export interface CreateClusterEdgeRequest {
  readonly fromNodeId: string
  readonly toNodeId: string
  readonly label?: string
  readonly trigger?: ClusterEdgeTrigger
  readonly cooldownMinutes?: number
  readonly maxHops?: number
}

export interface PatchClusterEdgeRequest {
  readonly label?: string
  readonly trigger?: ClusterEdgeTrigger
  readonly cooldownMinutes?: number
  readonly maxHops?: number
}

export interface WakeClusterNodeRequest {
  readonly conversation?: boolean
  readonly prompt?: string
  readonly reason?: string
}

export interface SteerClusterNodeRequest {
  readonly message: string
}

export interface ClusterCommandRequest {
  readonly text: string
}

export interface AssistantClusterMutateResponse {
  readonly ok: true
  readonly snapshot: AssistantClusterSnapshot
  readonly createdNodeId?: string
  readonly createdEdgeId?: string
  readonly cycleDetected?: boolean
  readonly clampedMaxHops?: number
  readonly jobId?: string
  readonly runId?: string
  readonly approvalPending?: boolean
  readonly confirmationId?: string
  readonly webhook?: ClusterNodeWebhookInfo | null
  readonly secret?: string
  readonly reply?: string
}

export interface ClusterNodeWebhookResponse {
  readonly ok: true
  readonly webhook: ClusterNodeWebhookInfo
  readonly secret?: string
  readonly snapshot: AssistantClusterSnapshot
}

export interface ClusterNodeRunsListResponse {
  readonly journal?: readonly ClusterWorkEntry[]
  readonly ok: true
  readonly nodeId: string
  readonly runs: readonly ClusterNodeRunSummary[]
}

export interface ClusterNodeRunDetailResponse {
  readonly ok: true
  readonly nodeId: string
  readonly run: ClusterNodeRunDetail
}

export const CLUSTER_DEFAULT_TEMPLATES: readonly ClusterTemplate[] = [
  {
    key: 'alert-watch',
    reportMode: 'escalate',
    name: '平台告警值守',
    role: '监控 · 告警分级与跟进',
    icon: 'shield',
    targetAgentId: 'coding-assistant',
    modelTier: 'balanced',
    scheduleMode: 'manual',
    intervalHours: 1,
    duty: '只读检查用户指定的告警源，负责去重、分级、初查并持续跟踪到恢复。无法访问时明确报告未检查；严重异常、影响扩大或恢复时报告证据与建议，跨岗位协作才请求升级。无变化只回复 HEARTBEAT_OK。不重启、不改配置，线上变更必须另行批准。',
    defaultEdgeLabel: '告警与恢复',
  },
  {
    key: 'paper-radar',
    name: '论文雷达',
    role: '科研 · 新论文与技术动态扫描',
    icon: 'radar',
    targetAgentId: 'research-assistant',
    modelTier: 'fast',
    scheduleMode: 'manual',
    intervalHours: 24,
    duty: '定期巡检指定技术方向与论文进展，筛出高相关度条目；无新变化仅回复 HEARTBEAT_OK。',
    defaultEdgeLabel: '高价值论文线索',
  },
  {
    key: 'deep-analyst',
    name: '深度研判员',
    role: '研究 · 被动唤醒深度拆解',
    icon: 'brain',
    targetAgentId: 'research-assistant',
    modelTier: 'heavy',
    scheduleMode: 'manual',
    intervalHours: 24,
    duty: '平时保持休眠节省额度；被上游高价值信号唤醒后拆解原文要点、风险与可执行建议。',
    defaultEdgeLabel: '研判结论交接',
  },
  {
    key: 'brief-writer',
    name: '简报主笔',
    role: '写作 · 极简早报与汇总',
    icon: 'pen',
    targetAgentId: 'deep-writer-knowledge',
    modelTier: 'balanced',
    scheduleMode: 'manual',
    intervalHours: 24,
    duty: '把多源研判结果压缩为 3–5 条结论先行的高可读速览，剔除重复废话后汇交个人助理。',
    defaultEdgeLabel: '极简早报推送',
  },
  {
    key: 'code-watchdog',
    name: '代码守夜人',
    role: '工程 · 构建回归与质量巡检',
    icon: 'code',
    targetAgentId: 'coding-assistant',
    modelTier: 'fast',
    scheduleMode: 'manual',
    intervalHours: 6,
    duty: '巡检关键仓库状态、单测回归与未决告警；一切正常仅回复 HEARTBEAT_OK，异常才定位根因并上报。',
    defaultEdgeLabel: '构建异常告警',
  },
  {
    key: 'ops-steward',
    name: '日程与账单管家',
    role: '事务 · 待办与高危审批守门',
    icon: 'shield',
    targetAgentId: 'personal-butler',
    modelTier: 'fast',
    scheduleMode: 'manual',
    intervalHours: 24,
    duty: '跟踪到期提醒、待办与资源额度异动；凡涉外发、删除或扣费一律准备建议并挂起等你拍板。',
    defaultEdgeLabel: '待拍板回传',
  },
  {
    key: 'qa-verifier',
    name: '测试验尸官',
    role: 'QA · 失败复现与根因排查',
    icon: 'spark',
    targetAgentId: 'qa-automation-engineer',
    modelTier: 'balanced',
    scheduleMode: 'manual',
    intervalHours: 12,
    duty: '接收上游失败信号后隔离复现最小用例，给出可验证的修复建议，不擅自修改生产配置。',
    defaultEdgeLabel: '复现报告交接',
  },
] as const

export function isClusterNodeIcon(value: unknown): value is ClusterNodeIcon {
  return value === 'hub' || value === 'radar' || value === 'brain' || value === 'pen' || value === 'code' || value === 'shield' || value === 'spark'
}

export function isClusterModelTier(value: unknown): value is ClusterModelTier {
  return value === 'fast' || value === 'balanced' || value === 'heavy'
}

export function isClusterIntervalHours(value: unknown): value is ClusterIntervalHours {
  return value === 1 || value === 6 || value === 12 || value === 24
}

/**
 * Check whether adding directed edge `fromNodeId -> toNodeId` creates a cycle in the graph.
 * Returns true if `fromNodeId === toNodeId` or `fromNodeId` is reachable from `toNodeId`.
 */
export function wouldEdgeCreateCycle(
  edges: readonly Pick<ClusterEdge, 'fromNodeId' | 'toNodeId'>[],
  fromNodeId: string,
  toNodeId: string,
): boolean {
  if (fromNodeId === toNodeId) return true
  const adj = new Map<string, string[]>()
  for (const e of edges) {
    let list = adj.get(e.fromNodeId)
    if (!list) {
      list = []
      adj.set(e.fromNodeId, list)
    }
    list.push(e.toNodeId)
  }
  const visited = new Set<string>([toNodeId])
  const queue: string[] = [toNodeId]
  while (queue.length > 0) {
    const cur = queue.shift()!
    const nexts = adj.get(cur)
    if (!nexts) continue
    for (const nxt of nexts) {
      if (nxt === fromNodeId) return true
      if (!visited.has(nxt)) {
        visited.add(nxt)
        queue.push(nxt)
      }
    }
  }
  return false
}

/**
 * Find IDs of existing edges that lie on any simple directed path from `toNodeId` back to `fromNodeId`,
 * i.e. existing edges that form a cycle together with `fromNodeId -> toNodeId`.
 */
export function findCycleEdgeIds(
  edges: readonly Pick<ClusterEdge, 'id' | 'fromNodeId' | 'toNodeId'>[],
  fromNodeId: string,
  toNodeId: string,
): string[] {
  if (fromNodeId === toNodeId) return []
  const forward = new Map<string, string[]>()
  const reverse = new Map<string, string[]>()
  for (const e of edges) {
    let f = forward.get(e.fromNodeId)
    if (!f) {
      f = []
      forward.set(e.fromNodeId, f)
    }
    f.push(e.toNodeId)
    let r = reverse.get(e.toNodeId)
    if (!r) {
      r = []
      reverse.set(e.toNodeId, r)
    }
    r.push(e.fromNodeId)
  }
  const collectReachable = (start: string, adj: Map<string, string[]>): Set<string> => {
    const visited = new Set<string>([start])
    const queue = [start]
    while (queue.length > 0) {
      const cur = queue.shift()!
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt)
          queue.push(nxt)
        }
      }
    }
    return visited
  }
  const fromTo = collectReachable(toNodeId, forward)
  if (!fromTo.has(fromNodeId)) return []
  const canReachFrom = collectReachable(fromNodeId, reverse)
  return edges
    .filter((e) => fromTo.has(e.fromNodeId) && canReachFrom.has(e.toNodeId))
    .map((e) => e.id)
}

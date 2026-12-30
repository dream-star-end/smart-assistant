/**
 * Shared protocol contracts for OCV5-1228 Chief-of-Staff Personal Assistant Mode.
 *
 * L0 leaf module: strictly zero `node:*` imports (enforced by check-architecture).
 */

export const ASSISTANT_ORCHESTRATOR_MODE = 'assistant_orchestrator' as const

export const ASSISTANT_ORCHESTRATOR_MCP_TOOL_NAMES = [
  'assistant_dispatch_async',
  'assistant_worker_status',
  'assistant_worker_cancel',
  'assistant_worker_steer',
  'assistant_confirmation_resolve',
  'assistant_session_list',
  'assistant_session_peek',
  'assistant_session_create',
  'assistant_session_send_async',
  'assistant_session_archive',
  'assistant_cluster_get',
  'assistant_cluster_mutate',
  'assistant_cluster_operate',
] as const

export type AssistantOrchestratorMcpToolName =
  (typeof ASSISTANT_ORCHESTRATOR_MCP_TOOL_NAMES)[number]

/**
 * Memory/platform MCP tools allowed inside an `assistant_orchestrator` turn.
 *
 * Hard boundary (OCV5-1228 / OCV5-1361):
 * - Excludes ALL synchronous execution & blocking delegation tools:
 *   `oc_bash`, `oc_grep`, `oc_glob`, `delegate_task`, `delegate_tasks`,
 *   `skill_save`, `skill_delete`.
 * - Allows instant (<2s) orchestration, verbal approval resolution (`assistant_confirmation_resolve`,
 *   `task_approve` with audit trail at root orchestrator depth only), personal reminders,
 *   lightweight task intake, and read-only skill/project discovery.
 */
export const ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS = [
  ...ASSISTANT_ORCHESTRATOR_MCP_TOOL_NAMES,
  'create_reminder',
  'list_reminders',
  'update_reminder',
  'delete_reminder',
  'task_create',
  'task_list',
  'task_get',
  'task_update',
  'task_approve',
  'present_task_approval',
  'skill_search',
  'skill_view',
  'skill_list',
  'project_search',
  'memory_core_search',
  'memory_session_search',
  'memory_archival_search',
  'media_search',
] as const

export type AssistantOrchestratorAllowedMcpTool =
  (typeof ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS)[number]

/**
 * Native engine tools allowed inside an `assistant_orchestrator` turn.
 * Strictly empty (fail-closed): orchestrator must never directly run shell,
 * read/write/edit files, browse, or spawn native subagents/swarms.
 */
export const ASSISTANT_ORCHESTRATOR_ALLOWED_NATIVE_TOOLS = [] as const

export function isAssistantOrchestratorMcpTool(name: string): boolean {
  return (ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS as readonly string[]).includes(name)
}

export type AssistantRouteAction = 'direct_reply' | 'clarify_first' | 'delegate_async'

export type AssistantComplexityTier = 'light' | 'standard' | 'heavy'

/**
 * Background topology choices (intentionally excludes `direct` so parallel
 * decision scoring never conflicts with `routeAction === 'delegate_async'`).
 */
export type AssistantExecMode = 'single_worker' | 'swarm_parallel' | 'roundtable_debate'

export type AssistantSpecialistKey =
  | 'none'
  | 'coding'
  | 'frontend_site'
  | 'research'
  | 'business_bi'
  | 'office_writer'
  | 'ops_admin'

export type AssistantNotifyPolicy = 'immediate' | 'quiet_pill' | 'digest'

export type AssistantRouteDecisionSource =
  | 'decision_api'
  | 'platform_llm'
  | 'heuristic_rules'
  | 'explicit_override'
  | 'fallback_timeout'
  | 'fallback_error'
  | 'fallback_disabled'

export interface AssistantRouteDecision {
  readonly source: AssistantRouteDecisionSource
  readonly latencyMs: number
  readonly routeAction: AssistantRouteAction
  readonly routeActionConfidence: number
  readonly specialistKey: AssistantSpecialistKey
  readonly specialistConfidence: number
  readonly targetAgentId: string
  readonly complexityTier: AssistantComplexityTier
  readonly complexityConfidence: number
  readonly execMode: AssistantExecMode
  readonly execModeConfidence: number
  readonly recommendedModel: string | null
  readonly recommendedEffort: 'low' | 'medium' | 'high' | 'xhigh'
  readonly notifyPolicy: AssistantNotifyPolicy
  readonly riskAlert: boolean
  readonly riskProbability: number
  readonly injectionRisk: boolean
  readonly injectionProbability: number
  readonly escalatedByConfidence: boolean
  readonly inputTokens?: number
}

export type AssistantInflightItemKind = 'worker' | 'managed_session'

export type AssistantInflightItemState =
  | 'queued'
  | 'running'
  | 'needs_user'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type AssistantArtifactKind = 'markdown' | 'code' | 'html' | 'image' | 'data' | 'file'

export interface AssistantArtifactRef {
  readonly path: string
  readonly name: string
  readonly kind: AssistantArtifactKind
}

export type AssistantConfirmationKind = 'risk' | 'budget'

export type AssistantInflightPushReason =
  | 'milestone'
  | 'worker_started'
  | 'worker_terminal'
  | 'worker_cancelled'
  | 'worker_steered'
  | 'confirmation'
  | 'callback'
  | 'mark_read'
  | 'cluster'

export interface AssistantInflightItem {
  readonly id: string
  readonly kind: AssistantInflightItemKind
  readonly jobId?: string
  readonly sessionId?: string
  readonly parentSessionId?: string
  readonly agentId: string
  readonly title: string
  readonly state: AssistantInflightItemState
  readonly liveHint: string
  readonly phase?: string
  readonly confirmationId?: string
  readonly confirmationKind?: AssistantConfirmationKind
  readonly needsUserReason?: string
  readonly routeSummary?: string
  readonly notifyPolicy?: AssistantNotifyPolicy
  readonly unread?: boolean
  readonly completedAt?: number
  readonly resultSummary?: string
  readonly hasFullResult?: boolean
  readonly reviewReport?: boolean
  readonly artifacts?: readonly AssistantArtifactRef[]
  readonly canRetry?: boolean
  readonly modelUsed?: string
  readonly riskAlert?: boolean
  readonly startedAt: number
  readonly updatedAt: number
}

export interface AssistantInflightResponse {
  readonly nextBeforeId?: number
  readonly ok: true
  readonly health: 'ok' | 'degraded'
  readonly runningCount: number
  readonly needsUserCount: number
  readonly unreadCompletedCount: number
  readonly items: readonly AssistantInflightItem[]
  readonly updatedAt: number
}

export interface AssistantDispatchRequest {
  readonly operationId?: string
  readonly goal: string
  readonly context?: string
  readonly targetAgentId?: string
  readonly model?: string
  readonly effort?: 'low' | 'medium' | 'high' | 'xhigh'
  readonly execMode?: AssistantExecMode
  readonly notifyPolicy?: AssistantNotifyPolicy
  readonly parentSessionId?: string
  readonly parentSessionKey?: string
  /** Server-only linkage; never accepted by dispatchInput from the wire. */
  readonly replacesJobId?: string
  readonly confirmed?: boolean
}

export interface AssistantDispatchResponse {
  readonly ok: true
  readonly operationId: string
  readonly reused: boolean
  readonly jobId: string
  readonly agentId: string
  readonly sessionKey?: string
  /** direct_reply is a routing result, never a worker state; no jobId is issued. */
  readonly status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'needs_user' | 'direct_reply'
  readonly execMode?: AssistantExecMode
  readonly confirmationId?: string
  readonly confirmationKind?: AssistantConfirmationKind
  readonly requiresConfirmation?: boolean
  readonly confirmationReason?: string
  readonly routeDecision?: AssistantRouteDecision
  readonly message: string
}

export interface AssistantConfirmationResolveRequest {
  readonly action: 'confirm' | 'confirm_light' | 'cancel'
  /** Optional explicit user verbal approval quote/summary when resolved from chat. */
  readonly userApprovalQuote?: string
}

export interface AssistantConfirmationResolveResponse {
  readonly ok: true
  readonly confirmationId: string
  readonly action: 'confirm' | 'confirm_light' | 'cancel'
  readonly resolvedVia?: 'ui' | 'verbal_approval'
  readonly dispatch?: AssistantDispatchResponse
  readonly platformDecision?: {
    readonly source: string
    readonly status: 'approved' | 'denied'
  }
}

export interface AssistantQuotaAnomaly {
  readonly severity: 'warning'
  readonly reason: 'hourly_spike' | 'daily_spike'
  readonly windowLabel: string
  readonly credits: number
  readonly baselineCredits: number | null
  readonly ratio: number | null
  readonly topModel?: string
  readonly topSessionId?: string
  readonly detectedAt: number
  readonly fingerprint: string
}

export interface AssistantVisiblePendingDecision {
  readonly id: string
  readonly source: 'turn_permission' | 'connector_write' | 'browser_handoff' | 'taskboard'
  readonly title: string
  readonly summary: string
  readonly riskLevel: 'low' | 'medium' | 'high' | 'critical'
  readonly createdAt: string
  readonly requiresInteractiveAnswer?: boolean
}

export interface AssistantVisibleSurfaceSnapshot {
  /** Empty decisions are authoritative only when all sources responded. */
  readonly pendingStatus?: 'ok' | 'partial' | 'unavailable'
  readonly pendingTruncated?: boolean
  readonly pendingDecisions: readonly AssistantVisiblePendingDecision[]
  readonly quotaAnomaly: AssistantQuotaAnomaly | null
}

export interface AssistantWorkerSteerRequest {
  readonly message: string
  readonly parentSessionId?: string
}

export interface AssistantWorkerSteerResponse {
  readonly ok: true
  readonly mode: 'native_steer' | 'cancel_and_redispatch'
  readonly jobId: string
  readonly replacedJobId?: string
  readonly agentId: string
  readonly status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'needs_user'
  readonly message: string
}

export interface AssistantWorkerRetryRequest {
  readonly escalateModel?: boolean
}

export type AssistantWorkerRetryResponse = AssistantDispatchResponse

export interface AssistantArtifactPreviewResponse {
  readonly ok: true
  readonly path: string
  readonly name: string
  readonly kind: AssistantArtifactKind
  readonly contentType: string
  readonly content: string
  readonly truncated: boolean
  readonly byteLength: number
}

export interface AssistantArtifactShelfItem {
  readonly path: string
  readonly name: string
  readonly kind: AssistantArtifactKind
  readonly jobId: string
  readonly taskTitle: string
  readonly createdAt: number
}

export interface AssistantArtifactListResponse {
  readonly ok: true
  readonly items: readonly AssistantArtifactShelfItem[]
  /** Count in the bounded scan window, not necessarily the complete history. */
  readonly total: number
  /** Opaque continuation for this filter. A sparse page can have zero items and a cursor. */
  readonly nextCursor?: string
}

export interface AssistantAutonomyGrant {
  readonly mode: 'careful' | 'balanced' | 'high'
  /** Empty scopes never extend to the entire board. */
  readonly projectId: string | null
  readonly days: 7 | 30
  readonly daily: 0 | 1 | 3 | 5
  readonly research: boolean
  readonly changes: boolean
  readonly verify: boolean
}

export type AssistantAutonomyChange =
  | { readonly version: number; readonly action: 'save'; readonly grant: AssistantAutonomyGrant }
  | { readonly version: number; readonly action: 'pause' | 'resume' }

export interface AssistantAutonomyState extends AssistantAutonomyGrant {
  /** Read-only explanation of the saved grant. Never authorizes a mutation. */
  readonly verificationStatus?: 'unavailable' | 'watch_paused' | 'no_origin' | 'no_candidate' | 'pending_proof'
  readonly version: number
  readonly startsAt: number
  readonly expiresAt: number
  readonly paused: boolean
  readonly used: number
  readonly projects: ReadonlyArray<{ id: string; name: string }>
  readonly history: ReadonlyArray<{ id: number; at: number; event: string }>
}

export interface AssistantPreferences {
  readonly autonomy?: AssistantAutonomyState
  readonly defaultNotifyPolicy: AssistantNotifyPolicy
  readonly quietHoursEnabled: boolean
  readonly quietHoursStart: string
  readonly quietHoursEnd: string
  readonly timezoneOffsetMinutes: number
  readonly budgetNoticeEnabled: boolean
  /** Present only for a personal gateway with revocable coordination. */
  readonly sessionCoordinationEnabled?: boolean
  readonly chatAppsSyncEnabled: boolean
  readonly adaptiveRoutingEnabled: boolean
  readonly desktopNotificationsEnabled: boolean
  readonly updatedAt: number
}

export interface AssistantPreferencesPatch {
  readonly autonomyChange?: AssistantAutonomyChange
  readonly defaultNotifyPolicy?: AssistantNotifyPolicy
  readonly quietHoursEnabled?: boolean
  readonly quietHoursStart?: string
  readonly quietHoursEnd?: string
  readonly timezoneOffsetMinutes?: number
  readonly budgetNoticeEnabled?: boolean
  readonly sessionCoordinationEnabled?: boolean
  readonly chatAppsSyncEnabled?: boolean
  readonly adaptiveRoutingEnabled?: boolean
  readonly desktopNotificationsEnabled?: boolean
}

export interface AssistantLearningSummary {
  readonly enabled: boolean
  readonly lightPreferenceCount: number
  readonly escalateRetryCount: number
  readonly cancelledCount: number
  readonly completed7dCount: number
  readonly hintSummary: string | null
  readonly resetAt: number | null
}

export interface AssistantLearningResetResponse {
  readonly ok: true
  readonly learning: AssistantLearningSummary
}

export interface AssistantPreferencesResponse {
  readonly ok: true
  readonly preferences: AssistantPreferences
}

export interface AssistantScheduleItem {
  readonly id: string
  readonly label: string
  readonly schedule: string
  readonly enabled: boolean
  readonly oneshot: boolean
  readonly isOriginSession: boolean
  readonly lastRunAt?: number
  readonly lastStatus?: 'ok' | 'error' | 'silent'
  readonly nextRunAt?: number
}

export interface AssistantScheduleListResponse {
  readonly ok: true
  readonly items: readonly AssistantScheduleItem[]
}

export interface AssistantSchedulePatchRequest {
  readonly enabled?: boolean
  readonly label?: string
  readonly schedule?: string
}

export interface AssistantScheduleMutateResponse {
  readonly ok: true
  readonly item?: AssistantScheduleItem
  readonly deletedId?: string
}

export interface AssistantRoutingMetrics {
  readonly totalRoutes: number
  readonly tier1Count: number
  readonly tier2Count: number
  readonly fallbackCount: number
  readonly escalatedCount: number
  readonly riskAlertCount: number
  readonly budgetAlertCount: number
  readonly avgLatencyMs: number | null
  readonly p95LatencyMs: number | null
  readonly bySource: Readonly<Record<string, number>>
}

export interface AssistantMetricsResponse {
  readonly ok: true
  readonly windowHours: number
  readonly counts: {
    readonly dispatches: number
    readonly confirmationsRequested: number
    readonly confirmationsApproved: number
    readonly confirmationsCancelled: number
    readonly completed: number
    readonly failed: number
    readonly cancelled: number
    readonly retries: number
  }
  readonly avgDurationMs: number | null
  readonly learning?: AssistantLearningSummary
  readonly routing?: AssistantRoutingMetrics
  readonly updatedAt: number
}

export interface AssistantPrimarySessionResponse {
  readonly ok: true
  readonly sessionId: string
  readonly agentId: string
  readonly title: string
  readonly mode: typeof ASSISTANT_ORCHESTRATOR_MODE
  readonly created: boolean
}

export interface AssistantMarkReadRequest {
  readonly jobId?: string
  readonly all?: boolean
}

export interface AssistantMarkReadResponse {
  readonly ok: true
  readonly markedCount: number
}

export interface AssistantManagedSessionSummary {
  readonly sessionId: string
  readonly title: string
  readonly agentId: string
  readonly archived: boolean
  readonly pinned: boolean
  readonly messageCount: number
  readonly lastMessagePreview?: string
  readonly lastRole?: 'user' | 'assistant' | 'system'
  readonly updatedAt: number
}

export const ASSISTANT_PRIMARY_SESSION_PREFIX = 'web-assistant-' as const

export function isAssistantPrimarySessionId(sessionId: string | null | undefined): boolean {
  return typeof sessionId === 'string' && sessionId.startsWith(ASSISTANT_PRIMARY_SESSION_PREFIX)
}

/**
 * Normalize numeric container user IDs (`c:2506` → `2506`) so Gateway and
 * Commercial Master derive identical cross-process keys (e.g. confirmation short codes).
 */
export function normalizeAssistantCanonicalUid(userId: string | null | undefined): string {
  if (typeof userId !== 'string') return ''
  const trimmed = userId.trim()
  if (/^c:\d+$/.test(trimmed)) return trimmed.slice(2)
  return trimmed
}

export {
  ASSISTANT_DEFAULT_MODEL_MAP,
  ASSISTANT_PRIMARY_DEFAULT_EFFORT,
  ASSISTANT_PRIMARY_DEFAULT_MODEL,
  ASSISTANT_PRIMARY_MODEL_PREFERENCE,
} from './engineModels.js'

export const ASSISTANT_SPECIALIST_AGENT_MAP: Readonly<Record<AssistantSpecialistKey, string>> =
  Object.freeze({
    none: 'main',
    coding: 'coding-assistant',
    frontend_site: 'frontend-site-builder',
    research: 'research-assistant',
    business_bi: 'business-research-analyst',
    office_writer: 'office-assistant',
    ops_admin: 'platform-admin-ops',
  })

export const ASSISTANT_ORCHESTRATOR_DELEGATE_HOP_LIMIT = 1 as const

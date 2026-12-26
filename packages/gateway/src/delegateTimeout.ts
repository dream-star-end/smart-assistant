import { delegateTimeoutSettings } from './settings/sessionPolicy.js'
import { type EngineWait, IDLE_TIMEOUT_TOOL_MS, isEngineWaitProtected } from './engine/engineIdleTimeouts.js'

export type DelegateTimeoutConfig = {
  idleTimeoutMs: number
  checkIntervalMs: number
  /** Optional override for relaxed idle threshold while tools or background jobs are active. */
  activeToolIdleTimeoutMs?: number
}

export type DelegateActivityState = EngineWait & {
  /** Number of currently running/pending tool calls in the child runner. */
  pendingToolCalls?: number
  /** Whether the child session has live background commands (`oc_bash`). */
  hasActiveBackgroundJobs?: boolean
  /** Latest heartbeat timestamp from active tool execution or background job updates. */
  lastToolOrJobHeartbeatAt?: number
}

export type DelegateTimeoutReason = {
  kind: 'idle'
  idleMs: number
  message: string
}

const DEFAULT_IDLE_TIMEOUT_MS = 300_000
/** Aligned with main engine `IDLE_TIMEOUT_TOOL_MS` (15m) so long builds/tests are not cut off at 5m. */
export const ACTIVE_TOOL_IDLE_TIMEOUT_MS = IDLE_TIMEOUT_TOOL_MS
const MAX_IDLE_TIMEOUT_MS = 45 * 60_000
const DEFAULT_CHECK_INTERVAL_MS = 5_000

function normalizeMs(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(max, Math.max(min, n))
}

export function resolveDelegateTimeoutConfig(
  env: NodeJS.ProcessEnv = delegateTimeoutSettings(),
  idleTimeoutOverrideMs?: number,
): DelegateTimeoutConfig {
  const idleTimeoutMs = normalizeMs(
    idleTimeoutOverrideMs == null ? env.OPENCLAUDE_DELEGATE_IDLE_TIMEOUT_MS : String(idleTimeoutOverrideMs),
    DEFAULT_IDLE_TIMEOUT_MS,
    60_000,
    MAX_IDLE_TIMEOUT_MS,
  )
  const checkIntervalMs = normalizeMs(
    env.OPENCLAUDE_DELEGATE_CHECK_INTERVAL_MS,
    DEFAULT_CHECK_INTERVAL_MS,
    1_000,
    30_000,
  )
  return { idleTimeoutMs, checkIntervalMs }
}

export function getDelegateTimeoutReason(
  now: number,
  lastActivityAt: number,
  config: DelegateTimeoutConfig,
  activity?: DelegateActivityState,
): DelegateTimeoutReason | null {
  if (activity && isEngineWaitProtected(activity, now)) return null
  const heartbeatAt =
    typeof activity?.lastToolOrJobHeartbeatAt === 'number' &&
    Number.isFinite(activity.lastToolOrJobHeartbeatAt)
      ? Math.max(lastActivityAt, activity.lastToolOrJobHeartbeatAt)
      : lastActivityAt
  const hasActiveExecution =
    (activity?.pendingToolCalls ?? 0) > 0 || activity?.hasActiveBackgroundJobs === true
  const effectiveIdleTimeoutMs = hasActiveExecution
    ? Math.min(
        MAX_IDLE_TIMEOUT_MS,
        Math.max(config.idleTimeoutMs, config.activeToolIdleTimeoutMs ?? ACTIVE_TOOL_IDLE_TIMEOUT_MS),
      )
    : config.idleTimeoutMs
  const idleMs = Math.max(0, now - heartbeatAt)
  if (idleMs > effectiveIdleTimeoutMs) {
    return {
      kind: 'idle',
      idleMs,
      message: `子 agent ${Math.round(idleMs / 1000)} 秒无输出,已中断。`,
    }
  }
  return null
}

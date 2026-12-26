/** Shared stop marker lifetime/identity and recent terminal lookup for WS and session control. */
import { createLimitRegistry } from '@openclaude/kernel'
import type { AgentSession } from '../sessionTypes.js'

const limits = createLimitRegistry()
function stopMarkerTtl(id: string, value: number, rationale: string): number {
  limits.register({
    id,
    domain: 'gateway.session_utils',
    tier: 'L2_budget',
    unit: 'ms',
    rationale,
    onHit: 'fail_loud',
    owner: 'gateway',
    value,
  })
  return limits.resolve(id)
}

export const PRE_START_STOP_TTL_MS = stopMarkerTtl(
  'gateway.session_utils.pre_start_stop_ttl_ms',
  10 * 60_000,
  'Pre-start stop tombstone TTL covering slow engine startup',
)
export const PRE_ADMISSION_STOP_TTL_MS = stopMarkerTtl(
  'gateway.session_utils.pre_admission_stop_ttl_ms',
  30_000,
  'Pre-admission stop marker TTL before queue admission expires',
)

export function stopControlSendAttempt(controlId: unknown, clientMessageId: string): number | undefined {
  if (typeof controlId !== 'string') return undefined
  const base = `control:stop:${clientMessageId}`
  if (controlId === base) return 0
  const match = controlId.startsWith(`${base}:attempt:`)
    ? /^(\d{1,9})$/.exec(controlId.slice(base.length + ':attempt:'.length))
    : null
  return match ? Number(match[1]) : undefined
}

export function preStartStopKey(peerId: string, clientMessageId: string): string {
  return `${peerId.replace(/[^a-zA-Z0-9_-]/g, '_')}\u0000${clientMessageId}`
}

export interface RecentTerminalEntry {
  clientMessageId: string
  outcome: 'completed' | 'interrupted' | 'crashed'
  errorCode?: string
}

export function lookupRecentTerminalEntry(
  session: AgentSession,
  clientMessageId: string,
  options: { masterAuthoritative?: boolean } = {},
): RecentTerminalEntry | undefined {
  if (options.masterAuthoritative) return undefined
  return session._recentTerminalRing?.find((e) => e.clientMessageId === clientMessageId)
}

export function isMatchingRejectedDispatch(
  current: {
    state?: string
    userId?: string
    sessionId?: string
    clientMessageId?: string
    dispatchId?: string
    attemptNo?: number
  } | null | undefined,
  expected: NonNullable<AgentSession['_currentDispatch']>,
): boolean {
  return (
    current?.state === 'rejected' &&
    current.userId === expected.userId &&
    current.sessionId === expected.sessionId &&
    current.clientMessageId === expected.clientMessageId &&
    current.dispatchId === expected.dispatchId &&
    current.attemptNo === expected.attemptNo
  )
}

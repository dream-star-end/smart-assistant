import { createLimitRegistry } from '@openclaude/kernel'

const limits = createLimitRegistry()
const id = 'gateway.detached_answer.ttl_ms'
limits.register({
  id, domain: 'gateway.detached_answer', tier: 'L1_protocol', unit: 'ms',
  rationale: 'Use the same one-day fallback expiry when the gateway restores a detached question.',
  onHit: 'fail_loud', owner: 'gateway', tunable: false, value: 24 * 60 * 60_000,
})
export const DETACHED_ASK_USER_TTL_MS = limits.resolve(id)

export function buildDetachedAskUserAnswerMessageId(requestId: string): string {
  return `ask-ans-${requestId.replace(/[^A-Za-z0-9_-]/g, '').slice(-24)}`
}

import { createLimitRegistry } from '@openclaude/kernel'

// Shared by the issuing engine and the reconnect snapshot. Blocking human
// input has a separate turn lifetime; it must not inherit this idle timeout.
const limits = createLimitRegistry()
limits.register({
  id: 'gateway.permission.pending_ttl_ms',
  domain: 'gateway.permission',
  tier: 'L1_protocol',
  unit: 'ms',
  owner: 'gateway',
  value: 30 * 60_000,
  onHit: 'fail_loud',
  rationale: 'Reject stale one-shot permission grants after the ordinary prompt window closes',
})

export const GATEWAY_PENDING_PERMISSION_TTL_MS = limits.resolve('gateway.permission.pending_ttl_ms')

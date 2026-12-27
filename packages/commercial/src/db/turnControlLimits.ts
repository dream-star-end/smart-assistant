import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'

const limits = createLimitRegistry()

export function registerTurnControlLimit(
  id: string,
  value: number,
  unit: string,
  rationale: string,
  tier: LimitTier = 'L1_protocol',
  onHit: LimitOnHit = 'fail_loud',
): number {
  limits.register({ id, domain: 'commercial.turn_control', tier, unit, rationale, onHit, owner: 'commercial-dispatch', value })
  return limits.resolve(id)
}

export interface SwitchCostPolicy {
  minimumCredits: bigint
  minimumDeltaCredits: bigint
  absoluteCredits: bigint
  ratioMilli: bigint
  outputDefault: number
  outputHigh: number
  ttlMs: number
}
function integer(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]
  if (raw === undefined) return fallback
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) <= 0) {
    throw new TypeError(`Invalid ${name}`)
  }
  return Number(raw)
}
export function readSwitchCostPolicy(env: NodeJS.ProcessEnv = process.env): SwitchCostPolicy {
  const policy = {
    minimumCredits: BigInt(integer(env, 'OC_MODEL_SWITCH_MIN_CREDITS', 100)),
    minimumDeltaCredits: BigInt(integer(env, 'OC_MODEL_SWITCH_DELTA_CREDITS', 50)),
    absoluteCredits: BigInt(integer(env, 'OC_MODEL_SWITCH_ABSOLUTE_CREDITS', 500)),
    ratioMilli: BigInt(integer(env, 'OC_MODEL_SWITCH_RATIO_MILLI', 1500)),
    outputDefault: integer(env, 'OC_MODEL_SWITCH_OUTPUT_TOKENS', 2048),
    outputHigh: integer(env, 'OC_MODEL_SWITCH_OUTPUT_HIGH_TOKENS', 4096),
    ttlMs: integer(env, 'OC_MODEL_SWITCH_QUOTE_TTL_MS', 300000),
  }
  if (policy.outputHigh < policy.outputDefault || policy.ratioMilli <= 1000n) {
    throw new TypeError('Invalid model switch cost policy range')
  }
  return policy
}

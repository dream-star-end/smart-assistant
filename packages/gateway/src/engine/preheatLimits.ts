/**
 * OCP-01 LimitRegistry declarations for speculative runner preheating (`speculativePreheat.ts`).
 */
import {
  type LimitDeclaration,
  type LimitHitHandler,
  type LimitRegistry,
  createLimitRegistry,
} from '@openclaude/kernel'

export const SPECULATIVE_PREHEAT_LIMIT_IDS = {
  defaultMaxUnused: 'speculative_preheat.unused.default_max',
  unusedTtlMs: 'speculative_preheat.unused.default_ttl_ms',
  minUnusedCap: 'speculative_preheat.unused.min_cap',
  maxUnusedCap: 'speculative_preheat.unused.max_cap',
  minUnusedTtlMs: 'speculative_preheat.unused.min_ttl_ms',
  maxUnusedTtlMs: 'speculative_preheat.unused.max_ttl_ms',
  defaultDebounceMs: 'speculative_preheat.debounce.default_ms',
  minDebounceMs: 'speculative_preheat.debounce.min_ms',
  maxDebounceMs: 'speculative_preheat.debounce.max_ms',
  maxDebounceEntries: 'speculative_preheat.debounce.max_entries',
} as const

export const SPECULATIVE_PREHEAT_LIMITS: readonly LimitDeclaration[] = Object.freeze([
  Object.freeze({
    id: SPECULATIVE_PREHEAT_LIMIT_IDS.defaultMaxUnused,
    domain: 'gateway.speculative_preheat',
    tier: 'L2_budget',
    unit: 'slots',
    rationale: 'Keep at most 2 idle speculative runners resident by default to avoid container OOM',
    onHit: 'backpressure',
    owner: 'gateway-runtime',
    tunable: true,
    value: 2,
  }),
  Object.freeze({
    id: SPECULATIVE_PREHEAT_LIMIT_IDS.unusedTtlMs,
    domain: 'gateway.speculative_preheat',
    tier: 'L2_budget',
    unit: 'ms',
    rationale: 'Reclaim unclaimed speculative runners after 180s to return idle memory to the container',
    onHit: 'backpressure',
    owner: 'gateway-runtime',
    tunable: true,
    value: 180_000,
  }),
  Object.freeze({
    id: SPECULATIVE_PREHEAT_LIMIT_IDS.minUnusedCap,
    domain: 'gateway.speculative_preheat',
    tier: 'L1_protocol',
    unit: 'slots',
    rationale: 'Lower clamp for OC_PREHEAT_MAX_CONCURRENT so enabled preheat retains at least 1 slot',
    onHit: 'fail_loud',
    owner: 'gateway-runtime',
    tunable: false,
    value: 1,
  }),
  Object.freeze({
    id: SPECULATIVE_PREHEAT_LIMIT_IDS.maxUnusedCap,
    domain: 'gateway.speculative_preheat',
    tier: 'L0_physical',
    unit: 'slots',
    rationale: 'Hard upper clamp on concurrent unused speculative runners to bound per-container RSS',
    onHit: 'backpressure',
    owner: 'gateway-runtime',
    tunable: true,
    value: 8,
  }),
  Object.freeze({
    id: SPECULATIVE_PREHEAT_LIMIT_IDS.minUnusedTtlMs,
    domain: 'gateway.speculative_preheat',
    tier: 'L1_protocol',
    unit: 'ms',
    rationale: 'Lower clamp on speculative runner TTL to prevent rapid spawn/teardown thrashing',
    onHit: 'fail_loud',
    owner: 'gateway-runtime',
    tunable: false,
    value: 10_000,
  }),
  Object.freeze({
    id: SPECULATIVE_PREHEAT_LIMIT_IDS.maxUnusedTtlMs,
    domain: 'gateway.speculative_preheat',
    tier: 'L0_physical',
    unit: 'ms',
    rationale: 'Upper clamp on speculative runner TTL so misconfigured env cannot retain idle CLIs indefinitely',
    onHit: 'backpressure',
    owner: 'gateway-runtime',
    tunable: true,
    value: 600_000,
  }),
  Object.freeze({
    id: SPECULATIVE_PREHEAT_LIMIT_IDS.defaultDebounceMs,
    domain: 'gateway.speculative_preheat',
    tier: 'L2_budget',
    unit: 'ms',
    rationale: 'Default debounce window per session+model to deduplicate rapid reconnect preheat triggers',
    onHit: 'backpressure',
    owner: 'gateway-runtime',
    tunable: true,
    value: 45_000,
  }),
  Object.freeze({
    id: SPECULATIVE_PREHEAT_LIMIT_IDS.minDebounceMs,
    domain: 'gateway.speculative_preheat',
    tier: 'L1_protocol',
    unit: 'ms',
    rationale: 'Minimum debounce window to prevent tight reconnect preheat loops',
    onHit: 'fail_loud',
    owner: 'gateway-runtime',
    tunable: false,
    value: 1_000,
  }),
  Object.freeze({
    id: SPECULATIVE_PREHEAT_LIMIT_IDS.maxDebounceMs,
    domain: 'gateway.speculative_preheat',
    tier: 'L1_protocol',
    unit: 'ms',
    rationale: 'Upper clamp on preheat debounce window so stale timestamps do not silence warmups for hours',
    onHit: 'backpressure',
    owner: 'gateway-runtime',
    tunable: true,
    value: 300_000,
  }),
  Object.freeze({
    id: SPECULATIVE_PREHEAT_LIMIT_IDS.maxDebounceEntries,
    domain: 'gateway.speculative_preheat',
    tier: 'L0_physical',
    unit: 'entries',
    rationale: 'Sweep expired debounce map entries once map exceeds 256 keys to bound heap usage',
    onHit: 'backpressure',
    owner: 'gateway-runtime',
    tunable: true,
    value: 256,
  }),
])

export function createSpeculativePreheatLimitRegistry(onLimitHit?: LimitHitHandler): LimitRegistry {
  return createLimitRegistry({
    initial: SPECULATIVE_PREHEAT_LIMITS,
    ...(onLimitHit ? { onLimitHit } : {}),
  })
}

export const speculativePreheatLimits: LimitRegistry = createSpeculativePreheatLimitRegistry()

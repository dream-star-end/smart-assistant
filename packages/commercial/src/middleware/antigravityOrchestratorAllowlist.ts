/**
 * Composite Antigravity Orchestrator sub-call allowlist, metered upstream
 * canonicalization, and billable-target mapping for `internalAntigravityRelay.ts`
 * (OCV5-933).
 *
 * Kept separate from `packages/protocol/src/engineModels.ts` (avoiding A0 /
 * OCV5-928 collision) while ensuring:
 *   1. `antigravity-orchestrator-neon` and `antigravity-orchestrator-carbon`
 *      never 403 on legitimate planner, worker, executor, subagent, or auxiliary
 *      upstream models emitted by Antigravity CLI 1.5.18;
 *   2. Relay precheck, model cooldown, in-memory `recorded` totals, and durable
 *      PG `billing/antigravitySettle.ts` settlement share 100% identical bucket
 *      and catalog `modelId` attribution (strictly fail-closed on missing pricing).
 */
import { antigravitySwarmAllowedUpstreamModels } from '@openclaude/protocol'
import {
  ANTIGRAVITY_MONITORING_REQUEST_TYPE,
  type AntigravityBillableTarget,
  type AntigravityUsageTotals,
  isAntigravityAuxUpstreamModel,
  resolveAntigravityBillableTarget as resolveBaseAntigravityBillableTarget,
} from '../billing/antigravitySettle.js'

export { createPassiveRelayTiming } from './passiveRelayTiming.js'

import {
  ANTIGRAVITY_ORCHESTRATOR_AUX_UPSTREAM_MODELS,
  ANTIGRAVITY_ORCHESTRATOR_CANONICAL_AUX_MODEL,
  ANTIGRAVITY_ORCHESTRATOR_CLAUDE_CANONICAL,
  ANTIGRAVITY_ORCHESTRATOR_CLAUDE_LEGACY_ALIAS,
  ANTIGRAVITY_ORCHESTRATOR_EXTRA_AUX_ALIASES,
  ANTIGRAVITY_ORCHESTRATOR_SUBCALL_UPSTREAM_MODELS,
  ANTIGRAVITY_ORCHESTRATOR_TIERED_ALIASES,
} from '../platformDefaults.js'

export {
  ANTIGRAVITY_ORCHESTRATOR_AUX_UPSTREAM_MODELS,
  ANTIGRAVITY_ORCHESTRATOR_SUBCALL_UPSTREAM_MODELS,
}

export const ANTIGRAVITY_COMPOSITE_ORCHESTRATOR_ROUTE_IDS = [
  'antigravity-orchestrator-neon',
  'antigravity-orchestrator-carbon',
] as const

const COMPOSITE_ORCHESTRATOR_ROUTE_SET = new Set<string>(
  ANTIGRAVITY_COMPOSITE_ORCHESTRATOR_ROUTE_IDS,
)

const ORCHESTRATOR_AUX_UPSTREAM_SET = new Set<string>(
  ANTIGRAVITY_ORCHESTRATOR_AUX_UPSTREAM_MODELS,
)

const CANONICAL_AUX_UPSTREAM_MODEL = ANTIGRAVITY_ORCHESTRATOR_CANONICAL_AUX_MODEL

const EXTRA_AUX_LIGHT_UPSTREAM_ALIASES = new Set<string>(
  ANTIGRAVITY_ORCHESTRATOR_EXTRA_AUX_ALIASES,
)

export function isCompositeAntigravityOrchestratorRoute(routeModelId: string): boolean {
  return COMPOSITE_ORCHESTRATOR_ROUTE_SET.has(routeModelId.trim())
}

export function isAntigravityOrchestratorAuxUpstream(
  upstreamModel: string | null | undefined,
): boolean {
  const clean = upstreamModel?.trim() ?? ''
  return Boolean(clean) && (isAntigravityAuxUpstreamModel(clean) || ORCHESTRATOR_AUX_UPSTREAM_SET.has(clean))
}

/**
 * Canonicalize CLI 1.5.18 upstream aliases into the exact upstream identifiers
 * understood by `billing/antigravitySettle.ts` so precheck, cooldown, in-memory
 * `recorded`, and persisted `antigravity_relay_usage.upstream_model` settle into
 * identical buckets without touching `billing/**`:
 *   - Light aux aliases (`gemini-3.5-flash-extra-low`, `gemini-3.1-flash-lite`,
 *     `gemini-2.5-flash-lite`, `gemini-flash-lite-latest`) -> `'gemini-3.5-flash-lite'` (`aux`);
 *   - CLI 1.5.18 `'claude-sonnet-4-6'` on composite orchestrator routes ONLY ->
 *     `'claude-sonnet-5-5-medium'` (`{ bucket: 'model', modelId: 'antigravity-claude-sonnet-5.5' }`);
 *   - All other upstream models (e.g. `gemini-4-hydrogen-*` -> `antigravity-gemini-4-hydrogen`,
 *     `gemini-flash-worker-agy` -> `primary`) are preserved verbatim.
 */
export function canonicalizeAntigravityMeteredUpstream(
  routeModelId: string,
  upstreamModel: string | null | undefined,
): string {
  const clean = upstreamModel?.trim() ?? ''
  if (!clean) return ''
  if (EXTRA_AUX_LIGHT_UPSTREAM_ALIASES.has(clean)) {
    return CANONICAL_AUX_UPSTREAM_MODEL
  }
  if (isCompositeAntigravityOrchestratorRoute(routeModelId)) {
    if (clean === ANTIGRAVITY_ORCHESTRATOR_CLAUDE_LEGACY_ALIAS) {
      return ANTIGRAVITY_ORCHESTRATOR_CLAUDE_CANONICAL
    }
    const tieredCanonical = ANTIGRAVITY_ORCHESTRATOR_TIERED_ALIASES[clean]
    if (tieredCanonical) {
      return tieredCanonical
    }
  }
  return clean
}

/**
 * Resolve all allowed `/v1internal:*GenerateContent` upstream model IDs for an
 * Antigravity relay route. Single-model routes keep strict isolation; composite
 * orchestrator routes additionally admit verified CLI 1.5.18 sub-call models.
 */
export function antigravityRelayAllowedUpstreamModels(
  routeModelId: string,
  allowedModelIds?: readonly string[],
): readonly string[] {
  const base = antigravitySwarmAllowedUpstreamModels(routeModelId, allowedModelIds)
  const merged = new Set<string>(base)
  if (base.length > 0) {
    for (const aux of ANTIGRAVITY_ORCHESTRATOR_AUX_UPSTREAM_MODELS) {
      merged.add(aux)
    }
  }
  if (!isCompositeAntigravityOrchestratorRoute(routeModelId)) {
    return [...merged]
  }
  for (const upstream of ANTIGRAVITY_ORCHESTRATOR_SUBCALL_UPSTREAM_MODELS) {
    merged.add(upstream)
  }
  return [...merged]
}

export function isAllowedAntigravityRelayUpstreamModel(
  routeModelId: string,
  upstreamModel: string,
  allowedModelIds?: readonly string[],
): boolean {
  const clean = upstreamModel.trim()
  if (!clean) return false
  return antigravityRelayAllowedUpstreamModels(routeModelId, allowedModelIds).includes(clean)
}

/**
 * Resolve billable bucket & catalog `modelId` using the exact same base resolver
 * as durable PG settlement (`billing/antigravitySettle.ts`) over canonicalized
 * metered upstream IDs. Never silently downgrades missing member pricing to
 * `primary` (fail-closed parity with `hasAllAntigravityExtraPricing`).
 */
export function resolveAntigravityBillableTarget(
  routeModelId: string,
  upstreamModel: string | null | undefined,
): AntigravityBillableTarget {
  return resolveBaseAntigravityBillableTarget(
    routeModelId,
    canonicalizeAntigravityMeteredUpstream(routeModelId, upstreamModel),
  )
}

export interface RecordedAntigravityCallSlice {
  routeModelId: string
  upstreamModel: string
  requestType: string | null
  statusCode: number
  promptTokens: number
  candidatesTokens: number
  thoughtsTokens: number
  cachedTokens: number
}

export function accumulateAntigravityRecordedUsage(
  prev: AntigravityUsageTotals,
  row: RecordedAntigravityCallSlice,
): AntigravityUsageTotals {
  const prompt = BigInt(row.promptTokens)
  const candidates = BigInt(row.candidatesTokens)
  const thoughts = BigInt(row.thoughtsTokens)
  const cached = BigInt(row.cachedTokens)
  const target = resolveAntigravityBillableTarget(row.routeModelId, row.upstreamModel)
  if (target.bucket === 'aux') {
    const a = prev.aux
    const monitoringCalls =
      (a?.monitoringCalls ?? 0) + (row.requestType === ANTIGRAVITY_MONITORING_REQUEST_TYPE ? 1 : 0)
    return {
      ...prev,
      ...(row.statusCode === 410 ? { retired: true } : {}),
      calls: prev.calls + 1,
      aux: {
        promptTokens: (a?.promptTokens ?? 0n) + prompt,
        candidatesTokens: (a?.candidatesTokens ?? 0n) + candidates,
        thoughtsTokens: (a?.thoughtsTokens ?? 0n) + thoughts,
        cachedTokens: (a?.cachedTokens ?? 0n) + cached,
        calls: (a?.calls ?? 0) + 1,
        ...(monitoringCalls > 0 ? { monitoringCalls } : {}),
      },
    }
  }
  if (target.bucket === 'model') {
    if (row.statusCode === 410) {
      return {
        ...prev,
        calls: prev.calls + 1,
        retiredExtraModels: {
          ...prev.retiredExtraModels,
          [target.modelId]: (prev.retiredExtraModels?.[target.modelId] ?? 0) + 1,
        },
      }
    }
    const existing = prev.extraModels?.[target.modelId]
    return {
      ...prev,
      calls: prev.calls + 1,
      extraModels: {
        ...prev.extraModels,
        [target.modelId]: {
          promptTokens: (existing?.promptTokens ?? 0n) + prompt,
          candidatesTokens: (existing?.candidatesTokens ?? 0n) + candidates,
          thoughtsTokens: (existing?.thoughtsTokens ?? 0n) + thoughts,
          cachedTokens: (existing?.cachedTokens ?? 0n) + cached,
          calls: (existing?.calls ?? 0) + 1,
        },
      },
    }
  }
  return {
    ...prev,
    ...(row.statusCode === 410 ? { retired: true } : {}),
    promptTokens: prev.promptTokens + prompt,
    candidatesTokens: prev.candidatesTokens + candidates,
    thoughtsTokens: prev.thoughtsTokens + thoughts,
    cachedTokens: prev.cachedTokens + cached,
    calls: prev.calls + 1,
  }
}

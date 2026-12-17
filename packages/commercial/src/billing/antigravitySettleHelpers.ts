import {
  ANTIGRAVITY_AUX_UPSTREAM_MODELS,
  antigravityAllowedUpstreamModels,
  antigravityCanonicalModelForUpstream,
} from '@openclaude/protocol'
import { ANTIGRAVITY_AUX_PRICING_KEYS } from '../platformDefaults.js'
import type { TokenUsage } from './calculator.js'
import type { ModelPricing, PricingCache } from './pricing.js'

export type AntigravityEngineStatus = 'success' | 'error' | 'unavailable'

/**
 * CLI-internal safety monitor requestType observed on aux flash-lite calls.
 * Used strictly for observational counters (`monitoring_calls`), never for
 * billing waivers or budget exemptions (client-supplied header/body metadata
 * is untrusted).
 */
export const ANTIGRAVITY_MONITORING_REQUEST_TYPE = 'agent_monitoring' as const

/**
 * Fallback commercial-aligned light-model rates for Antigravity auxiliary models
 * (gemini-3.5-flash-lite: ~$0.10/MTok input, ~$0.40/MTok output, ~$0.01/MTok cache read →
 * 20 / 80 / 1 / 0 fen/MTok at commercial 200 fen/USD input/output and 100 fen/USD cache read).
 * Used when model_pricing has no explicit row for the aux model. Each dimension is capped
 * at the route's primary pricing so an aux call can never exceed the primary model's rate.
 */
export const ANTIGRAVITY_AUX_FALLBACK_RATES = Object.freeze({
  model_id: 'antigravity-aux-flash-lite',
  display_name: 'Gemini Flash Lite (Antigravity Aux)',
  input_per_mtok: 20n,
  output_per_mtok: 80n,
  cache_read_per_mtok: 1n,
  cache_write_per_mtok: 0n,
})

export { ANTIGRAVITY_AUX_PRICING_KEYS }

export interface AntigravityAuxPricing {
  model_id: string
  display_name: string
  input_per_mtok: bigint
  output_per_mtok: bigint
  cache_read_per_mtok: bigint
  cache_write_per_mtok: bigint
  multiplier: string
  source: 'catalog' | 'fallback'
}

export interface AntigravityUsageBucket {
  promptTokens: bigint
  candidatesTokens: bigint
  thoughtsTokens: bigint
  cachedTokens: bigint
  calls: number
  /** Observational subset of aux calls labeled request_type='agent_monitoring' (no billing effect). */
  monitoringCalls?: number
}

export class MissingAntigravityModelPricingError extends Error {
  readonly modelId: string
  constructor(modelId: string) {
    super(`missing pricing for Antigravity swarm member model: ${modelId}`)
    this.name = 'MissingAntigravityModelPricingError'
    this.modelId = modelId
  }
}

export interface AntigravityUsageTotals {
  /** Primary (route model) tokens — and legacy rows lacking upstream_model. */
  promptTokens: bigint
  candidatesTokens: bigint
  thoughtsTokens: bigint
  cachedTokens: bigint
  /** Total relay calls across all buckets (primary + aux + extraModels). */
  calls: number
  /** Server-observed HTTP 200 retirement banner on the primary route model, persisted as relay status 410. */
  retired?: boolean
  /** Auxiliary-model calls (ANTIGRAVITY_AUX_UPSTREAM_MODELS, billed at light-model rate). */
  aux?: AntigravityUsageBucket
  /** Per-model billable buckets for local native swarm members using a different built-in Antigravity model (OCV5-879). */
  extraModels?: Record<string, AntigravityUsageBucket>
  /** Observational count of HTTP 410 retirement-banner calls on extra swarm member models (never waives primary delivery, never charged). */
  retiredExtraModels?: Record<string, number>
}

export const EMPTY_ANTIGRAVITY_USAGE: AntigravityUsageTotals = Object.freeze({
  promptTokens: 0n,
  candidatesTokens: 0n,
  thoughtsTokens: 0n,
  cachedTokens: 0n,
  calls: 0,
})

/** True when upstreamModel is one of the CLI's auxiliary light models (e.g. gemini-3.5-flash-lite). */
export function isAntigravityAuxUpstreamModel(upstreamModel: string | null | undefined): boolean {
  return (
    typeof upstreamModel === 'string' &&
    upstreamModel.length > 0 &&
    (ANTIGRAVITY_AUX_UPSTREAM_MODELS as readonly string[]).includes(upstreamModel)
  )
}

export type AntigravityBillableTarget =
  | { bucket: 'primary'; modelId: string }
  | { bucket: 'aux'; modelId: 'aux' }
  | { bucket: 'model'; modelId: string }

/**
 * Resolve which billing & cooldown bucket a forwarded Antigravity generate call
 * belongs to, strictly from server-observed `(routeModelId, upstreamModel)`.
 */
export function resolveAntigravityBillableTarget(
  routeModelId: string,
  upstreamModel: string | null | undefined,
): AntigravityBillableTarget {
  if (isAntigravityAuxUpstreamModel(upstreamModel)) {
    return { bucket: 'aux', modelId: 'aux' }
  }
  if (!upstreamModel || antigravityAllowedUpstreamModels(routeModelId).includes(upstreamModel)) {
    return { bucket: 'primary', modelId: routeModelId }
  }
  const canonical = antigravityCanonicalModelForUpstream(upstreamModel)
  if (canonical) {
    return canonical === routeModelId
      ? { bucket: 'primary', modelId: routeModelId }
      : { bucket: 'model', modelId: canonical }
  }
  return { bucket: 'primary', modelId: routeModelId }
}

/** True iff every billable extra member model present in `totals` has authoritative pricing. */
export function hasAllAntigravityExtraPricing(
  totals: AntigravityUsageTotals,
  pricingLookup?: Pick<PricingCache, 'get'> | null,
): boolean {
  if (!totals.extraModels) return true
  for (const [modelId, bucket] of Object.entries(totals.extraModels)) {
    if (!bucket || bucket.calls <= 0) continue
    const found = pricingLookup?.get(modelId) ?? null
    if (found === null) return false
  }
  return true
}

function minBigInt(a: bigint, b: bigint): bigint {
  return a < b ? a : b
}

export function resolveAntigravityAuxPricing(
  primaryPricing: ModelPricing,
  pricingLookup?: Pick<PricingCache, 'get'> | null,
): AntigravityAuxPricing {
  let catalogMatch: ModelPricing | null = null
  let frozenFallbackMatch: ModelPricing | null = null
  if (pricingLookup) {
    const frozenFallback = pricingLookup.get(ANTIGRAVITY_AUX_FALLBACK_RATES.model_id)
    if (
      frozenFallback !== null &&
      frozenFallback.model_id === ANTIGRAVITY_AUX_FALLBACK_RATES.model_id
    ) {
      frozenFallbackMatch = frozenFallback
    } else {
      for (const key of ANTIGRAVITY_AUX_PRICING_KEYS) {
        const found = pricingLookup.get(key)
        // Require exact model_id match so wildcard stubs or alias fallbacks
        // never misidentify the primary model's row as aux pricing.
        if (found !== null && found.model_id === key) {
          catalogMatch = found
          break
        }
      }
    }
  }
  const base = frozenFallbackMatch ?? catalogMatch ?? ANTIGRAVITY_AUX_FALLBACK_RATES
  return {
    model_id: base.model_id,
    display_name: base.display_name,
    input_per_mtok: minBigInt(base.input_per_mtok, primaryPricing.input_per_mtok),
    output_per_mtok: minBigInt(base.output_per_mtok, primaryPricing.output_per_mtok),
    cache_read_per_mtok: minBigInt(base.cache_read_per_mtok, primaryPricing.cache_read_per_mtok),
    cache_write_per_mtok: minBigInt(base.cache_write_per_mtok, primaryPricing.cache_write_per_mtok),
    multiplier: primaryPricing.multiplier,
    source: catalogMatch ? 'catalog' : 'fallback',
  }
}

/**
 * Gemini usageMetadata → platform tokens. promptTokenCount includes the
 * cached part; thoughts are billed as output (as the upstream does).
 */
export function mapAntigravityUsage(
  totals: Pick<
    AntigravityUsageBucket,
    'promptTokens' | 'candidatesTokens' | 'thoughtsTokens' | 'cachedTokens'
  >,
): TokenUsage {
  const cached =
    totals.cachedTokens < totals.promptTokens ? totals.cachedTokens : totals.promptTokens
  return {
    input_tokens: totals.promptTokens - cached,
    output_tokens: totals.candidatesTokens + totals.thoughtsTokens,
    cache_read_tokens: cached,
    cache_write_tokens: 0n,
  }
}

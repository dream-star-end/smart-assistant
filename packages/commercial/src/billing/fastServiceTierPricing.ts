/** Quote Fast pricing without mutating input, shared by proxy billing and model-switch estimates. */
import {
  OPENAI_FAST_SERVICE_TIER,
  OPENCODE_GO_FAST_BILLING_MULTIPLIER,
  OPENCODE_GO_FAST_MODELS,
  composeMultiplier,
} from '@openclaude/protocol'

export function quoteFastServiceTierPricing<P extends { multiplier: string }>(
  body: { model: string; service_tier?: unknown },
  pricing: P,
): { fast: boolean; pricing: P } {
  const fast =
    body.service_tier === OPENAI_FAST_SERVICE_TIER && OPENCODE_GO_FAST_MODELS.has(body.model)
  return fast
    ? {
        fast,
        pricing: {
          ...pricing,
          multiplier: composeMultiplier(pricing.multiplier, OPENCODE_GO_FAST_BILLING_MULTIPLIER),
        },
      }
    : { fast, pricing }
}

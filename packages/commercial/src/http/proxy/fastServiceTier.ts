/**
 * OCV5-434 GPT Fast on the OpenCode Go /responses Lunas — the proxy's single decision point.
 *
 * CCB carries `service_tier: "priority"` only while the user has Fast on. Upstream echoes
 * neither tier nor price, so OpenAI's published Fast rate (2× Standard) is composed into this
 * request's multiplier; the pre-check, the price snapshot and the finalizer all receive the
 * returned pricing. On any other model our "priority" marker is removed so it never reaches an
 * upstream; other service_tier values are left untouched.
 */
import { OPENAI_FAST_SERVICE_TIER } from '@openclaude/protocol'
import { quoteFastServiceTierPricing } from '../../billing/fastServiceTierPricing.js'

export function applyFastServiceTierPricing<P extends { multiplier: string }>(
  body: { model: string; service_tier?: unknown },
  pricing: P,
): { fast: boolean; pricing: P } {
  const quote = quoteFastServiceTierPricing(body, pricing)
  if (body.service_tier === OPENAI_FAST_SERVICE_TIER && !quote.fast) Reflect.deleteProperty(body, 'service_tier')
  return quote
}

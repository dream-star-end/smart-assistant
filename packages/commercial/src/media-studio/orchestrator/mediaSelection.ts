// Planning and dispatch must price the same model. Ready services outrank offline ones;
// a model preference survives failover only when the new provider supports it for this op.
import type { ProviderRegistry } from '../providers/registry.js'
import { type MediaOp, type StudioUser, kindOf, supportsOp } from '../providers/types.js'

export function selectProjectMedia(
  registry: ProviderRegistry,
  user: StudioUser,
  op: MediaOp,
  settings?: Record<string, unknown>,
  opts?: { exclude?: readonly string[]; only?: string; model?: string },
) {
  const kind = kindOf(op)
  const visual = kind === 'image' || kind === 'video'
  const prefer = visual ? settings?.[`${kind}Provider`] : undefined
  const model = opts?.model ?? (visual ? settings?.[`${kind}Model`] : undefined)
  const candidates = registry
    .candidates(kind, op, user, {
      prefer: typeof prefer === 'string' ? prefer : undefined,
      includeOffline: true,
      exclude: opts?.exclude,
    })
    .filter((p) => !opts?.only || p.id === opts.only)
  // An explicit model is a constraint even if its provider ID was omitted.
  // In particular a ready GPT channel must not replace an offline Banana 3 selection.
  // Automatic video retries may carry the previous attempt's model (not a user pin).
  if (kind === 'image' || (kind === 'video' && (prefer || settings?.videoModel))) {
    const requested = typeof model === 'string' && model ? model : undefined
    const pinned = candidates.find(p => (!prefer || p.id === prefer) && supportsOp(p, op, requested))
    return pinned ? { provider: pinned, model: requested } : undefined
  }
  let provider = candidates[0]
  if (!provider) return undefined
  if (!prefer && typeof model === 'string') {
    const state = provider.status(user).state
    provider =
      candidates.find((p) => p.status(user).state === state && supportsOp(p, op, model)) ?? provider
  }
  return {
    provider,
    model: typeof model === 'string' && supportsOp(provider, op, model) ? model : undefined,
  }
}

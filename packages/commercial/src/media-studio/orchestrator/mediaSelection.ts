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
  // A pinned subscription is not consent to use a paid API on outage,
  // unsupported edit mode, a provider exclusion, or a removed model.
  if (prefer === 'flow-image' || prefer === 'flow-video') {
    const pinned = candidates.find((p) => p.id === prefer)
    if (!pinned || (typeof model === 'string' && !supportsOp(pinned, op, model))) return undefined
    return { provider: pinned, model: typeof model === 'string' ? model : undefined }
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

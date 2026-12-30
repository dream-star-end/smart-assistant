/**
 * OCV5-1166 U5 — flavor-agnostic remote-pool-v4 gate.
 *
 * ConfigRegistry key `remote_pool_v4_enabled` (L2 per-UID policy) is authoritative once an operator
 * sets it (DB override or `OC_REMOTE_POOL_V4_ENABLED`). While unset, the pre-U5 flavor bit supplied by
 * the caller is the legacy default, so existing selfhost deployments keep behaving identically.
 * (`selfhost_remote_pool_v4_enabled` remains registered as the compat wire projection.)
 */
import { configRegistry } from '../../configRegistry/index.js'

export const REMOTE_POOL_V4_CONFIG_KEY = 'remote_pool_v4_enabled' as const

export function resolveRemotePoolV4Gate(
  legacyFlavorDefault: boolean,
  opts?: { readonly uid?: number | string | bigint },
): boolean {
  const resolved = configRegistry.resolve<{ enabled: boolean; allowedUids: readonly string[] }>(
    REMOTE_POOL_V4_CONFIG_KEY,
  )
  if (resolved.provenance === 'default') return legacyFlavorDefault
  const policy = resolved.value
  if (!policy.enabled) return false
  if (opts?.uid === undefined || policy.allowedUids.length === 0) return true
  return policy.allowedUids.includes(String(opts.uid))
}

export { isCommercialRemotePoolEnabled } from '../../configRegistry/modelAvailability.js'

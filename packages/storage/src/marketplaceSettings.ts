import { IdentityCompatError } from '@openclaude/protocol'
import { requestIdentityProjection, requestMarketplaceSync } from './marketplaceHttp.js'

// Credentials are captured per operation, never returned as settings or headers.
function readMasterConnection() {
  const base = process.env.OPENCLAUDE_V3_MASTER_BASE_URL?.trim()
  const token = process.env.OPENCLAUDE_V3_CONTAINER_TOKEN?.trim()
  return { base, token }
}

export type MarketplaceSyncReader = (signal: AbortSignal) => Promise<Response>

export function bindMarketplaceSync(): MarketplaceSyncReader | undefined {
  const { base, token } = readMasterConnection()
  if (!base || !token) return undefined
  return (signal) => requestMarketplaceSync(base, token, signal)
}

export function bindIdentityProjection() {
  const { base, token } = readMasterConnection()
  const uid = process.env.OC_USER_ID?.trim()
  // Only a genuinely local runtime has no container identity at all.
  if (!base && !token && !uid) return undefined
  if (!base || !token || !uid)
    throw new IdentityCompatError('COMPAT_AUTHORITY_UNAVAILABLE', 'incomplete container identity')
  return { uid, read: (scope?: string) => requestIdentityProjection(base, token, scope) }
}

/** Preserve the raw child-process identity field; admission above uses the trimmed id. */
export function identityCompatUserId(): string | undefined {
  return process.env.OC_USER_ID
}

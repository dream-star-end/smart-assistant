// Engine startup needs a projection, not the storage index, DB or remote readers.
// This import is erased: constructing a process environment must not trigger admission.
import type { IdentityCompatRuntimeContext } from './identityCompatRuntime.js'
export type { IdentityCompatRuntimeContext }
export { isProjectSearchEnabled } from './storageRuntimeSettings.js'

/** Preserve the raw child-process identity field; the separate admission check uses the trimmed id. */
function identityCompatUserId(): string | undefined {
  return process.env.OC_USER_ID
}

/** Explicit empty value clears inherited/stale derived context on every engine. */
export function identityCompatEnvironment(context?: IdentityCompatRuntimeContext): Record<string, string> {
  const profile = context?.assets ? JSON.stringify(context.assets.profile) : ''
  const uid = context?.assets ? identityCompatUserId() : undefined
  return { OC_IDENTITY_COMPAT_PROFILE: profile, ...(uid ? { OC_USER_ID: uid } : {}) }
}

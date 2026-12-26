/** Request policies used by HTTP and MCP. Keep the handoff keyed by the
 * original request object. Direct callers never inherit a prior verification. */
import type { IncomingMessage } from 'node:http'
import { requireAuth, type AuthedUser } from '../auth/requestIdentity.js'
import { requireAdmin, requireAdminVerifyDb } from '../admin/requireAdmin.js'

const verifiedAdminByRequest = new WeakMap<IncomingMessage, AuthedUser>()

export function setVerifiedAdminForRequest(req: IncomingMessage, admin: AuthedUser): void {
  verifiedAdminByRequest.set(req, admin)
}

export function getVerifiedAdminForRequest(req: IncomingMessage): AuthedUser | null {
  return verifiedAdminByRequest.get(req) ?? null
}

type Credentials = { readonly jwtSecret: string | Uint8Array }

export type RouteAdmission = 'signed-in' | 'admin-read' | 'admin-live'

/** Reads retain claim verification. Sensitive actions must re-check the
 * active database role unless the owning router already did so on this request. */
export function admitRequest(
  policy: RouteAdmission,
  req: IncomingMessage,
  deps: Credentials,
): Promise<AuthedUser> {
  switch (policy) {
    case 'signed-in': return requireAuth(req, deps.jwtSecret)
    case 'admin-read': return requireAdmin(req, deps.jwtSecret)
    case 'admin-live': return requireAdminVerifyDb(req, deps.jwtSecret)
    default: throw new TypeError('Unknown route admission policy')
  }
}

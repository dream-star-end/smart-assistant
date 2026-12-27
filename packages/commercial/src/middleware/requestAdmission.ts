/** Request policies used by HTTP and MCP. Keep the handoff keyed by the
 * original request object. Direct callers never inherit a prior verification. */
import type { IncomingMessage } from 'node:http'
import type { Pool } from 'pg'
import { requireUserVerifyDb } from '../auth/activeFileUser.js'
import {
  verifyContainerIdentity,
  type ContainerIdentity,
  type ContainerIdentityContext,
  type ContainerIdentityRepo,
} from '../auth/containerIdentity.js'
import type { AuthedUser } from '../auth/requestIdentity.js'
export { admitRequest, type RouteAdmission } from '../auth/userAdmission.js'

const verifiedAdminByRequest = new WeakMap<IncomingMessage, AuthedUser>()

export function setVerifiedAdminForRequest(req: IncomingMessage, admin: AuthedUser): void {
  verifiedAdminByRequest.set(req, admin)
}

export function getVerifiedAdminForRequest(req: IncomingMessage): AuthedUser | null {
  return verifiedAdminByRequest.get(req) ?? null
}

/** Internal routes use only the listener's host/IP binding and this request's
 * bearer. Do not accept a token from the body, reuse a user principal, cache
 * results or translate failures here: each endpoint owns its rejection wire. */
export function admitContainerRequest(
  req: IncomingMessage,
  ctx: ContainerIdentityContext,
  repo: ContainerIdentityRepo,
): Promise<ContainerIdentity> {
  return verifyContainerIdentity(repo, ctx, req.headers.authorization)
}

/** File proxy runs this after verifying its token. Only an active regular
 * user qualifies; a DB error is not equivalent to a missing account. */
export async function admitActiveFileUser(sub: string, pool: Pool): Promise<boolean> {
  return Boolean(await requireUserVerifyDb(sub, pool))
}

import type { IncomingMessage, ServerResponse } from 'node:http'
import { checkToken } from '../auth.js'
import { checkSkillWriteIntent, proposeSkillMaintenance } from '../contracts/skillWriteIntent.js'
import { DELEGATE_CONTEXT_HEADER } from '../contracts/launchNames.js'
import type { PreAuthRoutesIo } from './preAuth.js'

// Loopback only. Explicit writes send metadata alone. Learning proposals
// never supply consent, a caller identity or an execution grant.
export async function handleSkillWriteIntent(
  io: PreAuthRoutesIo, req: IncomingMessage, res: ServerResponse, name: string,
) {
  const deny = () => io.sendJson(res, 403, { allowed: false })
  if (req.method !== 'POST' || !checkToken(io.extractToken(req), io.deps.config.gateway.accessToken)) return deny()
  const raw = req.headers[DELEGATE_CONTEXT_HEADER]
  if (typeof raw !== 'string' || !raw) return deny()
  const claims = io.verifySkillWriteCaller?.(raw)
  if (!claims) return deny()
  let body: Record<string, unknown>
  try { body = JSON.parse(await io.readBody(req, 32 * 1024)) } catch { return deny() }
  if (!body || claims.agentId !== body.agentId ||
      claims.sessionKey !== body.sessionKey || typeof body.consume !== 'boolean') return deny()
  const session = io.skillSession?.(claims.sessionKey)
  if (!session || session.agentId !== claims.agentId || session.sessionKey !== claims.sessionKey ||
      session._currentTurnTraceId !== claims.traceId || (session.projectId ?? null) !== body.projectId) return deny()
  const accepted = body.operation === 'learn'
    ? body.consume === true && proposeSkillMaintenance(session, claims.callerHash, name, body.proposal)
    : checkSkillWriteIntent(session, claims.callerHash, name, body.operation, body.consume)
  if (!accepted) return deny()
  io.sendJson(res, 200, { allowed: true })
}

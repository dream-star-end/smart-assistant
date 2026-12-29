import type { IncomingMessage, ServerResponse } from 'node:http'
import { checkToken } from '../auth.js'
import { checkSkillWriteIntent } from '../contracts/skillWriteIntent.js'
import { hashConsultTurnToken, readDelegateContextHeader, verifyDelegateContextToken } from '../delegateContext.js'
import type { PreAuthRoutesIo } from './preAuth.js'

// Dispatched only by the loopback skill relay. No transcript or generated
// skill content crosses this boundary, and callers never supply user intent.
export async function handleSkillWriteIntent(
  io: PreAuthRoutesIo, req: IncomingMessage, res: ServerResponse, name: string,
) {
  const deny = () => io.sendJson(res, 403, { allowed: false })
  if (req.method !== 'POST' || !checkToken(io.extractToken(req), io.deps.config.gateway.accessToken)) return deny()
  const raw = readDelegateContextHeader(req.headers)
  if (!raw) return deny()
  let body: Record<string, unknown>
  try { body = JSON.parse(await io.readBody(req, 2048)) } catch { return deny() }
  const claims = verifyDelegateContextToken(raw)
  if (!body || claims?.v !== 1 || claims.depth !== 0 || claims.agentId !== body.agentId ||
      claims.sessionKey !== body.sessionKey || typeof body.consume !== 'boolean') return deny()
  const session = io.skillSession?.(claims.sessionKey)
  if (!session || session.agentId !== claims.agentId || session.sessionKey !== claims.sessionKey ||
      session._currentTurnTraceId !== claims.traceId || (session.projectId ?? null) !== body.projectId ||
      !checkSkillWriteIntent(session, hashConsultTurnToken(raw), name, body.operation, body.consume)) return deny()
  io.sendJson(res, 200, { allowed: true })
}

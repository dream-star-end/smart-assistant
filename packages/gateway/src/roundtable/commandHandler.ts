/**
 * Control-plane command dispatcher for Roundtable sessions over
 * `POST /internal/swarm/command` (Contract §3).
 */
import type { ServerResponse } from 'node:http'
import { parseSwarmControlCommand } from '../swarmCommand.js'
import { getDefaultRoundtableManager, type RoundtableManager } from './roundtableManager.js'

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(payload))
}

export async function tryHandleRoundtableSwarmCommand(opts: {
  sessionId: string
  userId: string
  rawBody: Buffer
  res: ServerResponse
  manager?: RoundtableManager | null
}): Promise<boolean> {
  const manager = opts.manager ?? getDefaultRoundtableManager()
  const session = manager?.getBySessionId(opts.sessionId)
  if (!session) return false

  let parsed: Record<string, unknown>
  try {
    const obj = JSON.parse(opts.rawBody.toString('utf8') || '{}')
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      sendJson(opts.res, 400, { ok: false, code: 'INVALID_JSON', error: 'JSON object required' })
      return true
    }
    parsed = obj as Record<string, unknown>
  } catch {
    sendJson(opts.res, 400, { ok: false, code: 'INVALID_JSON', error: 'malformed JSON body' })
    return true
  }

  if ('brainDir' in parsed || 'swarmDir' in parsed) {
    sendJson(opts.res, 400, { ok: false, code: 'FORBIDDEN_FIELD', error: 'path overrides are forbidden' })
    return true
  }

  let action = typeof parsed.action === 'string' ? parsed.action.trim().toLowerCase() : ''
  let target = typeof parsed.target === 'string' ? parsed.target : ''
  let memberName =
    typeof parsed.memberName === 'string' ? parsed.memberName : target
  let message = typeof parsed.message === 'string' ? parsed.message : ''
  let reason = typeof parsed.reason === 'string' ? parsed.reason : undefined

  if (!action && typeof parsed.command === 'string') {
    const cmd = parseSwarmControlCommand(parsed.command)
    if (cmd?.kind === 'kill') {
      action = 'terminate'
      memberName = cmd.memberName
      reason = cmd.reason
    } else if (cmd?.kind === 'steer') {
      action = 'steer'
      target = cmd.target
      message = cmd.message
    }
  }

  if (action === 'add_member') {
    const result = await session.addMember({
      model: typeof parsed.model === 'string' ? parsed.model : '',
      name: typeof parsed.name === 'string' ? parsed.name : undefined,
      displayName: typeof parsed.displayName === 'string' ? parsed.displayName : undefined,
      agentId: typeof parsed.agentId === 'string' ? parsed.agentId : undefined,
      stance: typeof parsed.stance === 'string' ? parsed.stance : undefined,
      triggerTurn: typeof parsed.triggerTurn === 'boolean' ? parsed.triggerTurn : undefined,
    })
    if (!result.ok) {
      sendJson(opts.res, result.status, { ok: false, code: result.code, error: result.error })
      return true
    }
    sendJson(opts.res, 200, result)
    return true
  }

  if (action === 'terminate' || action === 'kill') {
    const result = session.terminateMember({
      memberName,
      reason: reason || `user:${opts.userId}`,
    })
    if (!result.ok) {
      sendJson(opts.res, result.status, { ok: false, code: result.code, error: result.error })
      return true
    }
    sendJson(opts.res, 200, result)
    return true
  }

  if (action === 'steer') {
    const result = session.steer({
      target: target || 'all',
      message,
      idempotencyKey: typeof parsed.idempotencyKey === 'string' ? parsed.idempotencyKey : undefined,
    })
    if (!result.ok) {
      sendJson(opts.res, result.status, { ok: false, code: result.code, error: result.error })
      return true
    }
    sendJson(opts.res, 200, result)
    return true
  }

  if (action === 'next_round') {
    const result = session.nextRound({
      focus: typeof parsed.focus === 'string' ? parsed.focus : undefined,
      rounds: typeof parsed.rounds === 'number' && Number.isFinite(parsed.rounds) ? parsed.rounds : undefined,
    })
    if (!result.ok) {
      sendJson(opts.res, result.status, { ok: false, code: result.code, error: result.error })
      return true
    }
    sendJson(opts.res, 200, result)
    return true
  }

  if (action === 'pause' || action === 'stop') {
    const interrupted = await session.interrupt(reason || 'user_stop')
    sendJson(opts.res, 200, {
      ok: true,
      action: 'pause',
      roundtableId: session.roundtableId,
      interrupted,
      stage: session.getStage(),
    })
    return true
  }

  if (action === 'conclude') {
    const result = await session.conclude({
      note: typeof parsed.note === 'string' ? parsed.note : undefined,
    })
    if (!result.ok) {
      sendJson(opts.res, result.status, { ok: false, code: result.code, error: result.error })
      return true
    }
    sendJson(opts.res, 200, result)
    return true
  }

  sendJson(opts.res, 400, {
    ok: false,
    code: 'UNSUPPORTED_ACTION',
    error: `unsupported roundtable action: ${action || '(empty)'}`,
  })
  return true
}

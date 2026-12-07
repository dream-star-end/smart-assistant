import { appendServerAuthoredMessageDurable, patchServerAuthoredMessage } from '@openclaude/storage'
import {
  agentIdFromAskUserSessionKey,
  buildDetachedAskUserPersistMessage,
  buildDetachedAskUserResolvedSinkPayload,
  buildDetachedAskUserSinkPayload,
} from './detachedAskUser.js'
import type { GatewayHostPort as Gateway } from './contracts/gatewayHostPort.js'
import { getV3MasterSinkOrNull } from './v3MasterSink.js'

export interface DetachedAskUserPersistLogHost {
  log: Gateway['log']
}

export type PersistDetachedAskUserCardArgs = {
  requestId: string
  questions: Array<Record<string, unknown>>
  sessionKey: string
  userId: string
  channel: string
  peer: { id: string; kind: 'dm' | 'group' }
  expiresAt: number
  agentId: string
}

export type PatchDetachedAskUserResolvedPending = {
  peer: { id: string; kind?: 'dm' | 'group' }
  userId: string
  sessionKey: string
  channel?: string
}

type DetachedAskUserSettledReason =
  | 'remote'
  | 'already_settled'
  | 'disconnect'
  | 'timeout'
  | 'crashed'
  | 'user_stop'

const VALID_SETTLED_REASONS: ReadonlySet<string> = new Set<DetachedAskUserSettledReason>([
  'remote',
  'already_settled',
  'disconnect',
  'timeout',
  'crashed',
  'user_stop',
])

function normalizeResolvedPatchFields(patch: Record<string, unknown>): {
  behavior: 'allow' | 'deny'
  settledReason: DetachedAskUserSettledReason
  answers?: Record<string, string>
} {
  const behavior = patch._behavior === 'allow' ? 'allow' : 'deny'
  const rawReason = typeof patch._settledReason === 'string' ? patch._settledReason : ''
  const settledReason = VALID_SETTLED_REASONS.has(rawReason)
    ? (rawReason as DetachedAskUserSettledReason)
    : 'remote'
  const answers =
    patch._answers && typeof patch._answers === 'object' && !Array.isArray(patch._answers)
      ? (patch._answers as Record<string, string>)
      : undefined
  return { behavior, settledReason, answers }
}

export async function _persistDetachedAskUserCard(
  this: DetachedAskUserPersistLogHost,
  args: PersistDetachedAskUserCardArgs,
): Promise<boolean> {
  const msg = buildDetachedAskUserPersistMessage(args)
  const sink = getV3MasterSinkOrNull()
  if (sink) {
    try {
      const outcome = await sink.persistOrQueue(
        buildDetachedAskUserSinkPayload({
          requestId: args.requestId,
          questions: args.questions,
          sessionKey: args.sessionKey,
          agentId: args.agentId,
          sessionId: args.peer.id,
          channel: args.channel,
          peer: args.peer,
          expiresAt: args.expiresAt,
          ts: msg.ts,
        }),
      )
      if (outcome.ok) {
        this.log.info('detached ask_user persist acked via master sink', {
          requestId: args.requestId,
        })
        return true
      }
      if ('queued' in outcome && outcome.queued) {
        this.log.error('detached ask_user persist queued for master-sink retry', {
          requestId: args.requestId,
          errorClass: outcome.errorClass,
        })
        return true
      }
      this.log.error('detached ask_user persist dropped by master sink', {
        requestId: args.requestId,
        reason: 'droppedReason' in outcome ? outcome.droppedReason : 'dropped',
      })
    } catch (err) {
      this.log.error(
        'detached ask_user persist via master sink failed',
        { requestId: args.requestId },
        err as Error,
      )
    }
    return false
  }
  try {
    const r = await appendServerAuthoredMessageDurable(args.peer.id, args.userId, msg)
    if (r.applied || r.reason === 'already_exists') return true
    this.log.error('detached ask_user persist not applied', {
      requestId: args.requestId,
      reason: r.reason,
      ...('error' in r ? { error: r.error } : {}),
    })
  } catch (err) {
    this.log.error('detached ask_user persist failed', { requestId: args.requestId }, err as Error)
  }
  return false
}

export async function _patchDetachedAskUserResolved(
  this: DetachedAskUserPersistLogHost,
  pending: PatchDetachedAskUserResolvedPending,
  requestId: string,
  patch: Record<string, unknown>,
  userAnswer?: { id: string; text: string; ts?: number },
): Promise<void> {
  const { behavior, settledReason, answers } = normalizeResolvedPatchFields(patch)
  const sink = getV3MasterSinkOrNull()
  if (sink) {
    await patchResolvedViaSink(this, sink, {
      requestId,
      pending,
      behavior,
      settledReason,
      answers,
      userAnswer,
    })
    return
  }
  try {
    const r = await patchServerAuthoredMessage(pending.peer.id, pending.userId, requestId, patch)
    if (!r.applied) {
      this.log.error('detached ask_user tape patch not applied', { requestId, reason: r.reason })
    }
  } catch (err) {
    this.log.error('detached ask_user tape patch failed', { requestId }, err as Error)
  }
  if (!userAnswer) return
  try {
    const r = await appendServerAuthoredMessageDurable(pending.peer.id, pending.userId, {
      id: userAnswer.id,
      role: 'user',
      text: userAnswer.text,
      ts: userAnswer.ts ?? Date.now(),
    })
    if (r.applied || r.reason === 'already_exists') return
    this.log.error('detached ask_user answer persist not applied', {
      requestId,
      reason: r.reason,
      ...('error' in r ? { error: r.error } : {}),
    })
  } catch (err) {
    this.log.error('detached ask_user answer persist failed', { requestId }, err as Error)
  }
}

async function patchResolvedViaSink(
  host: DetachedAskUserPersistLogHost,
  sink: NonNullable<ReturnType<typeof getV3MasterSinkOrNull>>,
  input: {
    requestId: string
    pending: PatchDetachedAskUserResolvedPending
    behavior: 'allow' | 'deny'
    settledReason: DetachedAskUserSettledReason
    answers?: Record<string, string>
    userAnswer?: { id: string; text: string; ts?: number }
  },
): Promise<void> {
  try {
    const outcome = await sink.persistOrQueue(
      buildDetachedAskUserResolvedSinkPayload({
        requestId: input.requestId,
        agentId: agentIdFromAskUserSessionKey(input.pending.sessionKey),
        sessionId: input.pending.peer.id,
        sessionKey: input.pending.sessionKey,
        behavior: input.behavior,
        settledReason: input.settledReason,
        answers: input.answers,
        userAnswer: input.userAnswer,
      }),
    )
    if (outcome.ok) {
      host.log.info('detached ask_user resolved persist acked via master sink', {
        requestId: input.requestId,
      })
      return
    }
    if ('queued' in outcome && outcome.queued) {
      host.log.error('detached ask_user resolved persist queued for master-sink retry', {
        requestId: input.requestId,
        errorClass: outcome.errorClass,
      })
      return
    }
    host.log.error('detached ask_user resolved persist dropped by master sink', {
      requestId: input.requestId,
      reason: 'droppedReason' in outcome ? outcome.droppedReason : 'dropped',
    })
  } catch (err) {
    host.log.error(
      'detached ask_user resolved persist via master sink failed',
      { requestId: input.requestId },
      err as Error,
    )
  }
}

/**
 * Queued user message -> Swarm steer ownership lifecycle (`claimQueuedMessageForSteer`,
 * durable cross-tab claim persistence, `commit`, `release`, and `sendQueuedMessageNow`),
 * zero-DOM implementation in `@openclaude/client-core` (OCV5-1185 P1-3B).
 */
import { onSocketFailure } from '../socket/asyncFailure'
import { confirmDispatchDelivery } from '../deliveryConfirm'
import { historyUserRow } from '../socket/historyUserRows'
import {
  type DeletePendingDispatchOptions,
  parseDispatchAttempt,
  shouldKeepNewerQueuedDispatchRetry,
} from '../dispatchClaimPolicy'
import { type ChatSession, mintMsgId } from '../model'
import { isSystemCallbackClientMessageId } from '../pure'
import { clearDispatchTimersForItem } from '../socket/dispatchWatchdog'
import { canSteerQueuedMessageToSwarm } from '../socket/pureHelpers'
import { hasSessionSteerHold, tryEnqueueOfflineItem } from './offlineDispatchQueue'
import type {
  ClaimedQueuedSteer,
  QueuedSteerClaimHandle,
  ReleaseQueuedSteerOptions,
  SocketCoreCtx,
} from './types'

function bumpSessionPauseEpoch(sess: ChatSession): number {
  const next = (sess._dispatchPauseEpoch ?? 0) + 1
  sess._dispatchPauseEpoch = next
  return next
}

function isLiveMatchingSteerClaim(ctx: SocketCoreCtx, expected: ClaimedQueuedSteer): boolean {
  return (
    ctx.claimedSteerDispatches.get(`${expected.sessId}:${expected.msgId}`) === expected &&
    ctx.sessions.get(expected.sessId) === expected.session &&
    ctx.deps.getAuthEpoch() === expected.authEpoch
  )
}

function settleSteerPauseAndKickPump(ctx: SocketCoreCtx, expected: ClaimedQueuedSteer): void {
  const { sessId, session: sess } = expected
  const queuedItems = ctx.offlineQueue.filter(
    (item) => item.sessId === sessId && item.state === 'queued',
  )
  const stillHeld = hasSessionSteerHold(ctx, sessId)
  const pauseUnchangedSinceClaim = (sess._dispatchPauseEpoch ?? 0) === expected.pauseEpochAtClaim
  if (
    !stillHeld &&
    ((queuedItems.length === 0 && pauseUnchangedSinceClaim) ||
      (!expected.wasDispatchPaused && pauseUnchangedSinceClaim))
  ) {
    sess._dispatchPaused = false
  }
  void ctx.deps.persistSession?.(sessId)
  if (!sess._sendingInFlight && !sess._dispatchPaused && !stillHeld && queuedItems.length > 0) {
    ctx.kickDispatchPump()
  }
}

function commitClaimedQueuedSteer(ctx: SocketCoreCtx, expected: ClaimedQueuedSteer): boolean {
  if (!isLiveMatchingSteerClaim(ctx, expected)) return false
  const { sessId, msgId, session: sess } = expected
  ctx.claimedSteerDispatches.delete(`${sessId}:${msgId}`)
  const durableClear = ctx.deps.deletePendingDispatch?.(sessId, msgId, { terminal: true })
  void durableClear?.catch(onSocketFailure(ctx, 'clear dispatch'))
  sess.messages = sess.messages.filter((message) => message.id !== msgId)
  settleSteerPauseAndKickPump(ctx, expected)
  ctx.maybePromoteToConnected()
  ctx.scheduleNotify()
  return true
}

function rollbackClaimOnDurablePersistFailure(
  ctx: SocketCoreCtx,
  expected: ClaimedQueuedSteer,
  prevPendingKey: string | undefined,
  opts?: { settledElsewhere?: boolean; ownedByOtherTabChat?: boolean },
): void {
  if (!isLiveMatchingSteerClaim(ctx, expected)) return
  const { sessId, msgId, session: sess, offlineItem } = expected
  ctx.claimedSteerDispatches.delete(`${sessId}:${msgId}`)
  if (opts?.settledElsewhere) {
    sess.messages = sess.messages.filter((m) => m.id !== msgId)
    settleSteerPauseAndKickPump(ctx, expected)
    ctx.maybePromoteToConnected()
    ctx.scheduleNotify()
    return
  }
  const user = sess.messages.find((m) => m.role === 'user' && m.id === msgId)
  if (!user) return
  user._steerClaimed = undefined
  user._steerPendingKey = prevPendingKey
  if (!opts?.ownedByOtherTabChat) {
    user.status = 'queued'
    offlineItem.state = 'queued'
    offlineItem._steerPendingKey = prevPendingKey
    tryEnqueueOfflineItem(ctx, offlineItem)
  }
  settleSteerPauseAndKickPump(ctx, expected)
  ctx.scheduleNotify()
}

function persistClaimedSteerDurable(
  ctx: SocketCoreCtx,
  expected: ClaimedQueuedSteer,
  prevPendingKey: string | undefined,
): Promise<boolean> {
  if (!isLiveMatchingSteerClaim(ctx, expected)) return Promise.resolve(false)
  const { sessId, offlineItem, idempotencyKey, claimToken } = expected
  const itemRecord = {
    msgId: offlineItem.msgId,
    payload: offlineItem.payload,
    enqueuedAt: offlineItem.enqueuedAt,
    _steerPendingKey: idempotencyKey,
    ...(expected.hadPriorAmbiguousAttempt ? { _steerHasPriorAttempt: true } : {}),
  }
  if (ctx.deps.claimPendingDispatch) {
    return ctx.deps
      .claimPendingDispatch(sessId, itemRecord, { channel: 'steer', claimToken })
      .then(
        (outcome) => {
          if (outcome.status === 'conflict_settled') {
            rollbackClaimOnDurablePersistFailure(ctx, expected, prevPendingKey, {
              settledElsewhere: true,
            })
            return false
          }
          if (outcome.status !== 'acquired') {
            rollbackClaimOnDurablePersistFailure(
              ctx,
              expected,
              outcome.steerPendingKey ?? prevPendingKey,
              {
                ownedByOtherTabChat: !outcome.steerPendingKey,
              },
            )
            return false
          }
          if (outcome.steerPendingKey && outcome.steerPendingKey !== expected.idempotencyKey) {
            expected.idempotencyKey = outcome.steerPendingKey
            expected.offlineItem._steerPendingKey = outcome.steerPendingKey
            const user = expected.session.messages.find(
              (m) => m.role === 'user' && m.id === expected.msgId,
            )
            if (user) user._steerPendingKey = outcome.steerPendingKey
          }
          if (outcome.hadPriorSteerAttempt) {
            expected.hadPriorAmbiguousAttempt = true
          }
          return Promise.resolve(ctx.deps.persistSession?.(sessId)).then(() =>
            isLiveMatchingSteerClaim(ctx, expected),
          )
        },
        () => {
          rollbackClaimOnDurablePersistFailure(ctx, expected, prevPendingKey)
          return false
        },
      )
  }
  const writePending = ctx.deps.persistPendingDispatch
    ? ctx.deps.persistPendingDispatch(sessId, itemRecord)
    : Promise.resolve()
  const writeSession = Promise.resolve(ctx.deps.persistSession?.(sessId))
  return Promise.all([writePending, writeSession]).then(
    () => isLiveMatchingSteerClaim(ctx, expected),
    () => {
      rollbackClaimOnDurablePersistFailure(ctx, expected, prevPendingKey)
      return false
    },
  )
}

function reconcileLostSteerReleaseOwnership(
  ctx: SocketCoreCtx,
  expected: ClaimedQueuedSteer,
  outcome:
    | { status: 'conflict_settled' }
    | { status: 'conflict_other_channel'; steerPendingKey?: string },
): void {
  const { sessId, msgId, offlineItem } = expected
  const sess = ctx.sessions.get(sessId)
  if (!sess || sess !== expected.session || ctx.deps.getAuthEpoch() !== expected.authEpoch) return
  if (outcome.status === 'conflict_settled') {
    clearDispatchTimersForItem(ctx, sessId, msgId)
    offlineItem._persistEpoch = (offlineItem._persistEpoch ?? 0) + 1
    const qIdx = ctx.offlineQueue.indexOf(offlineItem)
    if (qIdx >= 0) ctx.offlineQueue.splice(qIdx, 1)
    sess.messages = sess.messages.filter((m) => m.id !== msgId)
    ctx.scheduleNotify()
    return
  }
  if (outcome.steerPendingKey) {
    offlineItem._steerPendingKey = outcome.steerPendingKey
    const user = sess.messages.find((m) => m.role === 'user' && m.id === msgId)
    if (user) user._steerPendingKey = outcome.steerPendingKey
    ctx.scheduleNotify()
  }
}

function releaseClaimedQueuedSteer(
  ctx: SocketCoreCtx,
  expected: ClaimedQueuedSteer,
  opts?: ReleaseQueuedSteerOptions,
): boolean {
  const key = `${expected.sessId}:${expected.msgId}`
  if (ctx.claimedSteerDispatches.get(key) !== expected) return false
  ctx.claimedSteerDispatches.delete(key)
  const { sessId, msgId, session: claimedSession, offlineItem } = expected
  const sess = ctx.sessions.get(sessId)
  if (!sess || sess !== claimedSession || ctx.deps.getAuthEpoch() !== expected.authEpoch) {
    return false
  }
  const user = sess.messages.find((message) => message.role === 'user' && message.id === msgId)
  if (!user) return false
  user._steerClaimed = undefined
  user.status = 'queued'
  offlineItem.state = 'queued'
  const canClearPendingKey =
    opts?.definitelyNotDelivered === true && !expected.hadPriorAmbiguousAttempt
  if (canClearPendingKey) {
    user._steerPendingKey = undefined
    offlineItem._steerPendingKey = undefined
  } else {
    user._steerPendingKey = expected.idempotencyKey
    offlineItem._steerPendingKey = expected.idempotencyKey
  }
  sess._dispatchPaused = true
  bumpSessionPauseEpoch(sess)
  tryEnqueueOfflineItem(ctx, offlineItem)
  const releaseRecord = {
    msgId: offlineItem.msgId,
    payload: offlineItem.payload,
    enqueuedAt: offlineItem.enqueuedAt,
    ...(offlineItem._steerPendingKey ? { _steerPendingKey: offlineItem._steerPendingKey } : {}),
  }
  if (ctx.deps.claimPendingDispatch) {
    void ctx.deps
      .claimPendingDispatch(sessId, releaseRecord, {
        channel: 'steer',
        claimToken: expected.claimToken,
        action: 'release',
        clearSteerPendingKey: canClearPendingKey,
      })
      .then((outcome) => {
        if (outcome.status !== 'acquired') {
          reconcileLostSteerReleaseOwnership(ctx, expected, outcome)
        }
      })
      .catch(onSocketFailure(ctx, 'release steer'))
  } else {
    void ctx.deps.persistPendingDispatch?.(sessId, releaseRecord)?.catch(onSocketFailure(ctx, 'release steer'))
  }
  void ctx.deps.persistSession?.(sessId)
  ctx.scheduleNotify()
  return true
}

function resolvePreSteerPausedMeta(
  ctx: SocketCoreCtx,
  sess: ChatSession,
): { wasDispatchPaused: boolean; pauseEpochAtClaim: number } {
  for (const existing of ctx.claimedSteerDispatches.values()) {
    if (existing.sessId === sess.id) {
      return {
        wasDispatchPaused: existing.wasDispatchPaused,
        pauseEpochAtClaim: existing.pauseEpochAtClaim,
      }
    }
  }
  return {
    wasDispatchPaused: Boolean(sess._dispatchPaused),
    pauseEpochAtClaim: sess._dispatchPauseEpoch ?? 0,
  }
}

export function claimQueuedMessageForSteer(
  ctx: SocketCoreCtx,
  sessId: string,
  msgId: string,
): QueuedSteerClaimHandle | null {
  const key = `${sessId}:${msgId}`
  if (ctx.claimedSteerDispatches.has(key)) return null
  const sess = ctx.sessions.get(sessId)
  if (!sess) return null
  const user = sess.messages.find((message) => message.role === 'user' && message.id === msgId)
  if (!user || user._steerClaimed || !canSteerQueuedMessageToSwarm(user)) return null
  if (ctx.dispatchSlots.get(sessId) === msgId || sess._activeClientMessageId === msgId) return null
  const queueIdx = ctx.offlineQueue.findIndex(
    (item) => item.sessId === sessId && item.msgId === msgId,
  )
  if (queueIdx < 0 || ctx.offlineQueue[queueIdx]!.state !== 'queued') return null

  const [offlineItem] = ctx.offlineQueue.splice(queueIdx, 1)
  if (!offlineItem) return null
  clearDispatchTimersForItem(ctx, sessId, msgId)
  offlineItem._persistEpoch = (offlineItem._persistEpoch ?? 0) + 1
  offlineItem.localTabOrigin = false
  const prevPendingKey =
    (typeof user._steerPendingKey === 'string' && user._steerPendingKey.trim()) ||
    (typeof offlineItem._steerPendingKey === 'string' && offlineItem._steerPendingKey.trim()) ||
    undefined
  const idempotencyKey = prevPendingKey ?? `steer-queued:${sessId}:${msgId}`
  const { wasDispatchPaused, pauseEpochAtClaim } = resolvePreSteerPausedMeta(ctx, sess)
  user._steerClaimed = true
  user._steerPendingKey = idempotencyKey
  offlineItem._steerPendingKey = idempotencyKey
  sess._dispatchPaused = true
  const trimmedText = (user.text ?? '').trim()
  const claimEntry: ClaimedQueuedSteer = {
    sessId,
    msgId,
    text: trimmedText,
    idempotencyKey,
    claimToken: `steer:${mintMsgId()}`,
    hadPriorAmbiguousAttempt: Boolean(prevPendingKey),
    authEpoch: ctx.deps.getAuthEpoch(),
    wasDispatchPaused,
    pauseEpochAtClaim,
    session: sess,
    offlineItem,
  }
  ctx.claimedSteerDispatches.set(key, claimEntry)
  const durablePromise = persistClaimedSteerDurable(ctx, claimEntry, prevPendingKey)
  ctx.scheduleNotify()
  return {
    text: trimmedText,
    get idempotencyKey() {
      return claimEntry.idempotencyKey
    },
    ensureDurable: () => durablePromise,
    commit: () => commitClaimedQueuedSteer(ctx, claimEntry),
    release: (opts?: ReleaseQueuedSteerOptions) =>
      releaseClaimedQueuedSteer(ctx, claimEntry, opts),
  }
}

export function sendQueuedMessageNow(ctx: SocketCoreCtx, sessId: string, msgId: string): void {
  const sess = ctx.sessions.get(sessId)
  if (!sess) return
  const queuedItem = ctx.offlineQueue.find(
    (item) => item.sessId === sessId && item.msgId === msgId && item.state === 'queued',
  )
  const user = sess.messages.find((message) => message.role === 'user' && message.id === msgId)
  if (!queuedItem || !user || user.status !== 'queued' || user._steerClaimed) return
  queuedItem._steerPendingKey = undefined
  queuedItem._overrideSteerHold = true
  user._steerPendingKey = undefined
  if (sess._sendingInFlight && sess._activeClientMessageId !== msgId) {
    ctx.stopTurn(sessId)
  }
  sess._dispatchPaused = false
  bumpSessionPauseEpoch(sess)
  ctx.scheduleNotify()
  ctx.kickDispatchPump()
}

export function shouldIgnoreStaleTurnAck(
  ctx: SocketCoreCtx,
  sessId: string,
  clientMessageId: string,
  ackIdempotencyKey: string | undefined,
): boolean {
  if (!ackIdempotencyKey) return false
  const pending = ctx.offlineQueue.find(
    (item) => item.sessId === sessId && item.msgId === clientMessageId,
  )
  if (!pending || pending._steerPendingKey) return false
  return shouldKeepNewerQueuedDispatchRetry(pending.payload.idempotencyKey, {
    idempotencyKey: ackIdempotencyKey,
  })
}

interface SettledDispatchWatermark {
  settledAttempt: number
  idempotencyKey?: string
  terminal: boolean
}

interface PendingReplayRequest {
  opts?: DeletePendingDispatchOptions
  idem?: string
  attempt?: number
  terminal: boolean
}

interface DispatchSettlementState {
  committed?: SettledDispatchWatermark
  inflight?: {
    watermark: SettledDispatchWatermark
    coalesced?: PendingReplayRequest
  }
}

const sessionSettledStates = new WeakMap<ChatSession, Map<string, DispatchSettlementState>>()
const socketSettledStates = new WeakMap<SocketCoreCtx, Map<string, DispatchSettlementState>>()

function settlementStateMapFor(
  ctx: SocketCoreCtx,
  sessId: string,
): Map<string, DispatchSettlementState> {
  const sess = ctx.sessions.get(sessId)
  if (sess) {
    let map = sessionSettledStates.get(sess)
    if (!map) {
      map = new Map()
      sessionSettledStates.set(sess, map)
    }
    return map
  }
  let map = socketSettledStates.get(ctx)
  if (!map) {
    map = new Map()
    socketSettledStates.set(ctx, map)
  }
  return map
}

function isWatermarkCovered(
  prev: SettledDispatchWatermark | undefined,
  attempt: number | undefined,
  idem: string | undefined,
  terminal: boolean,
): boolean {
  if (!prev) return false
  if (prev.terminal) return true
  if (terminal) return false
  const incomingAttempt = typeof attempt === 'number' && Number.isFinite(attempt) ? attempt : 0
  if (incomingAttempt > prev.settledAttempt) return false
  if (idem && prev.idempotencyKey !== idem && incomingAttempt === prev.settledAttempt) return false
  return true
}

function mergeWatermark(
  prev: SettledDispatchWatermark | undefined,
  attempt: number | undefined,
  idem: string | undefined,
  terminal: boolean,
): SettledDispatchWatermark {
  const incomingAttempt = typeof attempt === 'number' && Number.isFinite(attempt) ? attempt : 0
  return {
    settledAttempt: Math.max(prev?.settledAttempt ?? 0, incomingAttempt),
    idempotencyKey: idem ?? prev?.idempotencyKey,
    terminal: Boolean(prev?.terminal || terminal),
  }
}

function mergeReplayRequest(
  prev: PendingReplayRequest | undefined,
  next: PendingReplayRequest,
): PendingReplayRequest {
  if (!prev) return next
  const prevAttempt = typeof prev.attempt === 'number' && Number.isFinite(prev.attempt) ? prev.attempt : 0
  const nextAttempt = typeof next.attempt === 'number' && Number.isFinite(next.attempt) ? next.attempt : 0
  const attempt = Math.max(prevAttempt, nextAttempt) || next.attempt || prev.attempt
  const terminal = prev.terminal || next.terminal
  const idem = nextAttempt >= prevAttempt ? (next.idem ?? prev.idem) : (prev.idem ?? next.idem)
  return {
    opts: {
      ...(prev.opts ?? {}),
      ...(next.opts ?? {}),
      ...(terminal ? { terminal: true } : {}),
    },
    idem,
    attempt,
    terminal,
  }
}

export function clearPendingDispatchForSocket(
  ctx: SocketCoreCtx,
  sessId: string,
  clientMessageId: string,
  opts?: DeletePendingDispatchOptions,
): boolean {
  const index = ctx.offlineQueue.findIndex(
    (item) => item.sessId === sessId && item.msgId === clientMessageId,
  )
  const queued = index >= 0 ? ctx.offlineQueue[index] : undefined
  const keepNewerQueued =
    queued !== undefined &&
    !queued._steerPendingKey &&
    shouldKeepNewerQueuedDispatchRetry(queued.payload.idempotencyKey, opts)
  if (keepNewerQueued) {
    const ackAttempt =
      typeof opts?.attempt === 'number' ? opts.attempt : parseDispatchAttempt(opts?.idempotencyKey)
    void ctx.deps
      .deletePendingDispatch?.(sessId, clientMessageId, { ...opts, attempt: ackAttempt })
      ?.catch(() => undefined)
    return false
  }
  const removed = index >= 0 ? ctx.offlineQueue.splice(index, 1)[0] : undefined
  if (removed) {
    clearDispatchTimersForItem(ctx, removed.sessId, removed.msgId)
    removed._persistEpoch = (removed._persistEpoch ?? 0) + 1
    removed._persistAuthorized = undefined
    removed._admissionWatchAttempt = 0
    ctx.maybePromoteToConnected()
  }
  const messages = ctx.sessions.get(sessId)?.messages
  const user = messages && historyUserRow(messages, clientMessageId)
  const idem = opts?.idempotencyKey ?? removed?.payload.idempotencyKey
  const attempt = opts?.attempt ?? (idem ? parseDispatchAttempt(idem) : user?._sendAttempt)
  if (!removed && !opts && attempt === undefined) return false

  const deletePending = ctx.deps.deletePendingDispatch
  if (deletePending) {
    const states = settlementStateMapFor(ctx, sessId)
    const stateKey = `${sessId}\0${clientMessageId}`
    let state = states.get(stateKey)
    if (!state) {
      state = {}
      states.set(stateKey, state)
    }
    const terminal = Boolean(opts?.terminal)
    if (!removed && isWatermarkCovered(state.committed, attempt, idem, terminal)) {
      return false
    }
    if (!removed && state.inflight && isWatermarkCovered(state.inflight.watermark, attempt, idem, terminal)) {
      state.inflight.coalesced = mergeReplayRequest(state.inflight.coalesced, {
        opts,
        idem,
        attempt,
        terminal,
      })
      return false
    }

    const launchDelete = (req: PendingReplayRequest, allowReplayOnFailure: boolean): void => {
      const base = state!.inflight?.watermark ?? state!.committed
      const inflightEntry: NonNullable<DispatchSettlementState['inflight']> = {
        watermark: mergeWatermark(base, req.attempt, req.idem, req.terminal),
      }
      state!.inflight = inflightEntry
      const promise = deletePending(sessId, clientMessageId, {
        ...req.opts,
        idempotencyKey: req.idem,
        attempt: req.attempt,
      })
      if (!promise) {
        state!.committed = mergeWatermark(
          state!.committed,
          inflightEntry.watermark.settledAttempt,
          inflightEntry.watermark.idempotencyKey,
          inflightEntry.watermark.terminal,
        )
        if (state!.inflight === inflightEntry) state!.inflight = undefined
        return
      }
      void promise.then(
        () => {
          state!.committed = mergeWatermark(
            state!.committed,
            inflightEntry.watermark.settledAttempt,
            inflightEntry.watermark.idempotencyKey,
            inflightEntry.watermark.terminal,
          )
          if (state!.inflight === inflightEntry) {
            state!.inflight = undefined
          }
        },
        () => {
          if (state!.inflight === inflightEntry) {
            const coalesced = inflightEntry.coalesced
            state!.inflight = undefined
            if (allowReplayOnFailure && coalesced) {
              launchDelete(coalesced, false)
            }
          }
        },
      )
    }

    launchDelete({ opts, idem, attempt, terminal }, true)
  }
  if (removed) ctx.deps.persistSession?.(sessId)
  return Boolean(removed)
}

export function confirmDispatchAdmissionForSocket(
  ctx: SocketCoreCtx,
  sessId: string,
  clientMessageId: string,
  accepted = true,
  ackIdempotencyKey?: string,
): boolean {
  const sess = ctx.sessions.get(sessId)
  if (!sess) return false
  if (shouldIgnoreStaleTurnAck(ctx, sessId, clientMessageId, ackIdempotencyKey)) {
    ctx.clearPendingDispatch(sessId, clientMessageId, { idempotencyKey: ackIdempotencyKey })
    return false
  }
  const pending = ctx.offlineQueue.find(
    (item) => item.sessId === sessId && item.msgId === clientMessageId,
  )
  const systemCallback =
    !sess._sendingInFlight && isSystemCallbackClientMessageId(clientMessageId)
  const ownsTurn =
    sess._activeClientMessageId === clientMessageId || pending !== undefined || systemCallback
  if (!ownsTurn) return false
  if (sess._stopSettlement?.clientMessageId === clientMessageId) return true
  if (sess._deferredTerminalErrorClientMessageId === clientMessageId) return true

  let changed = pending !== undefined || ctx.dispatchSlots.get(sessId) !== clientMessageId
  ctx.clearPendingDispatch(
    sessId,
    clientMessageId,
    ackIdempotencyKey ? { idempotencyKey: ackIdempotencyKey } : undefined,
  )
  ctx.dispatchSlots.set(sessId, clientMessageId)
  const user = sess.messages.find(
    (message) => message.role === 'user' && message.id === clientMessageId,
  )
  changed = confirmDispatchDelivery(sess, clientMessageId, accepted) || changed
  if (
    user?._routing?.modelSwitchId &&
    sess._preparedModelSwitch?.id === user._routing.modelSwitchId
  ) {
    sess._preparedModelSwitch = undefined
    changed = true
  }
  if (!sess._sendingInFlight) {
    changed = true
    ctx.beginTurn(sess, clientMessageId, pending?.payload.agentId)
  }
  ctx.clearTransientNotice(sess.id)
  if (changed) ctx.scheduleNotify()
  return true
}

export function finishDispatchForSocket(
  ctx: SocketCoreCtx,
  sessId: string,
  clientMessageId: string | undefined,
  ackIdempotencyKey?: string,
): void {
  if (!clientMessageId) return
  if (shouldIgnoreStaleTurnAck(ctx, sessId, clientMessageId, ackIdempotencyKey)) {
    ctx.clearPendingDispatch(sessId, clientMessageId, { idempotencyKey: ackIdempotencyKey })
    return
  }
  ctx.clearPendingDispatch(
    sessId,
    clientMessageId,
    ackIdempotencyKey ? { idempotencyKey: ackIdempotencyKey } : undefined,
  )
  if (ctx.dispatchSlots.get(sessId) === clientMessageId) ctx.dispatchSlots.delete(sessId)
  ctx.kickDispatchPump()
}

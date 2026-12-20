import { yieldingToRuntime } from './runtimeYield'
import { parseDispatchAttempt } from '../dispatchClaimPolicy'
import { type ChatMessage, clearTurnTiming, mintMsgId, replaceMessageSlice } from '../model'
import { DISPATCH_PERSIST_TIMEOUT_MS } from '../pure'
import {
  armDispatchAdmissionWatchdog,
  armDispatchPersistWatchdog,
  clearDispatchPersistTimer,
  clearDispatchTimersForItem,
} from '../socket/dispatchWatchdog'
import { canBypassSameModelSwitchAuthorization } from '../socket/pureHelpers'
import { syncSessionTurnPhase } from '../turnLifecycle'
import {
  authorizeQueuedModelSwitch,
  commitAuthorizedModelSwitchDispatch,
} from './modelSwitchCostDispatch'
import type { OfflineItem, SocketCoreCtx } from './types'

export function tryEnqueueOfflineItem(ctx: SocketCoreCtx, item: OfflineItem): boolean {
  const existing = ctx.offlineQueue.find(
    (candidate) => candidate.sessId === item.sessId && candidate.msgId === item.msgId,
  )
  if (existing) {
    if (
      parseDispatchAttempt(item.payload.idempotencyKey) >
      parseDispatchAttempt(existing.payload.idempotencyKey)
    ) {
      clearDispatchTimersForItem(ctx, existing.sessId, existing.msgId)
      existing.payload = item.payload
      existing.enqueuedAt = item.enqueuedAt
      existing.state = 'queued'
      existing.localTabOrigin = false
      existing._dispatchClaimToken = undefined
      existing._steerPendingKey = item._steerPendingKey
      existing._persistEpoch = (existing._persistEpoch ?? 0) + 1
      existing._persistingSince = undefined
      existing._persistAuthorized = undefined
      existing._admissionWatchAttempt = 0
      if (ctx.dispatchSlots.get(item.sessId) === item.msgId) {
        ctx.dispatchSlots.delete(item.sessId)
      }
      ctx.offlineQueue.sort((a, b) => a.enqueuedAt - b.enqueuedAt)
    }
    return true
  }
  ctx.offlineQueue.push(item)
  ctx.offlineQueue.sort((a, b) => a.enqueuedAt - b.enqueuedAt)
  const sess = ctx.sessions.get(item.sessId)
  if (sess) {
    syncSessionTurnPhase(sess, {
      type: 'enqueue',
      clientMessageId: item.msgId,
      enqueuedAt: item.enqueuedAt,
    })
  }
  return true
}

export function resetUnadmittedDispatchesForReplayInSocket(ctx: SocketCoreCtx): void {
  const touched = new Set<string>()
  const now = Date.now()
  for (const item of ctx.offlineQueue) {
    if (item.state === 'persisting') {
      const persistingSince = item._persistingSince
      if (
        typeof persistingSince === 'number' &&
        now - persistingSince < DISPATCH_PERSIST_TIMEOUT_MS
      ) {
        continue
      }
      clearDispatchTimersForItem(ctx, item.sessId, item.msgId)
      item._persistEpoch = (item._persistEpoch ?? 0) + 1
      item._persistingSince = undefined
      item._persistAuthorized = undefined
      item._admissionWatchAttempt = 0
      item.state = 'queued'
      touched.add(item.sessId)
      continue
    }
    if (item.state !== 'awaiting_admission') continue
    clearDispatchTimersForItem(ctx, item.sessId, item.msgId)
    item._admissionWatchAttempt = 0
    item.state = 'queued'
    touched.add(item.sessId)
    const sess = ctx.sessions.get(item.sessId)
    if (sess?._activeClientMessageId === item.msgId) {
      sess._sendingInFlight = false
      sess._activeClientMessageId = undefined
      clearTurnTiming(sess)
      syncSessionTurnPhase(sess, {
        type: 'enqueue',
        clientMessageId: item.msgId,
        enqueuedAt: item.enqueuedAt,
      })
    }
  }
  if (touched.size === 0) return
  for (const sessId of touched) ctx.deps.persistSession?.(sessId)
  ctx.scheduleNotify()
}

function setUserRowStatus(
  ctx: SocketCoreCtx,
  item: OfflineItem,
  status: 'queued' | 'sending',
  currentRow?: ChatMessage,
): void {
  const sess = ctx.sessions.get(item.sessId)
  const user = currentRow ?? sess?.messages.find(
    (message) => message.role === 'user' && message.id === item.msgId,
  )
  if (!sess || !user || user.status === status) return
  replaceMessageSlice(sess, user, (prev) => ({ ...prev, status }))
  ctx.scheduleNotify()
}

function sendPersistedDispatchItem(
  ctx: SocketCoreCtx,
  item: OfflineItem,
  expectedEpoch?: number,
): void {
  if (!ctx.offlineQueue.includes(item) || item.state !== 'persisting') return
  if (expectedEpoch !== undefined && item._persistEpoch !== expectedEpoch) return
  clearDispatchPersistTimer(ctx, item.sessId, item.msgId)
  item._persistingSince = undefined
  item._persistAuthorized = undefined
  // The bridge can claim the idle boundary during an async IDB write.
  const transportReady = Boolean(ctx.ws && ctx.ws.readyState === 1 && ctx.relayReady && !yieldingToRuntime(ctx))
  if (
    !transportReady ||
    ctx.dispatchSlots.get(item.sessId) !== item.msgId ||
    !ctx.safeWsSend(JSON.stringify(item.payload))
  ) {
    item.state = 'queued'
    setUserRowStatus(ctx, item, 'queued')
    return
  }
  item.state = 'awaiting_admission'
  item._admissionWatchAttempt = 0
  armDispatchAdmissionWatchdog(ctx, item)
  const sess = ctx.sessions.get(item.sessId)
  if (!sess) return
  sess._activeClientMessageId = item.msgId
  sess._activeAgentId =
    typeof item.payload.agentId === 'string' && item.payload.agentId
      ? item.payload.agentId
      : sess.agentId
  if (!sess._sendingInFlight) {
    sess._sendingInFlight = true
    sess._turnStartedAt = Date.now()
    sess._streamingAssistant = null
    sess._streamingThinking = null
  }
  syncSessionTurnPhase(sess, {
    type: 'await_admission',
    clientMessageId: item.msgId,
    enqueuedAt: item.enqueuedAt,
  })
  ctx.clearTransientNotice(sess.id)
  ctx.scheduleNotify()
  ctx.deps.persistSession?.(sess.id)
}

function revertCrossTabConflictedDispatch(
  ctx: SocketCoreCtx,
  item: OfflineItem,
  outcome:
    | { status: 'conflict_settled' }
    | { status: 'conflict_other_channel'; steerPendingKey?: string },
): void {
  clearDispatchTimersForItem(ctx, item.sessId, item.msgId)
  item._persistEpoch = (item._persistEpoch ?? 0) + 1
  item._persistingSince = undefined
  item._persistAuthorized = undefined
  if (ctx.dispatchSlots.get(item.sessId) === item.msgId) {
    ctx.dispatchSlots.delete(item.sessId)
  }
  item._overrideSteerHold = undefined
  const sess = ctx.sessions.get(item.sessId)
  if (outcome.status === 'conflict_settled') {
    const idx = ctx.offlineQueue.indexOf(item)
    if (idx >= 0) ctx.offlineQueue.splice(idx, 1)
    if (sess) sess.messages = sess.messages.filter((m) => m.id !== item.msgId)
    ctx.maybePromoteToConnected()
    ctx.scheduleNotify()
    return
  }
  item.state = 'queued'
  if (outcome.steerPendingKey) {
    item._steerPendingKey = outcome.steerPendingKey
    const user = sess?.messages.find((m) => m.role === 'user' && m.id === item.msgId)
    if (user) user._steerPendingKey = outcome.steerPendingKey
    if (sess) sess._dispatchPaused = true
  }
  setUserRowStatus(ctx, item, 'queued')
  ctx.maybePromoteToConnected()
  ctx.scheduleNotify()
}

function applyClaimedDispatchPayload(
  ctx: SocketCoreCtx,
  item: OfflineItem,
  outcome: { payload?: OfflineItem['payload']; enqueuedAt?: number },
): void {
  if (outcome.payload) {
    item.payload = outcome.payload
    const user = ctx.sessions
      .get(item.sessId)
      ?.messages.find((m) => m.role === 'user' && m.id === item.msgId)
    if (user) {
      user._sendAttempt = parseDispatchAttempt(outcome.payload.idempotencyKey)
    }
  }
  if (typeof outcome.enqueuedAt === 'number') {
    item.enqueuedAt = outcome.enqueuedAt
  }
}

export function hasSessionSteerHold(ctx: SocketCoreCtx, sessId: string): boolean {
  for (const claimed of ctx.claimedSteerDispatches.values()) {
    if (claimed.sessId === sessId) return true
  }
  return ctx.offlineQueue.some(
    (item) => item.sessId === sessId && item.state === 'queued' && Boolean(item._steerPendingKey),
  )
}

function handleClaimDispatchRejection(
  ctx: SocketCoreCtx,
  item: OfflineItem,
  expectedEpoch?: number,
): void {
  if (!ctx.offlineQueue.includes(item) || item.state !== 'persisting') return
  if (expectedEpoch !== undefined && item._persistEpoch !== expectedEpoch) return
  clearDispatchPersistTimer(ctx, item.sessId, item.msgId)
  const sess = ctx.sessions.get(item.sessId)
  if (sess) sess._liveJournalDegraded = true
  ctx.scheduleDegradedJournalRetry(item.sessId)
  const canDegradeOnline =
    item.localTabOrigin === true &&
    !item._steerPendingKey &&
    !hasSessionSteerHold(ctx, item.sessId)
  if (canDegradeOnline) {
    item.localTabOrigin = false
    item._overrideSteerHold = undefined
    sendPersistedDispatchItem(ctx, item, expectedEpoch)
    return
  }
  if (ctx.dispatchSlots.get(item.sessId) === item.msgId) {
    ctx.dispatchSlots.delete(item.sessId)
  }
  item._overrideSteerHold = undefined
  item._persistingSince = undefined
  item._persistAuthorized = undefined
  item.state = 'queued'
  setUserRowStatus(ctx, item, 'queued')
  ctx.maybePromoteToConnected()
  ctx.scheduleNotify()
}

function handlePersistWatchdogTimeout(ctx: SocketCoreCtx, item: OfflineItem, epoch: number): void {
  if (
    !ctx.offlineQueue.includes(item) ||
    item.state !== 'persisting' ||
    item._persistEpoch !== epoch
  ) {
    return
  }
  const nextEpoch = epoch + 1
  item._persistEpoch = nextEpoch
  if (item._persistAuthorized === true) {
    handleClaimDispatchRejection(ctx, item, nextEpoch)
    return
  }
  item._persistingSince = undefined
  item._persistAuthorized = undefined
  item.state = 'queued'
  if (ctx.dispatchSlots.get(item.sessId) === item.msgId) {
    ctx.dispatchSlots.delete(item.sessId)
  }
  setUserRowStatus(ctx, item, 'queued')
  ctx.setTransientNotice(item.sessId, '费用信息暂不可用，消息已保留，恢复连接后重试')
  ctx.maybePromoteToConnected()
  ctx.scheduleNotify()
}

function persistAuthorizedDispatchItem(
  ctx: SocketCoreCtx,
  item: OfflineItem,
  persistEpoch: number,
): void {
  if (
    !ctx.offlineQueue.includes(item) ||
    item.state !== 'persisting' ||
    item._persistEpoch !== persistEpoch
  ) {
    return
  }
  item._persistAuthorized = true
  if (ctx.deps.claimPendingDispatch) {
    const claimToken =
      item._dispatchClaimToken ?? (item._dispatchClaimToken = `chat:${mintMsgId()}`)
    void ctx.deps
      .claimPendingDispatch(
        item.sessId,
        { msgId: item.msgId, payload: item.payload, enqueuedAt: item.enqueuedAt },
        {
          channel: 'chat',
          claimToken,
          overrideAmbiguousSteer: item._overrideSteerHold === true,
        },
      )
      .then(
        (outcome) => {
          if (
            !ctx.offlineQueue.includes(item) ||
            item.state !== 'persisting' ||
            item._persistEpoch !== persistEpoch
          ) {
            return
          }
          if (outcome.status !== 'acquired') {
            revertCrossTabConflictedDispatch(ctx, item, outcome)
            return
          }
          applyClaimedDispatchPayload(ctx, item, outcome)
          item.localTabOrigin = false
          item._overrideSteerHold = undefined
          sendPersistedDispatchItem(ctx, item, persistEpoch)
        },
        () => {
          handleClaimDispatchRejection(ctx, item, persistEpoch)
        },
      )
    return
  }
  commitAuthorizedModelSwitchDispatch(
    item,
    ctx.offlineQueue,
    () =>
      ctx.deps.persistPendingDispatch?.(item.sessId, {
        msgId: item.msgId,
        payload: item.payload,
        enqueuedAt: item.enqueuedAt,
      }),
    () => {
      if (item._persistEpoch !== persistEpoch) return
      item._overrideSteerHold = undefined
      sendPersistedDispatchItem(ctx, item, persistEpoch)
    },
    () => {
      if (
        !ctx.offlineQueue.includes(item) ||
        item.state !== 'persisting' ||
        item._persistEpoch !== persistEpoch
      ) {
        return
      }
      item._overrideSteerHold = undefined
      sendPersistedDispatchItem(ctx, item, persistEpoch)
    },
  )
}

export function collectTransportPendingOfflineSummary(ctx: SocketCoreCtx): {
  count: number
  sessionIds: ReadonlySet<string>
} {
  let count = 0
  const sessionIds = new Set<string>()
  const countedQueuedSessionIds = new Set<string>()
  for (const item of ctx.offlineQueue) {
    if (item.state === 'persisting' || item.state === 'awaiting_admission') {
      count += 1
      sessionIds.add(item.sessId)
      continue
    }
    if (item.state !== 'queued' || item._steerPendingKey) continue
    if (countedQueuedSessionIds.has(item.sessId)) continue
    const sess = ctx.sessions.get(item.sessId)
    if (!sess || sess._dispatchPaused || hasSessionSteerHold(ctx, item.sessId)) continue
    const user = sess.messages.find((m) => m.role === 'user' && m.id === item.msgId)
    if (user?._steerPendingKey || user?._steerClaimed) continue
    const slot = ctx.dispatchSlots.get(item.sessId)
    if (slot !== undefined && slot !== item.msgId) continue
    if (sess._sendingInFlight && sess._activeClientMessageId !== item.msgId) continue
    countedQueuedSessionIds.add(item.sessId)
    sessionIds.add(item.sessId)
    count += 1
  }
  return { count, sessionIds }
}

export function countTransportPendingOfflineItems(ctx: SocketCoreCtx): number {
  return collectTransportPendingOfflineSummary(ctx).count
}

export function pumpPendingDispatchesFlow(ctx: SocketCoreCtx): void {
  if (!ctx.ws || ctx.ws.readyState !== 1 || !ctx.relayReady || yieldingToRuntime(ctx)) return
  for (const item of ctx.offlineQueue) {
    if (item.state !== 'queued' || item._steerPendingKey) continue
    const sess = ctx.sessions.get(item.sessId)
    if (!sess || sess._dispatchPaused || hasSessionSteerHold(ctx, item.sessId)) continue
    const user = sess.messages.find((m) => m.role === 'user' && m.id === item.msgId)
    if (user?._steerPendingKey || user?._steerClaimed) continue
    const slot = ctx.dispatchSlots.get(item.sessId)
    if (slot !== undefined && slot !== item.msgId) continue
    if (sess._sendingInFlight && sess._activeClientMessageId !== item.msgId) continue
    ctx.dispatchSlots.set(item.sessId, item.msgId)
    const persistEpoch = (item._persistEpoch ?? 0) + 1
    item._persistEpoch = persistEpoch
    item._persistingSince = Date.now()
    item._persistAuthorized = false
    item.state = 'persisting'
    setUserRowStatus(ctx, item, 'sending', user)
    armDispatchPersistWatchdog(ctx, item, persistEpoch, (timedOut, ep) =>
      handlePersistWatchdogTimeout(ctx, timedOut, ep),
    )
    const canBypassQueuedAuth =
      (item.skipSwitchAuth === true &&
        !sess._dispatchPaused &&
        !sess._preparedModelSwitch &&
        !sess._agentSwitchedAt &&
        (!sess._selectedModelId || sess._selectedModelId === item.payload.model)) ||
      canBypassSameModelSwitchAuthorization(sess, {
        model: item.payload.model,
        agentId: item.payload.agentId,
        teamMode: item.payload.teamMode,
        swarmMode: item.payload.swarmMode,
        collabMode: item.payload.collabMode,
        advisorModel: item.payload.advisorModel,
        contextTier: item.payload.contextTier,
        serviceTier: item.payload.serviceTier,
        modelSwitchId: item.payload.modelSwitchId,
        modelSwitchConsent: item.payload.modelSwitchConsent,
        excludeMsgId: item.msgId,
      })
    if (
      ctx.deps.authorizeSwitch &&
      item.payload.model &&
      !item.payload.content.imageEdit &&
      !canBypassQueuedAuth
    ) {
      void authorizeQueuedModelSwitch(item, ctx.deps.authorizeSwitch, {
        queue: ctx.offlineQueue,
        slots: ctx.dispatchSlots,
        sessions: ctx.sessions,
        clear: (sid, id) => ctx.clearPendingDispatch(sid, id),
        notice: (sid, text, meta) => ctx.setTransientNotice(sid, text, meta),
        persist: ctx.deps.persistSession,
        notify: () => ctx.scheduleNotify(),
        formatError: ctx.host?.formatSwitchAuthError,
      }).then((ok) => {
        if (item._persistEpoch !== persistEpoch) return
        if (!ok) {
          clearDispatchPersistTimer(ctx, item.sessId, item.msgId)
          item._persistAuthorized = undefined
          return
        }
        persistAuthorizedDispatchItem(ctx, item, persistEpoch)
      })
    } else {
      persistAuthorizedDispatchItem(ctx, item, persistEpoch)
    }
  }
}

export function kickDispatchPumpFlow(ctx: SocketCoreCtx): void {
  if (ctx.dispatchPumpScheduled) return
  ctx.dispatchPumpScheduled = true
  try {
    pumpPendingDispatchesFlow(ctx)
  } finally {
    ctx.dispatchPumpScheduled = false
  }
}

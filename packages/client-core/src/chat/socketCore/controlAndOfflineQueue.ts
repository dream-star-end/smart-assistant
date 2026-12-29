import { onSocketFailure, syncSessionInBackground } from '../socket/asyncFailure'
import type { StoredPendingControl } from '../../persist'
import {
  type PendingControlItem,
  applyControlReceipt,
  persistControlWithFallback,
} from '../controlReceipts'
import type { OutboundControlReceiptWire } from '../frames'
import { type ChatMessage, type ChatSession, mintMsgId, resetReplyTracker } from '../model'
import { rememberSettledPermissionRequestId } from '../reducer'
import { stableControlId } from '../socket/pureHelpers'
import type { OfflineItem, PendingRecoveryErrorEntry, SocketCoreCtx } from './types'

export {
  collectTransportPendingOfflineSummary,
  countTransportPendingOfflineItems,
  hasSessionSteerHold,
  kickDispatchPumpFlow,
  pumpPendingDispatchesFlow,
  resetUnadmittedDispatchesForReplayInSocket,
  tryEnqueueOfflineItem,
} from './offlineDispatchQueue'

export function persistControlItem(ctx: SocketCoreCtx, item: PendingControlItem): void {
  persistControlWithFallback(item, {
    queue: ctx.controlQueue,
    sessions: ctx.sessions,
    timers: ctx.controlPersistRetryTimers,
    persist: ctx.deps.persistPendingControl,
    pump: () => ctx.kickControlPump(),
    retry: (next) => persistControlItem(ctx, next),
    notify: () => ctx.scheduleNotify(),
  })
}

export function enqueueControlItem(
  ctx: SocketCoreCtx,
  item: PendingControlItem,
  alreadyPersisted = false,
): void {
  if (ctx.controlQueue.some((candidate) => candidate.controlId === item.controlId)) return
  ctx.controlQueue.push(item)
  ctx.controlQueue.sort((a, b) => a.enqueuedAt - b.enqueuedAt)
  if (alreadyPersisted) {
    item.status = 'queued'
    ctx.kickControlPump()
    return
  }
  persistControlItem(ctx, item)
}

export function resetControlsForReplayInSocket(ctx: SocketCoreCtx): void {
  for (const item of ctx.controlQueue) {
    if (item.status === 'awaiting_receipt' || item.status === 'persisted') {
      item.status = 'queued'
    }
  }
}

export function kickControlPumpFlow(ctx: SocketCoreCtx): void {
  if (ctx.controlPumpScheduled) return
  ctx.controlPumpScheduled = true
  try {
    if (!ctx.ws || ctx.ws.readyState !== 1 || !ctx.relayReady) return
    for (let index = 0; index < ctx.controlQueue.length; index += 1) {
      const item = ctx.controlQueue[index]!
      if (item.status !== 'queued') continue
      const blockedByEarlier = ctx.controlQueue
        .slice(0, index)
        .some(
          (earlier) =>
            earlier.sessId === item.sessId &&
            (earlier.status === 'persisting' || earlier.status === 'waiting_persist'),
        )
      if (blockedByEarlier) continue
      item.attempt += 1
      if (!ctx.safeWsSend(JSON.stringify(item.payload))) {
        item.attempt -= 1
        break
      }
      item.status = 'awaiting_receipt'
      const sess = ctx.sessions.get(item.sessId)
      if (sess?._stopSettlement?.controlId === item.controlId) {
        sess._stopSettlement.phase = 'awaiting_receipt'
        sess._recoveryStatus = { kind: 'stopping', attempt: item.attempt }
      }
    }
    ctx.scheduleNotify()
  } finally {
    ctx.controlPumpScheduled = false
  }
}

export function settleControlItem(
  ctx: SocketCoreCtx,
  controlId: string,
  status: 'applied' | 'terminal',
): void {
  const index = ctx.controlQueue.findIndex((item) => item.controlId === controlId)
  if (index < 0) return
  const [item] = ctx.controlQueue.splice(index, 1)
  if (!item) return
  const retryTimer = ctx.controlPersistRetryTimers.get(controlId)
  if (retryTimer) clearTimeout(retryTimer)
  ctx.controlPersistRetryTimers.delete(controlId)
  const durableClear = ctx.deps.deletePendingControl?.(item.sessId, controlId)
  void durableClear?.catch(onSocketFailure(ctx, 'clear control'))
  const sess = ctx.sessions.get(item.sessId)
  if (!sess) return
  if (item.controlKind === 'stop' && item.fenceOnly === true) {
    ctx.scheduleNotify()
    return
  }
  if (item.controlKind === 'stop') {
    ctx.finishDispatch(sess.id, item.clientMessageId)
    ctx.metaTracker.clearStopTimeout(sess.id)
    sess._stopSettlement = undefined
    ctx.clearSendingState(sess)
  } else if (item.requestId) {
    rememberSettledPermissionRequestId(sess, item.requestId)
    const permission = sess.messages.find((message) => message.requestId === item.requestId)
    if (permission) {
      // A sibling tab may have won. Cleaning up our pending control after a
      // settlement must not replace the server's decision with our proposal.
      if (!permission._resolved) {
        permission._resolved = true
        permission._behavior = item.behavior
      }
      permission._controlPending = false
    }
  }
  sess._recoveryStatus = {
    kind: item.controlKind === 'permission' ? 'resumed' : 'completed',
  }
  ctx.deps.persistSession?.(sess.id)
  ctx.scheduleNotify()
  if (status === 'applied') ctx.reconcileSession(sess.id)
}

export function applyControlReceiptFrame(
  ctx: SocketCoreCtx,
  frame: OutboundControlReceiptWire,
): void {
  applyControlReceipt(frame, {
    queue: ctx.controlQueue,
    sessions: ctx.sessions,
    settle: (id, status) => ctx.settleControl(id, status),
    persist: ctx.deps.persistSession,
    notify: () => ctx.scheduleNotify(),
    sync: ctx.deps.syncSession,
    notice: (id, text) => {
      ctx.transientNotices.set(id, { text, ts: Date.now() })
      ctx.scheduleNotify()
    },
  })
}

function stopDeferredRecoverySoftState(
  ctx: SocketCoreCtx,
  sess: ChatSession,
  deferred: PendingRecoveryErrorEntry,
): void {
  const lineageId = deferred.clientMessageId ?? sess._activeClientMessageId
  let rootId: string | undefined
  if (lineageId) {
    sess._cancelledAutomaticRecoveryIds = {
      ...(sess._cancelledAutomaticRecoveryIds ?? {}),
      [lineageId]: true,
    }
    const sourceUser = sess.messages.find((m) => m.role === 'user' && m.id === lineageId)
    rootId =
      sourceUser?._automaticRecoveryRootClientMessageId ?? sourceUser?._recoveryOfClientMessageId
    if (rootId) sess._cancelledAutomaticRecoveryIds[rootId] = true
  }
  const stopAgentId = sess._activeAgentId || sess.agentId || ctx.deps.defaultAgentId || 'main'
  ctx.materializePendingRecoveryError(sess.id, 'stop_fenced')
  sess._recoveryStatus = { kind: 'completed' }
  const fenceId = rootId ?? lineageId
  if (fenceId) {
    const controlId = stableControlId('stop', `${fenceId}:recovery-fence`)
    if (!ctx.controlQueue.some((item) => item.controlId === controlId)) {
      ctx.enqueueControl({
        kind: 'control',
        sessId: sess.id,
        controlId,
        controlKind: 'stop',
        clientMessageId: fenceId,
        agentId: stopAgentId,
        fenceOnly: true,
        payload: {
          type: 'inbound.control.stop',
          controlId,
          channel: 'webchat',
          peer: { id: sess.id, kind: 'dm' },
          agentId: stopAgentId,
          clientMessageId: fenceId,
        },
        enqueuedAt: Date.now(),
        attempt: 0,
        status: 'queued',
      })
    }
  }
  ctx.deps.persistSession?.(sess.id)
  ctx.clearTransientNotice(sess.id)
  ctx.maybePromoteToConnected()
  ctx.scheduleNotify()
}

function collectStopCancelledIdsAndLineage(
  sess: ChatSession,
  pending: readonly OfflineItem[],
  activeItem: OfflineItem | undefined,
  activeUser: ChatMessage | undefined,
): Set<string> {
  const cancelIds = new Set<string>()
  if (activeItem) cancelIds.add(activeItem.msgId)
  for (const item of pending) {
    const user = sess.messages.find(
      (message) => message.role === 'user' && message.id === item.msgId,
    )
    if (user?._isAutoRetry === true || user?._automaticRecovery === true) {
      cancelIds.add(item.msgId)
    }
  }
  const cancelledLineageIds = new Set<string>()
  const addLineage = (user: ChatMessage | undefined) => {
    if (!user) return
    cancelledLineageIds.add(user.id)
    if (user._recoveryOfClientMessageId) cancelledLineageIds.add(user._recoveryOfClientMessageId)
    if (user._continuationOfClientMessageId) {
      cancelledLineageIds.add(user._continuationOfClientMessageId)
    }
  }
  addLineage(activeUser)
  for (const item of pending) {
    if (!cancelIds.has(item.msgId)) continue
    addLineage(
      sess.messages.find((message) => message.role === 'user' && message.id === item.msgId),
    )
  }
  if (cancelledLineageIds.size > 0) {
    sess._cancelledAutomaticRecoveryIds = {
      ...(sess._cancelledAutomaticRecoveryIds ?? {}),
    }
    for (const id of cancelledLineageIds) sess._cancelledAutomaticRecoveryIds[id] = true
  }
  return cancelIds
}

function enqueueServerStopControl(
  ctx: SocketCoreCtx,
  sess: ChatSession,
  activeClientMessageId: string | undefined,
  activeUser: ChatMessage | undefined,
  activeItem: OfflineItem | undefined,
): void {
  const existing = ctx.controlQueue.find(
    (item) =>
      item.controlKind === 'stop' &&
      item.sessId === sess.id &&
      item.clientMessageId === activeClientMessageId,
  )
  if (existing) return
  const validAttempt =
    Number.isSafeInteger(activeUser?._sendAttempt) && (activeUser?._sendAttempt ?? 0) > 0
  const sendAttempt = validAttempt ? activeUser!._sendAttempt! : 0
  const stopIdentity = activeClientMessageId
    ? sendAttempt > 0
      ? `${activeClientMessageId}:attempt:${sendAttempt}`
      : activeClientMessageId
    : `peer:${sess.id}:${mintMsgId()}`
  const controlId = stableControlId('stop', stopIdentity)
  const agentId =
    sess._activeAgentId ||
    activeItem?.payload.agentId ||
    sess.agentId ||
    ctx.deps.defaultAgentId ||
    'main'
  resetReplyTracker(sess)
  sess._localTeardownAt = sess._trackerResetAt
  sess._sendingInFlight = true
  sess._activeClientMessageId = activeClientMessageId
  sess._activeAgentId = agentId
  sess._stopSettlement = {
    ...(activeClientMessageId ? { clientMessageId: activeClientMessageId } : {}),
    controlId,
    phase: 'persisting',
  }
  sess._recoveryStatus = { kind: 'stopping' }
  const settlement = sess._stopSettlement
  ctx.metaTracker.armStopTimeout(sess.id, () => {
    const cur = ctx.sessions.get(sess.id)
    if (!cur || cur._stopSettlement !== settlement) return
    const idx = ctx.controlQueue.findIndex((i) => i.controlId === controlId)
    if (idx >= 0) ctx.controlQueue.splice(idx, 1)
    void ctx.deps.deletePendingControl?.(sess.id, controlId)?.catch(onSocketFailure(ctx, 'clear control'))
    if (activeClientMessageId) ctx.finishDispatch(sess.id, activeClientMessageId)
    cur._stopSettlement = undefined
    ctx.clearSendingState(cur)
    cur._recoveryStatus = { kind: 'completed' }
    ctx.deps.persistSession?.(sess.id)
    ctx.scheduleNotify()
    syncSessionInBackground(ctx, sess.id)
  })
  ctx.enqueueControl({
    kind: 'control',
    sessId: sess.id,
    controlId,
    controlKind: 'stop',
    ...(activeClientMessageId ? { clientMessageId: activeClientMessageId } : {}),
    agentId,
    payload: {
      type: 'inbound.control.stop',
      controlId,
      channel: 'webchat',
      peer: { id: sess.id, kind: 'dm' },
      agentId,
      ...(activeClientMessageId ? { clientMessageId: activeClientMessageId } : {}),
    },
    enqueuedAt: Date.now(),
    attempt: 0,
    status: 'queued',
  })
  ctx.deps.persistSession?.(sess.id)
}

function markCancelledPendingUsers(
  ctx: SocketCoreCtx,
  sess: ChatSession,
  cancelPending: readonly OfflineItem[],
): void {
  for (const item of cancelPending) {
    ctx.clearPendingDispatch(sess.id, item.msgId)
    const user = sess.messages.find((m) => m.role === 'user' && m.id === item.msgId)
    if (user && user.status !== 'sent') {
      user.status = 'error'
      user._sendCancelled = true
      user._errorDetail =
        user._isAutoRetry === true || user._automaticRecovery === true
          ? '自动重试已停止'
          : '发送已取消'
    }
  }
}

function applyStopPauseFence(
  ctx: SocketCoreCtx,
  sess: ChatSession,
  pending: readonly OfflineItem[],
  cancelIds: ReadonlySet<string>,
  activeClientMessageId: string | undefined,
): void {
  const preservedManual = pending.filter(
    (item) => !cancelIds.has(item.msgId) && item.msgId !== activeClientMessageId,
  )
  const hasSteerFence =
    preservedManual.some((item) => Boolean(item._steerPendingKey)) ||
    [...ctx.claimedSteerDispatches.values()].some((claimed) => claimed.sessId === sess.id)
  sess._dispatchPaused = preservedManual.length > 0 || hasSteerFence
  if (preservedManual.length > 0) {
    sess._dispatchPauseEpoch = (sess._dispatchPauseEpoch ?? 0) + 1
  }
}

export function stopTurnFlow(
  ctx: SocketCoreCtx,
  sessId: string,
  expectedClientMessageId?: string,
): void {
  const sess = ctx.sessions.get(sessId)
  if (!sess) return
  if (
    expectedClientMessageId !== undefined &&
    sess._activeClientMessageId !== expectedClientMessageId
  ) {
    return
  }
  const pending = ctx.offlineQueue.filter((item) => item.sessId === sessId)
  if (!sess._sendingInFlight && pending.length === 0) return

  const deferred = ctx.pendingRecoveryErrors.get(sessId)
  if (
    deferred &&
    pending.length === 0 &&
    (!sess._activeClientMessageId || sess._activeClientMessageId === deferred.clientMessageId)
  ) {
    stopDeferredRecoverySoftState(ctx, sess, deferred)
    return
  }

  const activeClientMessageId =
    sess._activeClientMessageId ?? ctx.dispatchSlots.get(sessId) ?? pending[0]?.msgId
  const activeItem = activeClientMessageId
    ? pending.find((item) => item.msgId === activeClientMessageId)
    : undefined
  const activeUser = activeClientMessageId
    ? sess.messages.find((m) => m.role === 'user' && m.id === activeClientMessageId)
    : undefined
  const cancelIds = collectStopCancelledIdsAndLineage(sess, pending, activeItem, activeUser)
  const mayHaveReachedServer = sess._sendingInFlight || activeItem?.state === 'awaiting_admission'
  const cancelPending = pending.filter(
    (item) =>
      cancelIds.has(item.msgId) && !(mayHaveReachedServer && item.msgId === activeClientMessageId),
  )
  applyStopPauseFence(ctx, sess, pending, cancelIds, activeClientMessageId)
  markCancelledPendingUsers(ctx, sess, cancelPending)

  if (mayHaveReachedServer) {
    enqueueServerStopControl(ctx, sess, activeClientMessageId, activeUser, activeItem)
  } else {
    if (activeClientMessageId) ctx.finishDispatch(sess.id, activeClientMessageId)
    ctx.dispatchSlots.delete(sess.id)
    ctx.clearSendingState(sess)
    sess._recoveryStatus = { kind: 'completed' }
  }
  ctx.clearTransientNotice(sess.id)
  ctx.maybePromoteToConnected()
  ctx.scheduleNotify()
}

export function respondPermissionFlow(
  ctx: SocketCoreCtx,
  p: {
    sessId: string
    requestId: string
    behavior: 'allow' | 'deny'
    message?: string
    updatedInput?: Record<string, unknown>
  },
): void {
  const sess = ctx.sessions.get(p.sessId)
  if (!sess) return
  const controlId = stableControlId('permission', `${p.requestId}:${p.behavior}`)
  if (ctx.controlQueue.some((item) => item.controlId === controlId)) return
  const agentId = sess.agentId || ctx.deps.defaultAgentId || 'main'
  const payload: StoredPendingControl['payload'] = {
    type: 'inbound.permission_response',
    controlId,
    channel: 'webchat',
    peer: { id: sess.id, kind: 'dm' },
    agentId,
    requestId: p.requestId,
    behavior: p.behavior,
    message: p.message || undefined,
    ...(p.updatedInput && p.behavior === 'allow' ? { updatedInput: p.updatedInput } : {}),
  }
  const msg = sess.messages.find((m) => m.requestId === p.requestId)
  if (msg) msg._controlPending = true
  sess._recoveryStatus = { kind: 'needs-confirmation' }
  ctx.enqueueControl({
    kind: 'control',
    sessId: sess.id,
    controlId,
    controlKind: 'permission',
    requestId: p.requestId,
    behavior: p.behavior,
    agentId,
    payload,
    enqueuedAt: Date.now(),
    attempt: 0,
    status: 'queued',
  })
  ctx.deps.persistSession?.(sess.id)
  ctx.scheduleNotify()
}

export function flushRepoBindForSession(ctx: SocketCoreCtx, sessId: string): void {
  const entry = ctx.pendingRepoBind.get(sessId)
  if (!entry || !ctx.ws || ctx.ws.readyState !== 1) return
  ctx.safeWsSend(
    JSON.stringify({
      type: 'inbound.control.session_repo_bind',
      sessionId: sessId,
      selectionVersion: entry.version,
      peer: { id: sessId, kind: 'dm' },
      agentId: entry.agentId,
      channel: 'webchat',
    }),
  )
}

export function flushAllRepoBindsOnSocket(ctx: SocketCoreCtx): void {
  if (!ctx.ws || ctx.ws.readyState !== 1) return
  for (const sessId of ctx.pendingRepoBind.keys()) flushRepoBindForSession(ctx, sessId)
}

export function maybeClearPendingRepoBindOnSocket(
  ctx: SocketCoreCtx,
  sessId: string | undefined,
  version: number | undefined,
): void {
  if (!sessId) return
  const entry = ctx.pendingRepoBind.get(sessId)
  if (entry && typeof version === 'number' && version >= entry.version) {
    ctx.pendingRepoBind.delete(sessId)
  }
}

export function sendRepoBindControl(
  ctx: SocketCoreCtx,
  sessId: string,
  agentId: string,
  version: number,
): void {
  if (!sessId) return
  ctx.pendingRepoBind.set(sessId, { agentId, version })
  ctx.ensureSession(sessId, agentId)
  if (ctx.ws && ctx.ws.readyState === 1) ctx.sendHelloFrame(false)
  flushRepoBindForSession(ctx, sessId)
}

export function sendRepoUnbindControl(ctx: SocketCoreCtx, sessId: string, version: number): void {
  if (!sessId) return
  ctx.pendingRepoBind.delete(sessId)
  ctx.safeWsSend(
    JSON.stringify({
      type: 'inbound.control.session_repo_unbind',
      sessionId: sessId,
      selectionVersion: version,
    }),
  )
}

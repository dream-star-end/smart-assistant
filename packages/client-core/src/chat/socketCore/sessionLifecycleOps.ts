import { isClientMessageId } from '@openclaude/protocol/framesTypes'
import {
  type StoredSession,
  mergeTimelineHistoryPage,
  reconcileLateDelegateAgentGroups,
  reconcileTimelineBashTailAuxiliaries,
} from '../../persist'
import type { PermissionPromptSnapshotPayload } from '../../types'
import { applyAutomaticRecoverySnapshot } from '../automaticRecoverySnapshot'
import { reconcileOrphanControlPending } from '../controlReceipts'
import {
  type ChatMessage,
  type ChatSession,
  clearTurnTiming,
  freezeMessagesInDev,
  rebuildIndexes,
  resetReplyTracker,
} from '../model'
import { applyPermissionSnapshot, type DeferredTerminalErrorPaint } from '../reducer'
import { isStaleRemoteSession } from '../sessionPersistencePolicy'
import { stashProblemCardSourceCodeInSocket } from '../socket/problemCardAndDeferredError'
import {
  finalizeServerMessagesTail,
  mergeServerHistoryPreliminary,
} from '../socket/serverHistoryMerge'
import {
  buildStoredSessionPostDecisionFields,
  buildStoredSessionPreDecisionFields,
  loadStoredSessionIntoSocket,
  prepareMessagesForStoredSession,
} from '../socket/sessionPersistence'
import { isTurnPhaseInFlight, syncSessionTurnPhase } from '../turnLifecycle'
import { adoptPendingAutomaticRecoveryFromHistory } from './recoveryController'
import {
  type ClearSendingOptions,
  RECOVERY_DECISION_GRACE_MS,
  type ServerMessagesArchive,
  type SocketCoreCtx,
} from './types'

export function syncPublishedSessionsMap(
  sessions: ReadonlyMap<string, ChatSession>,
  publishedSessions: Map<string, ChatSession>,
): void {
  for (const id of publishedSessions.keys()) {
    if (!sessions.has(id)) publishedSessions.delete(id)
  }
  for (const [id, sess] of sessions) {
    if (!Object.isFrozen(sess.messages)) {
      sess.messages = freezeMessagesInDev(sess.messages)
    }
    const prev = publishedSessions.get(id)
    if (
      prev &&
      prev.messages === sess.messages &&
      prev.title === sess.title &&
      prev.agentId === sess.agentId &&
      prev._sendingInFlight === sess._sendingInFlight &&
      prev._turnPhase === sess._turnPhase &&
      prev._selectedModelId === sess._selectedModelId &&
      prev._turnStatus === sess._turnStatus &&
      prev._turnStatusSince === sess._turnStatusSince &&
      prev._turnProgressHint === sess._turnProgressHint &&
      prev._recoveryStatus === sess._recoveryStatus &&
      prev._automaticRetryStatus === sess._automaticRetryStatus &&
      prev._stopSettlement === sess._stopSettlement &&
      prev._liveTurnUsage === sess._liveTurnUsage &&
      prev._contextPressure === sess._contextPressure &&
      prev.goalState === sess.goalState &&
      prev._turnCredits === sess._turnCredits &&
      prev._lastFrameAt === sess._lastFrameAt &&
      prev._turnStartedAt === sess._turnStartedAt &&
      prev._dispatchPaused === sess._dispatchPaused &&
      prev._writeEpoch === sess._writeEpoch &&
      prev.updatedAt === sess.updatedAt &&
      prev.lastAt === sess.lastAt &&
      prev._timelineHasMore === sess._timelineHasMore &&
      prev._archivedCount === sess._archivedCount &&
      prev._liveUnitsPackApplied === sess._liveUnitsPackApplied &&
      prev._compactingManual === sess._compactingManual &&
      prev._turnDetachedAt === sess._turnDetachedAt
    ) {
      continue
    }
    publishedSessions.set(id, { ...sess })
  }
}

export function beginTurnInSocket(
  sess: ChatSession,
  clientMessageId: string,
  agentId?: string,
  startedAt = Date.now(),
): void {
  if (sess._activeClientMessageId !== clientMessageId) {
    sess._turnStatus = null
    sess._turnStatusSince = sess._turnProgressHint = undefined
  }
  sess._streamingAssistant = sess._streamingThinking = sess._agentSwitchedAt = null
  sess._blockIdToMsgId = new Map()
  sess._localTeardownAt = undefined
  sess._sendingInFlight = true
  sess._activeClientMessageId = clientMessageId
  sess._activeAgentId = agentId || sess.agentId
  sess._turnStartedAt = startedAt
  sess._pendingCostCredits = '0'
  sess._lastFinaledAssistantId = null
  sess._lastFinaledAt = 0
  sess._firstThinkingFlushedTurnKey = undefined
  sess._firstTextFlushedTurnKey = undefined
  syncSessionTurnPhase(sess, { type: 'admit', clientMessageId, startedAt })
}

export function clearSendingStateInSocket(
  ctx: SocketCoreCtx,
  sess: ChatSession,
  opts: ClearSendingOptions = {},
): void {
  const prevCmid = sess._activeClientMessageId
  sess._sendingInFlight = false
  sess._activeClientMessageId = undefined
  sess._activeAgentId = undefined
  if (prevCmid) {
    syncSessionTurnPhase(sess, {
      type: 'finish',
      clientMessageId: prevCmid,
      outcome: 'completed',
      settledAt: Date.now(),
    })
  } else {
    syncSessionTurnPhase(sess, { type: 'reset' })
  }
  ctx.clearLiveJournalDegraded(sess)
  if (opts.clearTiming !== false) clearTurnTiming(sess)
  if (opts.resetTracker !== false) resetReplyTracker(sess)
  sess._localTeardownAt =
    typeof sess._trackerResetAt === 'number' ? sess._trackerResetAt : Date.now()
  if (opts.persist !== false) ctx.deps.persistSession?.(sess.id)
  ctx.kickQueuedDrainIfIdle()
  ctx.dismissStaleRestoreBanner()
}

export function deferTerminalErrorForRecoveryInSocket(
  ctx: SocketCoreCtx,
  sessId: string,
  paint: DeferredTerminalErrorPaint,
  masterOwned = ctx.masterOwnsAutomaticRecovery,
): boolean {
  if (!masterOwned && !ctx.deps.syncSession) return false
  const sess = ctx.sessions.get(sessId)
  if (!sess) return false
  const clientMessageId = paint.clientMessageId ?? sess._activeClientMessageId
  if (!isClientMessageId(clientMessageId)) return false
  if (clientMessageId.startsWith('ccb-tn-')) return false
  if (clientMessageId && sess._cancelledAutomaticRecoveryIds?.[clientMessageId] === true) {
    return false
  }
  if (clientMessageId && sess._automaticRecoveryDecisions?.[clientMessageId] === true) {
    return false
  }
  const previous = ctx.pendingRecoveryErrors.get(sessId)
  if (previous) {
    if (previous.clientMessageId === clientMessageId) {
      clearTimeout(previous.timer)
      ctx.pendingRecoveryErrors.delete(sessId)
    } else {
      ctx.materializePendingRecoveryError(sessId, 'decision_timeout')
    }
  }
  const timer = setTimeout(
    () => ctx.verifyDeferredRecovery(sessId, 'decision_timeout'),
    RECOVERY_DECISION_GRACE_MS,
  )
  ctx.pendingRecoveryErrors.set(sessId, {
    paint,
    clientMessageId,
    timer,
    decided: false,
    masterOwned,
  })
  syncSessionTurnPhase(sess, {
    type: 'defer_recovery',
    clientMessageId,
    graceDeadlineAt: Date.now() + RECOVERY_DECISION_GRACE_MS,
    now: Date.now(),
  })
  stashProblemCardSourceCodeInSocket(ctx, sessId, clientMessageId, paint.normalized)
  if (!masterOwned) {
    setTimeout(() => void ctx.autoRecoverTerminalTurn(sessId, clientMessageId), 0)
  }
  return true
}

export function toStoredSessionFromSocket(ctx: SocketCoreCtx, sessId: string): StoredSession | null {
  const s = ctx.sessions.get(sessId)
  if (!s) return null
  const messages = prepareMessagesForStoredSession(s.messages)
  return {
    id: s.id,
    agentId: s.agentId,
    title: s.title,
    messages,
    createdAt: s.createdAt,
    lastAt: s.lastAt,
    updatedAt: s.updatedAt,
    ...(typeof s._writeEpoch === 'number' ? { _writeEpoch: s._writeEpoch } : {}),
    ...buildStoredSessionPreDecisionFields(s),
    ...(s._automaticRecoveryDecisions
      ? { _automaticRecoveryDecisions: { ...s._automaticRecoveryDecisions } }
      : {}),
    ...buildStoredSessionPostDecisionFields(s, ctx.pendingRecoveryErrors.get(s.id)),
  }
}

export function applyRemotePersistedSessionInSocket(
  ctx: SocketCoreCtx,
  stored: StoredSession,
): boolean {
  if (!stored?.id) return false
  const local = ctx.sessions.get(stored.id)
  const incomingEpoch = typeof stored._writeEpoch === 'number' ? stored._writeEpoch : 0
  const localEpoch = typeof local?._writeEpoch === 'number' ? local._writeEpoch : 0
  if (isStaleRemoteSession(!!local, localEpoch, incomingEpoch)) {
    return false
  }
  if (local && (isTurnPhaseInFlight(local._turnPhase) || local._sendingInFlight)) {
    if (stored.title && local.title !== stored.title) local.title = stored.title
    if (stored._selectedModelId && local._selectedModelId !== stored._selectedModelId) {
      local._selectedModelId = stored._selectedModelId
    }
    if (typeof stored.updatedAt === 'number' && (local.updatedAt ?? 0) < stored.updatedAt) {
      local.updatedAt = stored.updatedAt
    }
    if (incomingEpoch > localEpoch) local._writeEpoch = incomingEpoch
    ctx.scheduleNotify()
    return true
  }
  if (!local) {
    loadStoredSessionIntoSocket(ctx, stored)
    const reloaded = ctx.sessions.get(stored.id)
    if (reloaded && incomingEpoch > 0) {
      reloaded._writeEpoch = incomingEpoch
    }
    ctx.scheduleNotify()
    return true
  }
  local.title = stored.title || local.title
  if (stored.agentId) local.agentId = stored.agentId
  local.lastAt = typeof stored.lastAt === 'number' ? stored.lastAt : local.lastAt
  if (typeof stored.updatedAt === 'number') local.updatedAt = stored.updatedAt
  if (typeof stored._selectedModelId === 'string' && stored._selectedModelId) {
    local._selectedModelId = stored._selectedModelId
  }
  if (typeof stored._maxSeq === 'number' && stored._maxSeq > (local._maxSeq ?? 0)) {
    local._maxSeq = stored._maxSeq
  }
  const localHasServerRows =
    local.messages.some(
      (m) =>
        m._source === 'server' ||
        m._timelineRecord === true ||
        m._turnTapeProcess === true ||
        m.role === 'permission' ||
        (typeof m._seq === 'number' && m._seq > 0),
    ) ||
    (local._historyRevision ?? 0) > (stored._historyRevision ?? 0) ||
    (local._maxSeq ?? 0) > (stored._maxSeq ?? 0)
  if (Array.isArray(stored.messages) && stored.messages.length > 0 && !localHasServerRows) {
    local.messages = stored.messages.slice()
    local._blockIdToMsgId = new Map()
    local._agentGroups = new Map()
    rebuildIndexes(local)
  }
  if (incomingEpoch > 0) local._writeEpoch = incomingEpoch
  ctx.scheduleNotify()
  return true
}

export function applyServerMessagesInSocket(
  ctx: SocketCoreCtx,
  sessId: string,
  agentId: string,
  rawMsgs: ChatMessage[],
  full: boolean,
  maxSeq?: number,
  archive?: ServerMessagesArchive,
): void {
  const merged = mergeServerHistoryPreliminary(
    ctx,
    sessId,
    agentId,
    rawMsgs,
    full,
    maxSeq,
    archive,
  )
  if (!merged) return
  const { session: s, acceptedMsgs: msgs, terminalTurns } = merged
  applyAutomaticRecoverySnapshot(s, msgs, archive?.automaticRecoveries, {
    defer: (paint) => ctx.deferTerminalErrorForRecovery(s.id, paint, true),
    settle: (cmid, outcome) =>
      ctx.settlePendingRecoveryError(s.id, cmid, outcome, 'decision_declined'),
  })
  finalizeServerMessagesTail(
    ctx,
    s,
    archive,
    terminalTurns,
    adoptPendingAutomaticRecoveryFromHistory,
  )
}

export function applyPermissionPromptSnapshotInSocket(
  ctx: SocketCoreCtx,
  sessId: string,
  snapshot: PermissionPromptSnapshotPayload | null | undefined,
): string[] {
  const sess = ctx.sessions.get(sessId)
  if (!sess || !snapshot) return []
  const lookupIds = applyPermissionSnapshot(sess, snapshot)
  reconcileOrphanControlPending(sess, ctx.controlQueue)
  ctx.deps.persistSession?.(sess.id)
  ctx.scheduleNotify()
  if (lookupIds.length > 0) ctx.deps.lookupPermissionPrompts?.(sess.id, lookupIds)
  return lookupIds
}

export function prependTimelinePageInSocket(
  ctx: SocketCoreCtx,
  sessId: string,
  msgs: ChatMessage[],
  loadedFrom: string,
  nextCursor: string | null,
  hasMore: boolean,
  timelineGeneration: number,
): void {
  const s = ctx.sessions.get(sessId)
  if (
    !s ||
    s._timelineGeneration !== timelineGeneration ||
    s._timelineCursor !== loadedFrom
  ) {
    return
  }
  const serial = (s._historyPageSerial ?? 0) + 1
  const pageKey = `history-page:${timelineGeneration}:${serial}`
  const page = msgs.map((message) => ({
    ...message,
    _source: 'server' as const,
    _timelineRecord: true,
    _historyPageLoadedFrom: loadedFrom,
    _historyPageKey: pageKey,
  }))
  s.messages = mergeTimelineHistoryPage(s.messages, page)
  s.messages = reconcileTimelineBashTailAuxiliaries(s.messages)
  s.messages = reconcileLateDelegateAgentGroups(s.messages)
  s._historyPageSerial = serial
  s._timelineCursor = nextCursor
  s._timelineHasMore = hasMore && typeof nextCursor === 'string' && nextCursor.length > 0
  s._blockIdToMsgId = new Map()
  s._agentGroups = new Map()
  rebuildIndexes(s)
  ctx.scheduleNotify()
}

export function switchAgentInSocket(ctx: SocketCoreCtx, sessId: string, agentId: string): void {
  const sess = ctx.sessions.get(sessId)
  if (!sess || !agentId || sess.agentId === agentId) return
  if (sess._sendingInFlight || ctx.offlineQueue.some((item) => item.sessId === sessId)) {
    ctx.stopTurn(sessId)
  }
  sess.agentId = agentId
  sess._agentSwitchedAt = Date.now()
  resetReplyTracker(sess)
  sess._localTeardownAt = sess._trackerResetAt
  ctx.clearTransientNotice(sess.id)
  ctx.scheduleNotify()
}

import { onSocketFailure, syncSessionInBackground } from '../socket/asyncFailure'
import type { LiveUnit } from '@openclaude/protocol'
import type { WebSocketLike } from '../../adapters'
import type { StoredSession } from '../../persist'
import type {
  DurableLiveFrame,
  DurableLiveFramePage,
  PermissionPromptSnapshotPayload,
} from '../../types'
import { DegradedJournalRetryTracker, type PendingControlItem } from '../controlReceipts'
import type { OutboundSessionCompactResultWire, OutboundWire } from '../frames'
import {
  type ChatMessage,
  type ChatSession,
  createSession,
  shouldApplyGoalSnapshot,
} from '../model'
import {
  type ChatStatusClass,
  type EmptyTurnDecision,
  SYNC_DEBOUNCE_MS,
  frameSeqKey,
  onopenSetInitialStatus,
} from '../pure'
import type { TransientNotice } from '../recoveryNotices'
import type {
  DeferredTerminalErrorPaint,
  FrameEffects,
  ProblemCardMaterializeCause,
} from '../reducer'
import {
  SNAPSHOT_ACK_TIMEOUT_MS,
  type SessionSnapshot,
  hasPositiveAgentFrameSeqCursor,
  reconcileSessionRelayContainer,
} from '../sessionSnapshot'
import {
  hydrateDurableLiveFrameJournalFlow,
  runDurableLiveFrameHydrationSerial,
} from '../socket/journalHydration'
import {
  applyDurableLiveFramesToSession,
  applyLiveUnitsToSession,
  clearUnpublishedTapeRetryForSession,
  prependLiveUnitsToSession,
  reconcileUnpublishedTapeRetryForSession,
  resetOwnerLocalRowsInSession,
  resyncSwarmUnitsForSession,
} from '../socket/liveUnitsHydration'
import {
  discardDeferredTerminalErrorInSocket,
  materializePendingRecoveryErrorInSocket,
  settlePendingRecoveryErrorInSocket,
  verifyDeferredRecoveryTimeout,
} from '../socket/problemCardAndDeferredError'
import { nextStreamRenderCostMs, streamNotifyWindowMs } from '../socket/pureHelpers'
import {
  computeArchiveBeforeSeq,
  prependArchivedMessagesToSession,
  resolveTimelineAuxiliaryInSession,
} from '../socket/serverHistoryMerge'
import {
  loadStoredSessionIntoSocket,
  removeSessionState,
  resetAllSessionsState,
} from '../socket/sessionPersistence'
import {
  applySessionSnapshotToSocket,
  armSnapshotWatchdogTimer,
  fetchSessionSnapshotHttp,
  sendHelloFrameOnSocket,
} from '../socket/snapshotSync'
import { SocketContextCompactManager } from '../socketContextCompact'
import { SocketMetaTracker } from '../socketMeta'
import { isTurnPhaseInFlight } from '../turnLifecycle'
import {
  cancelWsAuthRecoveryInSocket,
  notifyNetworkOfflineFlow,
  notifyNetworkOnlineFlow,
  notifyTabVisibleFlow,
  openSocketConnection,
  probeWsAliveOnSocket,
  retryConnectNowFlow,
  safeWsSendOnSocket,
  setGateReadyOnSocket,
  teardownSocketOnStop,
} from './connectionTransport'
import {
  collectTransportPendingOfflineSummary,
  countTransportPendingOfflineItems,
  enqueueControlItem,
  flushAllRepoBindsOnSocket,
  kickControlPumpFlow,
  kickDispatchPumpFlow,
  maybeClearPendingRepoBindOnSocket,
  resetControlsForReplayInSocket,
  resetUnadmittedDispatchesForReplayInSocket,
  respondPermissionFlow,
  sendRepoBindControl,
  sendRepoUnbindControl,
  settleControlItem,
  stopTurnFlow,
} from './controlAndOfflineQueue'
import { createSocketFrameEffects, dispatchOutboundFrame } from './outboundFramePump'
import {
  type SendMessageParams,
  claimQueuedMessageForSteer,
  dispatchInboundPayload,
  editQueuedMessageInSession,
  ensureGenPlaceholderRow,
  ensureServerSessionOnceFlow,
  retryUserMessageFlow,
  sendQueuedMessageNow,
  sendUserMessageFlow,
} from './outboundSendAndRetry'
import {
  autoContinueEmptyTurnFlow,
  autoRecoverTerminalTurnFlow,
  clearAutoContinueInFlightByIdem,
  continueInterruptedTurnFlow,
  dispatchTurnRecoveryMessage,
} from './recoveryController'
import {
  applyPermissionPromptSnapshotInSocket,
  applyRemotePersistedSessionInSocket,
  applyServerMessagesInSocket,
  beginTurnInSocket,
  clearSendingStateInSocket,
  deferTerminalErrorForRecoveryInSocket,
  prependTimelinePageInSocket,
  switchAgentInSocket,
  syncPublishedSessionsMap,
  toStoredSessionFromSocket,
} from './sessionLifecycleOps'
import {
  clearPendingDispatchForSocket,
  confirmDispatchAdmissionForSocket,
  finishDispatchForSocket,
} from './steerDispatchOwnership'
import {
  type ChatSnapshot,
  type ChatSocketCoreDeps,
  type ChatSocketDeps,
  type ChatSocketHostAdapter,
  type ClaimedQueuedSteer,
  type ClearSendingOptions,
  type DispatchStatus,
  type DurableFrameSeqCheckpointEntry,
  type DurableJournalCheckpoint,
  NOTIFY_FALLBACK_MS,
  type OfflineItem,
  type PendingPingState,
  type PendingRecoveryErrorEntry,
  type QueuedSteerClaimHandle,
  type ServerMessagesArchive,
  type SnapshotApplyContext,
  type SocketCoreCtx,
  type UnpublishedTapeRetryState,
} from './types'

export class ChatSocketCore implements SocketCoreCtx {
  readonly deps: ChatSocketDeps
  readonly host?: ChatSocketHostAdapter
  readonly sessions = new Map<string, ChatSession>()
  private readonly publishedSessions = new Map<string, ChatSession>()
  readonly serverSessionEnsured = new Set<string>()
  readonly serverSessionInflight = new Map<string, Promise<boolean>>()
  readonly automaticRecoveryPending = new Map<string, symbol>()

  private listeners = new Set<() => void>()
  private version = 0
  private notifyScheduled = false
  private lastNotifyAt = 0
  private notifyFrameId: number | null = null
  private notifyFallbackTimer: ReturnType<typeof setTimeout> | null = null
  private notifyThrottled = false
  pendingImmediateNotify = false
  streamRenderCostMs = 0
  private snapshot: ChatSnapshot

  ws: WebSocketLike | null = null
  statusLabel = '未连接'
  statusCls: ChatStatusClass = 'disconnected'
  provisioning = false
  private started = false
  gateReady = false
  laneReady = true

  reconnectAttempts = 0
  isBrowserOnline = true
  pendingBrowserOfflineAt = 0
  lastVisibilityReconnectAt = 0
  everOpened = false
  lastOpenAtMs = 0
  reconnectTimer: ReturnType<typeof setTimeout> | null = null
  reconnectCountdown: ReturnType<typeof setInterval> | null = null
  backoffResetTimer: ReturnType<typeof setTimeout> | null = null

  wsAuthRefreshInFlight = false
  wsAuthRetryTimer: ReturnType<typeof setTimeout> | null = null
  authEpoch = 0
  lifecycleEpoch = 0

  pingNonce = 0
  pendingPing: PendingPingState | null = null
  policyReconnectUntilMs = 0
  keepAliveTimer: ReturnType<typeof setInterval> | null = null

  readonly transientNotices = new Map<string, TransientNotice>()
  readonly firstTextPaintTraceIds = new Set<string>()
  readonly lastSyncAt = new Map<string, number>()
  readonly tapeCommitFinalTimers = new Map<string, ReturnType<typeof setTimeout>>()
  readonly durableHydrationStates = new Map<string, { buffered: OutboundWire[] }>()
  readonly durableHydrationTails = new Map<string, Promise<void>>()
  readonly authoritativeFrameSeqResetEpochBySessionKey = new Map<string, number>()
  readonly durableLiveJournalCheckpoints = new Map<string, DurableJournalCheckpoint>()
  readonly unpublishedTapeRetries = new Map<string, UnpublishedTapeRetryState>()
  readonly degradedJournalRetries = new DegradedJournalRetryTracker()
  readonly subscribedSessions = new Set<string>()
  readonly snapshotAckAt = new Map<string, number>()
  readonly wsSnapshotAt = new Map<string, number>()
  readonly helloAskedCmid = new Map<string, string>()
  readonly helloSentAt = new Map<string, { at: number; order: number }>()
  relayContainerId: number | undefined
  relayContainerBoundOrder = 0
  readonly snapshotHttpInFlight = new Set<string>()
  readonly swarmResyncInFlight = new Set<string>()
  snapshotWatchTimer: ReturnType<typeof setTimeout> | null = null
  activeSessionId: string | undefined

  reconnectInFlightSet: Set<string> | null = null
  reconnectInFlightTimer: ReturnType<typeof setTimeout> | null = null
  restoreBannerOwners: Set<string> | null = null

  offlineQueue: OfflineItem[] = []
  readonly dispatchSlots = new Map<string, string>()
  readonly claimedSteerDispatches = new Map<string, ClaimedQueuedSteer>()
  dispatchPumpScheduled = false
  relayReady = false
  masterOwnsAutomaticRecovery = false
  readonly pendingRecoveryErrors = new Map<string, PendingRecoveryErrorEntry>()
  readonly reportedProblemCards = new Set<string>()
  readonly problemCardSourceCodes = new Map<string, string>()
  controlQueue: PendingControlItem[] = []
  controlPumpScheduled = false
  readonly controlPersistRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  readonly dispatchPersistTimers = new Map<string, ReturnType<typeof setTimeout>>()
  readonly dispatchAdmissionTimers = new Map<string, ReturnType<typeof setTimeout>>()
  readonly contextCompact: SocketContextCompactManager
  readonly pendingRepoBind = new Map<string, { agentId: string; version: number }>()
  readonly metaTracker = new SocketMetaTracker()

  private lifecycleUnsubscribes: Array<() => void> = []

  constructor(deps: ChatSocketCoreDeps) {
    this.deps = deps
    this.host = deps.host
    this.contextCompact = new SocketContextCompactManager({
      getSession: (id) => this.sessions.get(id),
      safeWsSend: (raw) => this.safeWsSend(raw),
      scheduleNotify: () => this.scheduleNotify(),
      persistSession: (id) => this.deps.persistSession?.(id),
    })
    this.snapshot = {
      version: 0,
      metaVersion: 0,
      status: { label: this.statusLabel, cls: this.statusCls },
      restoreBannerSessionIds: null,
      transportPendingSessionIds: new Set<string>(),
      provisioning: this.provisioning,
      browserOnline: this.isBrowserOnline,
      sessions: this.publishedSessions,
    }
    this.host?.registerBusyProbe?.(
      () =>
        this.offlineQueue.length > 0 ||
        [...this.sessions.values()].some((session) => session._sendingInFlight),
    )
  }

  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  getSnapshot = (): ChatSnapshot => this.snapshot

  getActiveSessionId(): string | undefined {
    return this.activeSessionId
  }

  isSessionBusy(sessId: string): boolean {
    const sess = this.sessions.get(sessId)
    return (
      isTurnPhaseInFlight(sess?._turnPhase) ||
      Boolean(sess?._sendingInFlight) ||
      Boolean(sess?._stopSettlement) ||
      this.offlineQueue.some((item) => item.sessId === sessId)
    )
  }

  getDispatchStatus(sessId: string): DispatchStatus | null {
    const sess = this.sessions.get(sessId)
    if (!sess || sess._stopSettlement) return null
    const pending = this.offlineQueue.filter((item) => item.sessId === sessId)
    if (pending.length === 0) return null
    if (
      sess._sendingInFlight &&
      !pending.some((item) => item.msgId === sess._activeClientMessageId)
    ) {
      return null
    }
    const transportReady = Boolean(this.ws && this.ws.readyState === 1 && this.relayReady)
    if (!transportReady) {
      return { phase: 'connecting', queued: pending.length, serviceStarting: this.provisioning }
    }
    if (sess._dispatchPaused && !sess._sendingInFlight) {
      return { phase: 'paused', queued: pending.length, serviceStarting: false }
    }
    return { phase: 'sending', queued: pending.length, serviceStarting: false }
  }

  consumeDirtyPersistIds(): string[] {
    return this.metaTracker.consumeDirtyPersistIds()
  }

  markPersisted(sessId: string): void {
    this.metaTracker.markPersisted(sessId, this.sessions.get(sessId))
  }

  private rebuildSnapshot(): void {
    syncPublishedSessionsMap(this.sessions, this.publishedSessions)
    this.snapshot = {
      version: this.version,
      metaVersion: this.metaTracker.metaVersion,
      status: { label: this.statusLabel, cls: this.statusCls },
      restoreBannerSessionIds: this.restoreBannerOwners ? new Set(this.restoreBannerOwners) : null,
      transportPendingSessionIds: collectTransportPendingOfflineSummary(this).sessionIds,
      provisioning: this.provisioning,
      browserOnline: this.isBrowserOnline,
      sessions: this.publishedSessions,
    }
  }

  scheduleNotify(opts?: { immediate?: boolean }): void {
    if (opts?.immediate) {
      this.clearNotifyTimers()
      this.notifyScheduled = true
      this.notifyThrottled = false
      this.flushNotify()
      return
    }
    const turnActive = this.anyTurnInFlight()
    if (this.notifyScheduled) {
      if (!turnActive && this.notifyThrottled) {
        this.clearNotifyTimers()
        this.requestNotifyFrame()
      }
      return
    }
    this.notifyScheduled = true
    if (turnActive) {
      const since = Date.now() - this.lastNotifyAt
      const gap = streamNotifyWindowMs(this.streamRenderCostMs)
      if (since < gap) {
        this.notifyThrottled = true
        this.notifyFallbackTimer = setTimeout(this.flushNotify, gap - since)
        return
      }
    }
    this.requestNotifyFrame()
  }

  private requestNotifyFrame(): void {
    this.notifyThrottled = false
    const frameHandle = this.host?.scheduleFrame ? this.host.scheduleFrame(this.flushNotify) : null
    if (frameHandle !== null) {
      this.notifyFrameId = frameHandle
      this.notifyFallbackTimer = setTimeout(this.flushNotify, NOTIFY_FALLBACK_MS)
    } else {
      void Promise.resolve().then(this.flushNotify)
    }
  }

  clearNotifyTimers(): void {
    if (this.notifyFrameId !== null) {
      this.host?.cancelFrame?.(this.notifyFrameId)
      this.notifyFrameId = null
    }
    if (this.notifyFallbackTimer !== null) {
      clearTimeout(this.notifyFallbackTimer)
      this.notifyFallbackTimer = null
    }
  }

  resetNotifyFlags(): void {
    this.notifyScheduled = false
    this.notifyThrottled = false
  }

  private anyTurnInFlight(): boolean {
    for (const s of this.sessions.values()) {
      if (s._sendingInFlight) return true
    }
    return false
  }

  private readonly flushNotify = (): void => {
    if (!this.notifyScheduled) return
    this.notifyScheduled = false
    this.notifyThrottled = false
    this.clearNotifyTimers()
    this.version += 1
    this.lastNotifyAt = Date.now()
    this.metaTracker.onFlush({
      sessions: this.sessions,
      offlineQueue: this.offlineQueue,
      statusCls: this.statusCls,
      provisioning: this.provisioning,
      browserOnline: this.isBrowserOnline,
    })
    this.rebuildSnapshot()
    const measure = this.anyTurnInFlight() && typeof performance !== 'undefined'
    const started = measure ? performance.now() : 0
    for (const cb of this.listeners) cb()
    if (measure) {
      void Promise.resolve().then(() => {
        this.streamRenderCostMs = nextStreamRenderCostMs(
          this.streamRenderCostMs,
          performance.now() - started,
        )
      })
    }
  }

  setStatus(label: string, cls: ChatStatusClass): void {
    if (this.statusLabel === label && this.statusCls === cls) return
    this.statusLabel = label
    this.statusCls = cls
    this.scheduleNotify()
  }

  setProvisioningBanner(visible: boolean): void {
    if (this.provisioning === visible) return
    this.provisioning = visible
    this.scheduleNotify()
  }

  start(): void {
    if (this.started) return
    this.started = true
    const env = this.host?.runtimeEnv
    if (!env) return
    if (env.subscribeNetworkChange) {
      this.lifecycleUnsubscribes.push(
        env.subscribeNetworkChange((online) => {
          if (online) this.notifyNetworkOnline()
          else this.notifyNetworkOffline()
        }),
      )
    }
    if (env.subscribeBackgroundChange) {
      this.lifecycleUnsubscribes.push(
        env.subscribeBackgroundChange((isBackground) => {
          if (!isBackground) this.notifyTabVisible()
        }),
      )
    }
    if (env.subscribeLifecycleEvent) {
      this.lifecycleUnsubscribes.push(
        env.subscribeLifecycleEvent('pageshow', () => this.notifyTabVisible()),
        env.subscribeLifecycleEvent('focus', () => this.notifyTabVisible()),
        env.subscribeLifecycleEvent('billing-paid', () => {
          this.retryConnectNow('充值成功，正在重新连接…')
        }),
        env.subscribeLifecycleEvent('model-policy-fixed', () => {
          this.retryConnectNow('模型已切换，正在重新连接…')
        }),
      )
    }
  }

  stop(): void {
    this.started = false
    const onUnsubscribeFailure = onSocketFailure(this, 'unsubscribe')
    for (const unsub of this.lifecycleUnsubscribes) {
      try {
        unsub()
      } catch (err) {
        onUnsubscribeFailure(err)
      }
    }
    this.lifecycleUnsubscribes = []
    teardownSocketOnStop(this)
  }

  setGateReady(ready: boolean): void {
    setGateReadyOnSocket(this, ready)
  }

  setLaneReady(ready: boolean): void {
    const was = this.laneReady
    this.laneReady = ready
    if (ready && !was) this.connect()
  }

  safeWsSend(data: string): boolean {
    return safeWsSendOnSocket(this, data)
  }

  probeWsAlive(ws: WebSocketLike, timeoutMs: number, label: string): void {
    probeWsAliveOnSocket(this, ws, timeoutMs, label)
  }

  setTransientNotice(
    sessId: string,
    text: string,
    meta?: { reason?: string; sourceClientMessageId?: string },
  ): void {
    const s = this.sessions.get(sessId)
    if (!s) return
    const keepWhenIdle = Boolean(meta?.reason)
    if (
      !keepWhenIdle &&
      !s._sendingInFlight &&
      !this.offlineQueue.some((item) => item.sessId === sessId)
    ) {
      return
    }
    const prev = this.transientNotices.get(sessId)
    if (
      prev &&
      prev.text === text &&
      prev.reason === meta?.reason &&
      prev.sourceClientMessageId === meta?.sourceClientMessageId
    ) {
      prev.ts = Date.now()
      return
    }
    this.transientNotices.set(sessId, {
      text,
      ts: Date.now(),
      ...(meta?.reason ? { reason: meta.reason } : {}),
      ...(meta?.sourceClientMessageId ? { sourceClientMessageId: meta.sourceClientMessageId } : {}),
    })
    this.scheduleNotify()
  }

  clearTransientNotice(sessId: string): void {
    if (this.transientNotices.delete(sessId)) this.scheduleNotify()
  }

  getTransientNotice(sessId: string): TransientNotice | null {
    return this.transientNotices.get(sessId) ?? null
  }

  setActiveSession(sessId: string | undefined): void {
    if (this.activeSessionId === sessId) return
    const prev = this.activeSessionId ? this.sessions.get(this.activeSessionId) : undefined
    if (prev) {
      prev._firstThinkingFlushedTurnKey = undefined
      prev._firstTextFlushedTurnKey = undefined
    }
    this.activeSessionId = sessId
    const next = sessId ? this.sessions.get(sessId) : undefined
    if (next) {
      next._firstThinkingFlushedTurnKey = undefined
      next._firstTextFlushedTurnKey = undefined
    }
  }

  setGoalState(sessId: string, goal: ChatSession['goalState']): void {
    const sess = this.sessions.get(sessId)
    if (!sess || !shouldApplyGoalSnapshot(sess.goalState, goal ?? null)) return
    sess.goalState = goal ? structuredClone(goal) : null
    this.scheduleNotify()
  }

  reconcileSession(sessId: string): void {
    if (!this.deps.syncSession) return
    const now = Date.now()
    const last = this.lastSyncAt.get(sessId) || 0
    if (now - last < SYNC_DEBOUNCE_MS) return
    this.lastSyncAt.set(sessId, now)
    if (this.sessions.get(sessId)?._stopSettlement?.phase === 'sync') {
      this.syncSessionAndSettleStop(sessId)
      return
    }
    void this.deps.syncSession(sessId)
  }

  syncHistory(sessId: string, context?: { clientMessageId?: string }, retry = true): void {
    const sync = this.deps.syncSession
    if (!sync) return
    const lifecycle = this.lifecycleEpoch
    let read: ReturnType<typeof sync>
    try {
      read = sync(sessId, context)
    } catch {
      read = false
    }
    void Promise.resolve(read)
      .then(
        (ok) => ok !== false,
        () => false,
      )
      .then((ok) => {
        if (ok || !retry || lifecycle !== this.lifecycleEpoch) return
        setTimeout(() => {
          if (lifecycle === this.lifecycleEpoch) this.syncHistory(sessId, context, false)
        }, SNAPSHOT_ACK_TIMEOUT_MS)
      })
  }

  syncSessionAndSettleStop(sessId: string, context?: { clientMessageId?: string }): void {
    const settlement = this.sessions.get(sessId)?._stopSettlement
    if (!settlement || settlement.phase !== 'sync') {
      syncSessionInBackground(this, sessId, context)
      return
    }
    const syncSession = this.deps.syncSession
    if (!syncSession) return
    void Promise.resolve(syncSession(sessId, context)).then(
      (synced) => {
        const sess = this.sessions.get(sessId)
        if (synced !== true || sess?._stopSettlement !== settlement) return
        this.metaTracker.clearStopTimeout(sessId)
        sess._stopSettlement = undefined
        this.deps.persistSession?.(sessId)
        this.scheduleNotify()
      },
      onSocketFailure(this, 'session sync'),
    )
  }

  resetUnadmittedDispatchesForReplay(): void {
    resetUnadmittedDispatchesForReplayInSocket(this)
  }

  countTransportPendingOfflineItems(): number {
    return countTransportPendingOfflineItems(this)
  }

  private hasLiveRestoreBannerOwner(): boolean {
    const owners = this.restoreBannerOwners
    if (!owners || owners.size === 0) return false
    for (const sessId of owners) {
      if (this.sessions.get(sessId)?._sendingInFlight) return true
    }
    return false
  }

  maybePromoteToConnected(): void {
    if (!this.ws || this.ws.readyState !== 1 || !this.relayReady) return
    if (this.countTransportPendingOfflineItems() > 0) return
    if (this.statusLabel === '正在恢复上一轮…' && this.hasLiveRestoreBannerOwner()) return
    this.setStatus('已连接', 'connected')
  }

  dismissStaleRestoreBanner(): void {
    if (this.statusLabel !== '正在恢复上一轮…') return
    const owners = this.restoreBannerOwners
    if (owners) {
      let changed = false
      for (const sessId of [...owners]) {
        if (!this.sessions.get(sessId)?._sendingInFlight) {
          owners.delete(sessId)
          changed = true
        }
      }
      if (owners.size > 0) {
        if (changed) this.scheduleNotify()
        return
      }
      this.restoreBannerOwners = null
    }
    if (this.ws?.readyState === 1) {
      const [label, cls] = onopenSetInitialStatus(this.countTransportPendingOfflineItems())
      this.setStatus(label, cls)
      return
    }
    if (this.statusCls === 'connecting') this.setStatus('连接中…', 'connecting')
  }

  clearPendingDispatch(
    sessId: string,
    clientMessageId: string,
    opts?: { attempt?: number; idempotencyKey?: string; terminal?: boolean },
  ): boolean {
    return clearPendingDispatchForSocket(this, sessId, clientMessageId, opts)
  }

  beginTurn(
    sess: ChatSession,
    clientMessageId: string,
    agentId?: string,
    startedAt = Date.now(),
  ): void {
    beginTurnInSocket(sess, clientMessageId, agentId, startedAt)
  }

  confirmDispatchAdmission(
    sessId: string,
    clientMessageId: string,
    accepted = true,
    ackIdempotencyKey?: string,
  ): boolean {
    return confirmDispatchAdmissionForSocket(
      this,
      sessId,
      clientMessageId,
      accepted,
      ackIdempotencyKey,
    )
  }

  finishDispatch(
    sessId: string,
    clientMessageId: string | undefined,
    ackIdempotencyKey?: string,
  ): void {
    finishDispatchForSocket(this, sessId, clientMessageId, ackIdempotencyKey)
  }

  clearLiveJournalDegraded(sess: ChatSession): void {
    if (sess._liveJournalDegraded) sess._liveJournalDegraded = false
    this.degradedJournalRetries.clear(sess.id)
  }

  scheduleDegradedJournalRetry(sessId: string): void {
    this.degradedJournalRetries.schedule(sessId, {
      getSession: (id) => this.sessions.get(id),
      getEpoch: () => this.lifecycleEpoch,
      syncSession: this.deps.syncSession,
    })
  }

  clearSendingState(sess: ChatSession, opts: ClearSendingOptions = {}): void {
    clearSendingStateInSocket(this, sess, opts)
  }

  effects(): FrameEffects {
    return createSocketFrameEffects(this)
  }

  connect(): void {
    openSocketConnection(this)
  }

  dispatch(f: OutboundWire): void {
    dispatchOutboundFrame(this, f)
  }

  noteAuthoritativeFrameSeqReset(sess: ChatSession, frame: { sessionKey?: string }): void {
    const key = frameSeqKey(frame, sess.id)
    this.authoritativeFrameSeqResetEpochBySessionKey.set(
      key,
      (this.authoritativeFrameSeqResetEpochBySessionKey.get(key) ?? 0) + 1,
    )
  }

  reconcileContainerForSession(sess: ChatSession): void {
    const opts = {
      keepAcceptedAfterOrder: this.relayContainerBoundOrder,
      onResetKey: (sessionKey: string) =>
        this.noteAuthoritativeFrameSeqReset(sess, { sessionKey }),
    }
    if (reconcileSessionRelayContainer(sess, this.relayContainerId, opts).changed) {
      this.deps.persistSession?.(sess.id)
    } else if (
      this.relayContainerId &&
      sess._frameSeqContainerId === undefined &&
      hasPositiveAgentFrameSeqCursor(sess)
    ) {
      this.armSnapshotWatchdog()
    }
  }

  sendHelloFrame(includeInFlight = true, onlySessionId?: string): boolean {
    return sendHelloFrameOnSocket(this, includeInFlight, onlySessionId)
  }

  subscribeSession(sessId: string): void {
    if (this.subscribedSessions.has(sessId) || this.ws?.readyState !== 1) return
    this.sendHelloFrame(false, sessId)
  }

  applySessionSnapshot(
    sessId: string,
    snap: SessionSnapshot,
    snapCtx: SnapshotApplyContext,
  ): Promise<void> {
    return applySessionSnapshotToSocket(this, sessId, snap, snapCtx)
  }

  armSnapshotWatchdog(): void {
    armSnapshotWatchdogTimer(this)
  }

  fetchSessionSnapshot(
    sessId: string,
    opts?: { retry?: boolean; verifyOnly?: boolean },
  ): Promise<SessionSnapshot | null | undefined> {
    return fetchSessionSnapshotHttp(this, sessId, opts)
  }

  deferTerminalErrorForRecovery(
    sessId: string,
    paint: DeferredTerminalErrorPaint,
    masterOwned = this.masterOwnsAutomaticRecovery,
  ): boolean {
    return deferTerminalErrorForRecoveryInSocket(this, sessId, paint, masterOwned)
  }

  settlePendingRecoveryError(
    sessId: string,
    sourceClientMessageId: string | undefined,
    outcome: 'adopted' | 'declined',
    cause?: ProblemCardMaterializeCause,
    reason?: string,
  ): void {
    settlePendingRecoveryErrorInSocket(this, sessId, sourceClientMessageId, outcome, cause, reason)
  }

  discardDeferredTerminalError(sessId: string, clientMessageId?: string): void {
    discardDeferredTerminalErrorInSocket(this, sessId, clientMessageId)
  }

  verifyDeferredRecovery(sessId: string, cause: 'decision_timeout' | 'adoption_timeout'): void {
    verifyDeferredRecoveryTimeout(this, sessId, cause)
  }

  materializePendingRecoveryError(
    sessId: string,
    cause: ProblemCardMaterializeCause,
    reason?: string,
  ): void {
    materializePendingRecoveryErrorInSocket(this, sessId, cause, reason)
  }

  retryConnectNow(label = '重新连接中…'): boolean {
    return retryConnectNowFlow(this, label)
  }

  notifyNetworkOffline(): void {
    notifyNetworkOfflineFlow(this)
  }

  notifyNetworkOnline(): void {
    notifyNetworkOnlineFlow(this)
  }

  notifyTabVisible(): void {
    notifyTabVisibleFlow(this)
  }

  bumpAuthEpoch(): void {
    this.authEpoch += 1
    cancelWsAuthRecoveryInSocket(this)
  }

  ensureSession(sessId: string, agentId: string, title?: string): ChatSession {
    let s = this.sessions.get(sessId)
    if (!s) {
      s = createSession({ id: sessId, agentId, title })
      this.sessions.set(sessId, s)
      this.reconcileContainerForSession(s)
      this.scheduleNotify()
    } else if (title && title !== '新对话' && (!s.title || s.title === '新对话')) {
      s.title = title
      this.scheduleNotify()
    }
    return s
  }

  ensureServerSession(sessId: string, agentId: string, title?: string): Promise<boolean> {
    const sess = this.ensureSession(sessId, agentId, title)
    return this.ensureServerSessionOnce(sess, agentId)
  }

  ensureServerSessionOnce(sess: ChatSession, agentId: string): Promise<boolean> {
    return ensureServerSessionOnceFlow(this, sess, agentId)
  }

  renameSession(sessId: string, title: string): void {
    const s = this.sessions.get(sessId)
    if (!s || s.title === title) return
    s.title = title
    this.scheduleNotify()
  }

  setSessionModel(sessId: string, modelId: string, modelSwitchId?: string): void {
    const s = this.sessions.get(sessId)
    if (!s) return
    const changed = s._selectedModelId !== modelId
    s._selectedModelId = modelId
    // A draft can be promoted while the initial PUT is still in flight.
    if (!this.serverSessionEnsured.has(sessId) && (s._pendingDraftModelId || this.deps.isLocalDraft?.(sessId))) {
      s._pendingDraftModelId = modelId
    }
    s._preparedModelSwitch = modelSwitchId ? { id: modelSwitchId, targetModel: modelId } : undefined
    if (changed || modelSwitchId) this.scheduleNotify()
  }

  cancelPendingModelSwitches(sessId: string): void {
    this.contextCompact.cancelPendingModelSwitches(sessId)
  }

  prepareModelSwitch(sessId: string, sourceModel: string, targetModel: string): Promise<string> {
    return this.contextCompact.prepareModelSwitch(sessId, sourceModel, targetModel)
  }

  compactSession(sessId: string, instructions?: string): Promise<OutboundSessionCompactResultWire> {
    return this.contextCompact.compactSession(sessId, instructions)
  }

  removeSession(sessId: string): void {
    removeSessionState(this, sessId)
  }

  resetSessions(): void {
    resetAllSessionsState(this)
  }

  toStored(sessId: string): StoredSession | null {
    return toStoredSessionFromSocket(this, sessId)
  }

  loadStored(stored: StoredSession): void {
    loadStoredSessionIntoSocket(this, stored)
  }

  applyRemotePersistedSession(stored: StoredSession): boolean {
    return applyRemotePersistedSessionInSocket(this, stored)
  }

  applyServerMessages(
    sessId: string,
    agentId: string,
    rawMsgs: ChatMessage[],
    full: boolean,
    maxSeq?: number,
    archive?: ServerMessagesArchive,
  ): void {
    applyServerMessagesInSocket(this, sessId, agentId, rawMsgs, full, maxSeq, archive)
  }

  applyPermissionPromptSnapshot(
    sessId: string,
    snapshot: PermissionPromptSnapshotPayload | null | undefined,
  ): string[] {
    return applyPermissionPromptSnapshotInSocket(this, sessId, snapshot)
  }

  hydrateDurableLiveFrameJournal(
    sessId: string,
    fetchPage: (after: string) => Promise<DurableLiveFramePage>,
    applyTapeProjection: () => Promise<void>,
    fetchUnits?: (query?: { before?: string | null }) => Promise<unknown>,
  ): Promise<void> {
    return hydrateDurableLiveFrameJournalFlow(
      this,
      sessId,
      fetchPage,
      applyTapeProjection,
      fetchUnits,
    )
  }

  clearUnpublishedTapeRetry(sessId: string): void {
    clearUnpublishedTapeRetryForSession(this, sessId)
  }

  reconcileUnpublishedTapeRetry(sessId: string): void {
    reconcileUnpublishedTapeRetryForSession(this, sessId)
  }

  runDurableLiveFrameHydration(sessId: string, hydrate: () => Promise<void>): Promise<void> {
    return runDurableLiveFrameHydrationSerial(this, sessId, hydrate)
  }

  resetOwnerLocalRows(
    sess: ChatSession,
    resetClientMessageIds: string[],
    incomingProcessOwners: ReadonlySet<string>,
  ): void {
    resetOwnerLocalRowsInSession(sess, resetClientMessageIds, incomingProcessOwners)
  }

  applyLiveUnits(
    sessId: string,
    units: LiveUnit[],
    resetClientMessageIds: string[] = [],
    resume?: { sessionKey: string; frameSeq: number; recordId: string; streamKey?: string },
    streamGeneration = 0,
  ): void {
    applyLiveUnitsToSession(
      this,
      sessId,
      units,
      resetClientMessageIds,
      resume,
      streamGeneration,
    )
  }

  prependLiveUnits(sessId: string, units: LiveUnit[]): void {
    prependLiveUnitsToSession(this, sessId, units)
  }

  resyncSwarmUnits(sessId: string, expectedClientMessageId?: string): void {
    resyncSwarmUnitsForSession(this, sessId, expectedClientMessageId)
  }

  applyDurableLiveFrames(
    sessId: string,
    frames: DurableLiveFrame[],
    resetClientMessageIds: string[] = [],
    lastDurableFrameSeqBySessionKey?: Map<string, DurableFrameSeqCheckpointEntry>,
  ): void {
    applyDurableLiveFramesToSession(
      this,
      sessId,
      frames,
      resetClientMessageIds,
      lastDurableFrameSeqBySessionKey,
    )
  }

  prependArchivedMessages(sessId: string, msgs: ChatMessage[]): void {
    prependArchivedMessagesToSession(this, sessId, msgs)
  }

  prependTimelinePage(
    sessId: string,
    msgs: ChatMessage[],
    loadedFrom: string,
    nextCursor: string | null,
    hasMore: boolean,
    timelineGeneration: number,
  ): void {
    prependTimelinePageInSocket(
      this,
      sessId,
      msgs,
      loadedFrom,
      nextCursor,
      hasMore,
      timelineGeneration,
    )
  }

  resolveTimelineAuxiliary(sessId: string, unitKey: string, records: ChatMessage[]): void {
    resolveTimelineAuxiliaryInSession(this, sessId, unitKey, records)
  }

  syncHistoryNow(sessId: string): void {
    syncSessionInBackground(this, sessId)
  }

  archiveBeforeSeq(sessId: string): number {
    return computeArchiveBeforeSeq(this.sessions, sessId)
  }

  switchAgent(sessId: string, agentId: string): void {
    switchAgentInSocket(this, sessId, agentId)
  }

  sendRepoBind(sessId: string, agentId: string, version: number): void {
    sendRepoBindControl(this, sessId, agentId, version)
  }

  sendRepoUnbind(sessId: string, version: number): void {
    sendRepoUnbindControl(this, sessId, version)
  }

  flushAllRepoBinds(): void {
    flushAllRepoBindsOnSocket(this)
  }

  maybeClearPendingRepoBind(sessId: string | undefined, version: number | undefined): void {
    maybeClearPendingRepoBindOnSocket(this, sessId, version)
  }

  sendMessage(p: SendMessageParams): Promise<boolean> {
    return sendUserMessageFlow(this, p)
  }

  kickQueuedDrainIfIdle(): void {
    if (this.offlineQueue.length === 0) return
    this.kickDispatchPump()
  }

  kickDispatchPump(): void {
    kickDispatchPumpFlow(this)
  }

  kickControlPump(): void {
    kickControlPumpFlow(this)
  }

  enqueueControl(item: PendingControlItem, alreadyPersisted = false): void {
    enqueueControlItem(this, item, alreadyPersisted)
  }

  settleControl(controlId: string, status: 'applied' | 'terminal'): void {
    settleControlItem(this, controlId, status)
  }

  resetControlsForReplay(): void {
    resetControlsForReplayInSocket(this)
  }

  autoRecoverTerminalTurn(sessId: string, clientMessageId?: string): Promise<void> {
    return autoRecoverTerminalTurnFlow(this, sessId, clientMessageId, (s, target, agent, auto) =>
      dispatchTurnRecoveryMessage(
        this,
        s,
        target,
        agent,
        auto,
        (sess, msg, payload) => dispatchInboundPayload(this, sess, msg, payload),
        ensureGenPlaceholderRow,
      ),
    )
  }

  continueInterruptedTurn(p: { sessId: string; errorMessageId: string; agentId: string }): void {
    continueInterruptedTurnFlow(this, p, (s, target, agent, auto, consentOverride) =>
      dispatchTurnRecoveryMessage(
        this,
        s,
        target,
        agent,
        auto,
        (sess, msg, payload) => dispatchInboundPayload(this, sess, msg, payload),
        ensureGenPlaceholderRow,
        consentOverride,
      ),
    )
  }

  retryMessage(p: {
    sessId: string
    msgId: string
    agentId: string
    sourceOverride?: ChatMessage
  }): Promise<void> {
    return retryUserMessageFlow(this, p)
  }

  editQueuedMessage(sessId: string, msgId: string): string | undefined {
    return editQueuedMessageInSession(this, sessId, msgId)
  }
  discardQueuedMessage(sessId: string, msgId: string): boolean {
    return this.editQueuedMessage(sessId, msgId) !== undefined
  }
  claimQueuedSteer(sessId: string, msgId: string): QueuedSteerClaimHandle | null {
    return claimQueuedMessageForSteer(this, sessId, msgId)
  }
  sendQueuedNow(sessId: string, msgId: string): void {
    sendQueuedMessageNow(this, sessId, msgId)
  }

  stopTurn(sessId: string, expectedClientMessageId?: string): void {
    stopTurnFlow(this, sessId, expectedClientMessageId)
  }

  respondPermission(p: {
    sessId: string
    requestId: string
    behavior: 'allow' | 'deny'
    message?: string
    updatedInput?: Record<string, unknown>
  }): void {
    respondPermissionFlow(this, p)
  }

  autoContinueEmptyTurn(sessId: string, targetMsgId: string, cls: EmptyTurnDecision): void {
    autoContinueEmptyTurnFlow(this, sessId, targetMsgId, cls, (sess, msg, payload) =>
      dispatchInboundPayload(this, sess, msg, payload),
    )
  }

  clearAutoContinueInFlight(idem: string): void {
    clearAutoContinueInFlightByIdem(this, idem)
  }
}

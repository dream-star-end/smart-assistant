/**
 * One gateway owns the authority consumers and replay state of its turns.
 * The session hooks below use live cutover and broker references: neither
 * can be captured once at construction time.
 */
import {
  type SessionRepoBindingHost,
  _handleSessionRepoBind as _handleSessionRepoBindImpl,
  _handleSessionRepoUnbind as _handleSessionRepoUnbindImpl,
  _checkRepoBindSession as _checkRepoBindSessionImpl,
  _flushPendingRepoBinds as _flushPendingRepoBindsImpl,
} from './sessionRepoBinding.js'
import { getModelCatalogClient, type ModelCatalogClient } from './modelCatalogClient.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebSocket } from 'ws'
import type { ChannelAdapter } from '@openclaude/plugin-sdk'
import type { InboundFrame, OutboundMessage } from '@openclaude/protocol'
import type { SessionRepoBindFrame, SessionRepoStatusOut } from './sessionRepoWorkspace.js'
import { handleProjectSearchLocal, type ProjectSearchLocalRequest } from './projectSearchLocal.js'
import type { AcquireSyntheticTurnBarrierResult, LookupSettlementResult, RecordSettlementEntry } from './turnDispatch.js'
import {
  type AgentMessageHost,
  handleAgentMessage as handleAgentMessageImpl,
  _sendAdapterOutboundMessage as _sendAdapterOutboundMessageImpl,
  checkBridgeBypass as checkBridgeBypassImpl,
  _preheatSessionOnOpen as _preheatSessionOnOpenImpl,
} from './agentMessage.js'
import {
  type PromptQueueDispatchHost,
  _promptQueueContext as _promptQueueContextImpl,
  _registerPromptQueueClient as _registerPromptQueueClientImpl,
  _sendPromptQueueGrantCancellation as _sendPromptQueueGrantCancellationImpl,
  _broadcastPromptQueueSnapshot as _broadcastPromptQueueSnapshotImpl,
  _sendPromptQueueSnapshotToClient as _sendPromptQueueSnapshotToClientImpl,
  _sendPromptQueueDispatch as _sendPromptQueueDispatchImpl,
} from './promptQueueDispatch.js'
import {
  type TurnDispatchHost,
  _notifyDispatchHooks as _notifyDispatchHooksImpl,
  _acquireSyntheticTurnBarrier as _acquireSyntheticTurnBarrierImpl,
  _rejectAuthority as _rejectAuthorityImpl,
  _sendTurnDispatchReceipt as _sendTurnDispatchReceiptImpl,
  _consumeDispatchAuthority as _consumeDispatchAuthorityImpl,
  _buildStatusCallback as _buildStatusCallbackImpl,
  _dispatchAdmittedClientTurn as _dispatchAdmittedClientTurnImpl,
  _recordSettlement as _recordSettlementImpl,
  _lookupSettlement as _lookupSettlementImpl,
} from './turnDispatch.js'
import { type InboundDispatchHost, dispatchInbound as dispatchInboundImpl, installTurnAuthorityRuntime } from './inboundDispatch.js'
import type { DispatchTurnContext, admitTurnDispatch } from './turnDispatchInbox.js'
import type { PromptQueueDispatchRequest, PromptQueueSessionContext } from './promptQueueCoordinator.js'
import { runtimeConfigClient, type RuntimeConfigClient } from './runtimeConfigClient.js'
import { GatewayRuntimeState } from './gatewayRuntimeState.js'
import { createLogger } from './logger.js'
import { outboundRingSizeBytes } from './metrics.js'
import { ModelAuthorityConsumer } from './modelAuthority.js'
import { channelDispatch, DispatchAuthorityConsumer, failClosedOnRunningCasMiss, runDurableDispatchAdmission } from './turnDispatchInbox.js'
import { clearCcbLocalAgentPendingForSession } from './ccbLocalAgentCallback.js'
import { cancelDisconnectedAskUserForSession } from './askUserDisconnectedDetach.js'
import { SessionRepoWorkspaceManager } from './sessionRepoWorkspace.js'
import { SessionManager, persistInterruptedPromptQueueTurn } from './sessionManager.js'
import { PromptQueueCoordinator } from './promptQueueCoordinator.js'
import { HttpPromptQueueClient, PromptQueueClientError, readPromptQueueClientConfig } from './promptQueueClient.js'
export { HttpPromptQueueClient, PromptQueueClientError, readPromptQueueClientConfig }
import type { buildPromptQueueCoordinatorCallbacks } from './routes/autoDreamMountHandlers.js'

type QueueAdapter = typeof buildPromptQueueCoordinatorCallbacks
type QueueDelivery = Pick<Parameters<QueueAdapter>[0],
  'broadcast' | 'direct' | 'sendDispatch' | 'interruptRemoteSwarm'>

export type TurnHandlerHost = InboundDispatchHost & AgentMessageHost & TurnDispatchHost
  & PromptQueueDispatchHost & SessionRepoBindingHost

export abstract class TurnSessionRuntime extends GatewayRuntimeState {
  protected abstract get turnHandlerHost(): TurnHandlerHost

  /** Read the current catalog at start, not at construction, and never expose mutation here. */
  get catalogUpdates(): Pick<ModelCatalogClient, 'configured' | 'onCatalogUpdated' | 'getView'> {
    return getModelCatalogClient()
  }

  protected _checkRepoBindSession(ws: WebSocket, sessionId: string): 'authorized' | 'queued' {
    return _checkRepoBindSessionImpl.call(this.turnHandlerHost, ws, sessionId)
  }
  protected _handleSessionRepoBind(ws: WebSocket, frame: SessionRepoBindFrame): Promise<void> {
    return _handleSessionRepoBindImpl.call(this.turnHandlerHost, ws, frame)
  }
  protected _handleSessionRepoUnbind(ws: WebSocket, frame: { sessionId: string; selectionVersion?: number }): Promise<void> {
    return _handleSessionRepoUnbindImpl.call(this.turnHandlerHost, ws, frame)
  }
  protected _flushPendingRepoBinds(ws: WebSocket, peerIds: Set<string>): void {
    _flushPendingRepoBindsImpl.call(this.turnHandlerHost, ws, peerIds)
  }

  protected searchProject(input: ProjectSearchLocalRequest) {
    return handleProjectSearchLocal(input)
  }

  protected attachTurnAuthority() {
    return installTurnAuthorityRuntime(this.sessions).capsuleRuntime
  }

  /** @internal */ checkBridgeBypass(req: IncomingMessage, url: URL): boolean {
    return checkBridgeBypassImpl.call(this.turnHandlerHost, req, url)
  }
  /** @internal */ handleAgentMessage(req: IncomingMessage, res: ServerResponse, targetAgentId: string): Promise<void> {
    return handleAgentMessageImpl.call(this.turnHandlerHost, req, res, targetAgentId)
  }
  /** @internal */ _preheatSessionOnOpen(sessId: string, userId: string, row: { agentId?: string; modelId?: string }): void {
    _preheatSessionOnOpenImpl.call(this.turnHandlerHost, sessId, userId, row)
  }
  protected _sendAdapterOutboundMessage(out: OutboundMessage, adapter: ChannelAdapter): Promise<void> {
    return _sendAdapterOutboundMessageImpl.call(this.turnHandlerHost, out, adapter)
  }

  protected _notifyDispatchHooks() {
    return _notifyDispatchHooksImpl.call(this.turnHandlerHost)
  }
  protected _acquireSyntheticTurnBarrier(sessionKey: string): Promise<AcquireSyntheticTurnBarrierResult> {
    return _acquireSyntheticTurnBarrierImpl.call(this.turnHandlerHost, sessionKey)
  }
  protected _rejectAuthority(ws: WebSocket, code: string, detail: string, frame?: Record<string, unknown>): void {
    _rejectAuthorityImpl.call(this.turnHandlerHost, ws, code, detail, frame)
  }
  protected _sendTurnDispatchReceipt(ws: WebSocket, ctx: DispatchTurnContext, row: Awaited<ReturnType<typeof admitTurnDispatch>>['row']): void {
    _sendTurnDispatchReceiptImpl.call(this.turnHandlerHost, ws, ctx, row)
  }
  protected _consumeDispatchAuthority(ws: WebSocket, frame: Record<string, unknown>, isFromBridge: boolean): boolean {
    return _consumeDispatchAuthorityImpl.call(this.turnHandlerHost, ws, frame, isFromBridge)
  }
  protected _buildStatusCallback(ws: WebSocket, sessionId: string): (frame: SessionRepoStatusOut) => void {
    return _buildStatusCallbackImpl.call(this.turnHandlerHost, ws, sessionId)
  }
  protected _dispatchAdmittedClientTurn(frame: InboundFrame): Promise<void> {
    return _dispatchAdmittedClientTurnImpl.call(this.turnHandlerHost, frame)
  }
  protected _recordSettlement(requestId: string, entry: RecordSettlementEntry): void {
    _recordSettlementImpl.call(this.turnHandlerHost, requestId, entry)
  }
  protected _lookupSettlement(requestId: string): LookupSettlementResult {
    return _lookupSettlementImpl.call(this.turnHandlerHost, requestId)
  }

  protected _promptQueueContext(userId: string, peerId: string, agentId: string): PromptQueueSessionContext {
    return _promptQueueContextImpl.call(this.turnHandlerHost, userId, peerId, agentId)
  }
  protected _registerPromptQueueClient(ws: WebSocket, context: PromptQueueSessionContext, browserConnected?: boolean): void {
    _registerPromptQueueClientImpl.call(this.turnHandlerHost, ws, context, browserConnected)
  }
  protected _sendPromptQueueGrantCancellation(ws: WebSocket, context: PromptQueueSessionContext, markerValue: unknown, reasonCode: string): boolean {
    return _sendPromptQueueGrantCancellationImpl.call(this.turnHandlerHost, ws, context, markerValue, reasonCode)
  }
  protected _broadcastPromptQueueSnapshot(context: PromptQueueSessionContext, snapshot: import('@openclaude/protocol').PromptQueueSnapshot): void {
    _broadcastPromptQueueSnapshotImpl.call(this.turnHandlerHost, context, snapshot)
  }
  protected _sendPromptQueueSnapshotToClient(_context: PromptQueueSessionContext, ws: WebSocket, snapshot: import('@openclaude/protocol').PromptQueueSnapshot): void {
    _sendPromptQueueSnapshotToClientImpl.call(this.turnHandlerHost, _context, ws, snapshot)
  }
  protected _sendPromptQueueDispatch(context: PromptQueueSessionContext, frame: PromptQueueDispatchRequest): boolean {
    return _sendPromptQueueDispatchImpl.call(this.turnHandlerHost, context, frame)
  }

  protected dispatchInbound(frame: InboundFrame, adapter?: ChannelAdapter): Promise<void> {
    return dispatchInboundImpl.call(this.turnHandlerHost, frame, adapter)
  }

  /** @internal */ get channelDispatch() { return channelDispatch }
  /** @internal */ _runtimeConfigClient: RuntimeConfigClient = runtimeConfigClient

  /** @internal */ getRuntimeServerFeatures() { return this._runtimeConfigClient.getServerFeatures() }
  /** @internal */ getRuntimeConfigMeta() { return { epoch: this._runtimeConfigClient.getEpoch(), etag: this._runtimeConfigClient.getEtag() } }
  /** @internal */ refreshRuntimeConfig() { return this._runtimeConfigClient.refreshNow() }
  /** @internal */ getRuntimeConfigHealthz() { return { version: 1, epoch: this._runtimeConfigClient.getEpoch() } }

  /** @internal */ sessions!: SessionManager
  /** @internal */ log = createLogger({ module: 'gateway' })
  protected _modelAuthority = ModelAuthorityConsumer.fromEnv(undefined, (event, fields) =>
    this.log.error(event, fields),
  )
  /** @internal */ readonly _failClosedOnRunningCasMiss = failClosedOnRunningCasMiss
  /** @internal */ readonly _runDurableDispatchAdmission = runDurableDispatchAdmission
  /** @internal */ _dispatchAuthority = DispatchAuthorityConsumer.fromEnv()
  protected _repoWorkspace = new SessionRepoWorkspaceManager({
    info: (msg, fields) => this.log.info(msg, fields),
    warn: (msg, fields) => this.log.warn(msg, fields),
    error: (msg, fields) =>
      this.log.error(msg, undefined, fields ? new Error(JSON.stringify(fields)) : undefined),
  })

  protected initializeSessions(config: ConstructorParameters<typeof SessionManager>[0]): void {
    this.sessions = new SessionManager(config)
  }

  protected attachCcbNotifications(
    received: NonNullable<SessionManager['onCcbTaskNotification']>,
    delivered: NonNullable<SessionManager['onCcbTaskNotificationDelivered']>,
  ): void {
    this.sessions.onCcbTaskNotification = received
    this.sessions.onCcbTaskNotificationDelivered = delivered
  }

  protected mountTurnQueue(adapt: QueueAdapter, delivery: QueueDelivery): void {
    const promptQueueConfig = readPromptQueueClientConfig()
    if (!promptQueueConfig) return
    this._promptQueueCoordinator = new PromptQueueCoordinator(
      new HttpPromptQueueClient(promptQueueConfig),
      adapt({
        ...delivery,
        interruptExactSession: (sessionKey, turnId) => this.sessions.interruptExact(sessionKey, turnId),
        persistInterruptedTurn: persistInterruptedPromptQueueTurn,
        kickPersistence: () => this._kickV3RetryDrainer?.(),
        log: this.log,
      }),
    )
    this.log.info('prompt queue coordinator enabled', { baseUrl: promptQueueConfig.baseUrl })
  }

  protected attachTurnLifecycle(refresh: () => Promise<void>, startQueue: () => void): void {
    this.sessions.onAuthError = refresh
    this.sessions.setRepoSnapshotProvider(this._repoWorkspace.getRepoSnapshot.bind(this._repoWorkspace))
    startQueue()
    this.sessions.onSessionDestroyed = (sessionKey) => {
      cancelDisconnectedAskUserForSession(this, sessionKey)
      try {
        this._outboundRing.clear(sessionKey)
        outboundRingSizeBytes.value = this._outboundRing.totalBytes()
      } catch (err) {
        this.log.warn('outbound_ring_clear_failed', { errorType: err instanceof Error ? err.name : typeof err })
      }
      clearCcbLocalAgentPendingForSession(sessionKey)
      void this._remoteSwarmRuntime?.shutdownSession(sessionKey).catch((err) => {
        this.log.warn('remote_swarm_session_shutdown_failed', { errorType: err instanceof Error ? err.name : typeof err })
      })
      this._toolBrokerRuntime?.cancelSessionCalls(sessionKey, 'session_destroyed')
    }
  }
}

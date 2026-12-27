/**
 * One gateway owns the authority consumers and replay state of its turns.
 * The session hooks below use live cutover and broker references: neither
 * can be captured once at construction time.
 */
import { GatewayRuntimeState } from './gatewayRuntimeState.js'
import { createLogger } from './logger.js'
import { outboundRingSizeBytes } from './metrics.js'
import { ModelAuthorityConsumer } from './modelAuthority.js'
import { DispatchAuthorityConsumer, failClosedOnRunningCasMiss, runDurableDispatchAdmission } from './turnDispatchInbox.js'
import { clearCcbLocalAgentPendingForSession } from './ccbLocalAgentCallback.js'
import { cancelDisconnectedAskUserForSession } from './askUserDisconnectedDetach.js'
import { SessionRepoWorkspaceManager } from './sessionRepoWorkspace.js'
import { type SessionManager, persistInterruptedPromptQueueTurn } from './sessionManager.js'
import { PromptQueueCoordinator } from './promptQueueCoordinator.js'
import { HttpPromptQueueClient, readPromptQueueClientConfig } from './promptQueueClient.js'
import type { buildPromptQueueCoordinatorCallbacks } from './routes/autoDreamMountHandlers.js'

type QueueAdapter = typeof buildPromptQueueCoordinatorCallbacks
type QueueDelivery = Pick<Parameters<QueueAdapter>[0],
  'broadcast' | 'direct' | 'sendDispatch' | 'interruptRemoteSwarm'>

export abstract class TurnSessionRuntime extends GatewayRuntimeState {
  abstract sessions: SessionManager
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

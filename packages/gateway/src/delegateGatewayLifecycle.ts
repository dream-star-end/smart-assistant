/** Recovery, notifier and retry wiring for a gateway’s persisted delegate jobs. */
import { formatJobTerminalMarkdown as formatTerminal } from './terminalMarkdown.js'
import { injectPayloadFromJobTerminal as terminalPayload } from './contracts/callbackPolicy.js'
import type { GatewayLifecycleHost } from './gatewayLifecycle.js'
import { getClientSession } from '@openclaude/storage'
import { delegateNotifyTotal, delegateNotifyLatencyMs } from './metrics.js'
import { recoverInterruptedSendToAgentIntents } from './sendToAgentIntentStore.js'
import {
  containerOwnerSetting,
  isDelegateDurableEffective,
  isDelegateInflightSurfaceEffective,
  isDelegateNotifierEffective,
  isDelegateSmEnabled,
  resolveDelegateCallbackOwner,
} from './gatewayRuntimeSettings.js'
import {
  DefaultEngineNotifier,
  writeInlinePushForSession,
  type InlinePushSession,
} from './engineNotifier.js'
import { isAssistantOrchestratorSession } from './assistant/orchestratorGuard.js'
import { resolveParentTapeIngestState, type ParentTapeIngestState } from './delegateNotifyTape.js'
import { delayUntilNextNotifyRetry } from './delegateNotifyDispatch.js'
import { delegateCallbackMessageId, restoreDelegateJobSnapshots } from './delegateCompleter.js'
import { handedOffDelegateRetryDelay, retryHandedOffDelegateNotifies } from './delegateWaitHandoff.js'

const ORIGIN_MESSAGE_PREVIOUSLY_FAILED_CODE = 'ORIGIN_MESSAGE_PREVIOUSLY_FAILED'
const defaultTerminal = {
  formatJobTerminalMarkdown: formatTerminal,
  injectPayloadFromJobTerminal: terminalPayload,
}

/**
 * Reconcile persisted delegate state on gateway boot.
 *
 * When `OC_DELEGATE_SM=1`, `_ensureDelegateJobStore()` reconciles both the job store
 * and the inflight surface (`dropMissingLive: true`). When `OC_DELEGATE_SM=0` but
 * `OC_DELEGATE_INFLIGHT_SURFACE=1` (e.g. commercial containers), no job store is
 * hydrated on boot, so we must still drop non-terminal rows left behind in
 * `delegate-inflight-surface.db` by a prior process while preserving terminal rows.
 */
export async function reconcileDelegateBootState(
  host: Pick<GatewayLifecycleHost, '_ensureDelegateJobStore' | '_ensureDelegateInflightSurface'>,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  if (isDelegateSmEnabled(env)) {
    const store = host._ensureDelegateJobStore()
    if (!isDelegateDurableEffective(env)) {
      await restoreDelegateJobSnapshots(store, env)
    }
    return
  }
  if (isDelegateInflightSurfaceEffective(env)) {
    host._ensureDelegateInflightSurface().rebuildFromJobs([], { dropMissingLive: true })
  }
}

type RecoveryHost = Pick<GatewayLifecycleHost,
  '_delegateJobs'
  | '_deliverInterruptedSendToAgentIntent'
  | '_ensureDurableSendToAgentCallback'
>

export function recoverInterruptedDelegates(this: RecoveryHost) {
  return recoverInterruptedSendToAgentIntents(
    (intent) => this._deliverInterruptedSendToAgentIntent(intent),
    undefined,
    {
      callbackOwner: resolveDelegateCallbackOwner(),
      resolveJob: (jobId) => this._delegateJobs?.snapshotOf(jobId),
      ensureCallback: (job, intent) => this._ensureDurableSendToAgentCallback(job, intent),
    },
  )
}

type NotifierHost = Pick<GatewayLifecycleHost,
  '_delegateJobs'
  | '_engineNotifier'
  | 'injectCronOriginFromTerminal'
  | 'injectSendToAgentCallback'
  | 'sessions'
>

export function ensureEngineNotifier(
  this: NotifierHost,
  { formatJobTerminalMarkdown, injectPayloadFromJobTerminal } = defaultTerminal,
): DefaultEngineNotifier | undefined {
  if (!isDelegateNotifierEffective()) return undefined
  if (this._engineNotifier) return this._engineNotifier
  this._engineNotifier = new DefaultEngineNotifier({
    inlinePush: {
      write: async (event) => {
        if (isAssistantOrchestratorSession(event.parentSessionKey)) {
          return { ok: false, processAlive: false }
        }
        const session = this.sessions?.getByKey?.(event.parentSessionKey) as
          | InlinePushSession
          | undefined
        return writeInlinePushForSession(
          session,
          event,
          formatJobTerminalMarkdown(event),
          undefined,
          {
            isCutoverWindowActive: () => this._delegateJobs?.hasActiveCutoverWindow() === true,
          },
        )
      },
    },
    parentTapeIngestState: async (notifyId, event): Promise<ParentTapeIngestState> =>
      resolveParentTapeIngestState({
        notifyId,
        parentSessionKey: event.parentSessionKey,
        clientMessageId: delegateCallbackMessageId(event.jobId, event.callbackEpoch),
        callbackOriginUserId: event.callbackOriginUserId,
        liveSessionUserId: this.sessions?.getByKey?.(event.parentSessionKey)?.userId,
        envUserId: containerOwnerSetting(),
        loadSession: (peerId, userId) => getClientSession(peerId, userId),
      }),
    resumeInject: {
      inject: async (event) => {
        const result =
          event.callback === 'cron-origin-inject'
            ? await this.injectCronOriginFromTerminal(event)
            : await this.injectSendToAgentCallback({
                parentSessionKey: event.parentSessionKey,
                jobId: event.jobId,
                agentId: event.agentId || 'unknown',
                goal: event.goal || '',
                ...injectPayloadFromJobTerminal(event),
                userId: event.callbackOriginUserId,
                clientMessageId: delegateCallbackMessageId(event.jobId, event.callbackEpoch),
                once: true,
              })
        if (result.kind === 'injected') return { ok: true }
        if (
          result.kind === 'retryable_failure' &&
          result.code === ORIGIN_MESSAGE_PREVIOUSLY_FAILED_CODE
        ) {
          return { ok: false, failureClass: 'transport' as const, previouslyFailed: true }
        }
        if (result.kind === 'retryable_failure' && result.code === 'ORIGIN_SESSION_BUSY') {
          return { ok: false, failureClass: 'internal' as const, busy: true }
        }
        if (result.kind === 'fallback') {
          return { ok: false, failureClass: 'transport' as const, gone: true }
        }
        return { ok: false, failureClass: 'transport' as const }
      },
    },
    onSample: (sample) => {
      delegateNotifyTotal.inc({
        lane: sample.lane,
        ok: sample.ok ? '1' : '0',
        degraded: sample.degraded ? '1' : '0',
      })
      delegateNotifyLatencyMs.observe(sample.latencyMs, { lane: sample.lane })
    },
  })
  return this._engineNotifier
}

type RetryHost = Pick<GatewayLifecycleHost,
  '_activeSendToAgentCallbacks'
  | '_armNotifyRetryScheduler'
  | '_delegateJobs'
  | '_drainFlagOffCronOriginNotifies'
  | '_ensureDurableSendToAgentCallback'
  | '_notifyRetryTimer'
  | '_retryDelegateNotifies'
  | '_shuttingDown'
  | 'log'
>

export function _armNotifyRetryScheduler(this: RetryHost): void {
  if (this._notifyRetryTimer) {
    clearTimeout(this._notifyRetryTimer)
    this._notifyRetryTimer = undefined
  }
  if (this._shuttingDown || !this._delegateJobs) return
  const notifierOn = isDelegateNotifierEffective()
  const handoffDelay = notifierOn ? undefined : handedOffDelegateRetryDelay(this._delegateJobs)
  const cronDelay = !notifierOn && isDelegateDurableEffective()
    ? delayUntilNextNotifyRetry(this._delegateJobs, Date.now(), {
        callbacks: ['cron-origin-inject'],
        skipLegacyCron: true,
      })
    : undefined
  const delay = notifierOn
    ? delayUntilNextNotifyRetry(this._delegateJobs)
    : [handoffDelay, cronDelay].filter((value): value is number => value !== undefined).sort((a, b) => a - b)[0]
  if (delay == null) return
  this._notifyRetryTimer = setTimeout(() => {
    this._notifyRetryTimer = undefined
    const work = notifierOn
      ? this._retryDelegateNotifies({ dueOnly: true })
      : Promise.all([
          this._drainFlagOffCronOriginNotifies({ dueOnly: true }),
          retryHandedOffDelegateNotifies(this),
        ])
    void work.finally(() => {
      if (!this._shuttingDown) this._armNotifyRetryScheduler()
    })
  }, delay)
  this._notifyRetryTimer.unref()
}

/** Per-gateway delegation controls. Admission, cancellation and notification
 * must all reference the same owner as trace waits and durable callbacks. */
import { reconcileDelegateBootState, recoverInterruptedDelegates, ensureEngineNotifier, _armNotifyRetryScheduler } from './delegateGatewayLifecycle.js'
import { clientSessionIsActive } from '@openclaude/storage'
import type { DelegateRuntimeHost } from './delegate/runtimeTypes.js'
import type { DelegateCancelHost } from './delegateCancel.js'
import { bindClientBackgroundWork } from './delegateSessionWork.js'
import {
  handleInternalUltraConsent,
  handleInternalSessionBackgroundState,
  handleInternalSessionDelegateCancel,
  handleInternalSessionBgCmdCancel,
} from './routes/sessionBackgroundRoute.js'
import {
  type DelegateGuardHost,
  _checkDelegateResourceGate,
  _formatDelegateConcurrencyReject,
  _registerActiveDelegation,
  _interruptDelegationsForParent,
  _liveMainSessionForClient,
  _catalogEngineForModel,
  _loadClientSession,
  _parentEngineForCollabSession,
  _collaborationCapabilityFields,
  _consultWaitMs,
  _consultJobFailedState,
  _consultStillLive,
} from './delegateGuard.js'
import {
  type DelegateSupervisionHost,
  _ensureDelegateInflightSurface,
  _projectDelegateInflightFromJob,
  _forgetDelegateInflight,
  _dropDelegateInflightSurface,
  _touchDelegateInflightSurface,
  _armDelegateReconcileFollowup,
  _armDelegateReaper,
  _delegateRunnerIdle,
  _delegateChildAlive,
  _forgetEvictedDelegateResumes,
  _completeDelegateResumeClaim,
  _persistAndCloseDelegateJobs,
} from './delegateSupervision.js'
import {
  type DelegateCallbacksHost,
  retryCronOriginNotifies,
  _dispatchDelegateNotify,
  _adoptOrphanedStdoutWaitDelegates,
  _retryDelegateNotifies,
  _persistSendToAgentIntent,
  _deliverInterruptedSendToAgentIntent,
  _persistInterruptedSendToAgentCallbacks,
  _ensureDurableSendToAgentCallback,
  handleCcbLocalAgentNotification,
  handleCcbLocalAgentDelivered,
  flushCcbLocalAgentPendingOnFinalize,
  queueCcbLocalAgentInject,
  injectCcbLocalAgentCallback,
  tryCcbLocalAgentCallbackDispatch,
  _queueSendToAgentCallback,
  injectSendToAgentCallback,
  trySendToAgentCallbackDispatch,
  _sendToAgentCallbackTurnAlreadyQueued,
} from './delegateCallbacks.js'

import {
  _isDelegateHttpPath, _hasValidDelegateContext, _ensureDelegateJobStore, _resolveDelegateParentEngine,
  _resolveDelegateProgressTarget, _resolveDelegateParent, _markDelegateAncestorActivity,
  handleDelegateTask, _delegateResultToHttp, handleDelegateWait, _runDelegateTask,
  _runDelegateTaskCore, _runTaskboardDelegate, _readDelegateMemoryPressure, _tryReserveDelegateSlot,
  _releaseDelegateSlot, _waitForDelegateCapacity, _releasePreadmittedDelegateCapacity,
  _admitDelegateCreate, _applyDelegateCapacityReject,
} from './delegateRuntime.js'
import { getDelegateMaxConcurrent, getDelegateReviewReservedSlots } from './delegateCapacity.js'
import { advisorAdmissionDefaults, assistantDelegation } from './delegateRuntime.js'

/** Limits are hot settings; never snapshot them on the first request. */
export const delegationPolicy = {
  advisorAdmissionDefaults,
  assistantDelegation,
  get concurrency() { return getDelegateMaxConcurrent() },
  get reviewSlots() { return getDelegateReviewReservedSlots() },
}

export type DelegationOwner = DelegateRuntimeHost & DelegateGuardHost & DelegateSupervisionHost & DelegateCallbacksHost
  & Parameters<typeof reconcileDelegateBootState>[0] & ThisParameterType<typeof recoverInterruptedDelegates>
  & ThisParameterType<typeof ensureEngineNotifier> & ThisParameterType<typeof _armNotifyRetryScheduler>

export function bindDelegatedWork(owner: DelegationOwner) {
  return {
    // Reconcile the persisted jobs before any intent can be replayed.
    async recoverAtBoot() {
      await reconcileDelegateBootState(owner)
      return recoverInterruptedDelegates.call(owner)
    },
    ensureEngineNotifier: ensureEngineNotifier.bind(owner),
    armNotifyRetryScheduler: _armNotifyRetryScheduler.bind(owner),
    isDelegateHttpPath: _isDelegateHttpPath.bind(owner),
    hasValidDelegateContext: _hasValidDelegateContext.bind(owner),
    ensureDelegateJobStore: _ensureDelegateJobStore.bind(owner),
    resolveDelegateParentEngine: _resolveDelegateParentEngine.bind(owner),
    resolveDelegateProgressTarget: _resolveDelegateProgressTarget.bind(owner),
    resolveDelegateParent: _resolveDelegateParent.bind(owner),
    markDelegateAncestorActivity: _markDelegateAncestorActivity.bind(owner),
    handleDelegateTask: handleDelegateTask.bind(owner),
    delegateResultToHttp: _delegateResultToHttp.bind(owner),
    handleDelegateWait: handleDelegateWait.bind(owner),
    runDelegateTask: _runDelegateTask.bind(owner),
    runDelegateTaskCore: _runDelegateTaskCore.bind(owner),
    runTaskboardDelegate: _runTaskboardDelegate.bind(owner),
    readDelegateMemoryPressure: _readDelegateMemoryPressure.bind(owner),
    tryReserveDelegateSlot: _tryReserveDelegateSlot.bind(owner),
    releaseDelegateSlot: _releaseDelegateSlot.bind(owner),
    waitForDelegateCapacity: _waitForDelegateCapacity.bind(owner),
    releasePreadmittedDelegateCapacity: _releasePreadmittedDelegateCapacity.bind(owner),
    admitDelegateCreate: _admitDelegateCreate.bind(owner),
    applyDelegateCapacityReject: _applyDelegateCapacityReject.bind(owner),
    client: bindClientBackgroundWork(clientSessionIsActive),
    // Kept separate from the active-user-filtered client projection.
    verifiedSessionRoutes: Object.freeze({
      handleInternalUltraConsent,
      handleInternalSessionBackgroundState,
      handleInternalSessionDelegateCancel,
      handleInternalSessionBgCmdCancel,
    }),
    // Read mutable maps on each cancellation, not while the gateway is constructed.
    cancelHost(): DelegateCancelHost {
      return {
        traceHost: owner,
        delegateJobs: () => owner._delegateJobs,
        delegateInflightSurface: () => owner._ensureDelegateInflightSurface(),
        sessions: owner.sessions,
        _delegateQueueWaiters: owner._delegateQueueWaiters,
        _activeDelegationsByParent: owner._activeDelegationsByParent,
        _interruptDelegationsForParent: (key) => owner._interruptDelegationsForParent(key),
      }
    },
    retryCronOriginNotifies,
    checkDelegateResourceGate: _checkDelegateResourceGate.bind(owner),
    formatDelegateConcurrencyReject: _formatDelegateConcurrencyReject.bind(owner),
    registerActiveDelegation: _registerActiveDelegation.bind(owner),
    interruptDelegationsForParent: _interruptDelegationsForParent.bind(owner),
    liveMainSessionForClient: _liveMainSessionForClient.bind(owner),
    catalogEngineForModel: _catalogEngineForModel.bind(owner),
    loadClientSession: _loadClientSession.bind(owner),
    parentEngineForCollabSession: _parentEngineForCollabSession.bind(owner),
    collaborationCapabilityFields: _collaborationCapabilityFields.bind(owner),
    consultWaitMs: _consultWaitMs.bind(owner),
    consultJobFailedState: _consultJobFailedState.bind(owner),
    consultStillLive: _consultStillLive.bind(owner),
    ensureDelegateInflightSurface: _ensureDelegateInflightSurface.bind(owner),
    projectDelegateInflightFromJob: _projectDelegateInflightFromJob.bind(owner),
    forgetDelegateInflight: _forgetDelegateInflight.bind(owner),
    dropDelegateInflightSurface: _dropDelegateInflightSurface.bind(owner),
    touchDelegateInflightSurface: _touchDelegateInflightSurface.bind(owner),
    armDelegateReconcileFollowup: _armDelegateReconcileFollowup.bind(owner),
    armDelegateReaper: _armDelegateReaper.bind(owner),
    delegateRunnerIdle: _delegateRunnerIdle.bind(owner),
    delegateChildAlive: _delegateChildAlive.bind(owner),
    forgetEvictedDelegateResumes: _forgetEvictedDelegateResumes.bind(owner),
    completeDelegateResumeClaim: _completeDelegateResumeClaim.bind(owner),
    persistAndCloseDelegateJobs: _persistAndCloseDelegateJobs.bind(owner),
    dispatchDelegateNotify: _dispatchDelegateNotify.bind(owner),
    adoptOrphanedStdoutWaitDelegates: _adoptOrphanedStdoutWaitDelegates.bind(owner),
    retryDelegateNotifies: _retryDelegateNotifies.bind(owner),
    persistSendToAgentIntent: _persistSendToAgentIntent.bind(owner),
    deliverInterruptedSendToAgentIntent: _deliverInterruptedSendToAgentIntent.bind(owner),
    persistInterruptedSendToAgentCallbacks: _persistInterruptedSendToAgentCallbacks.bind(owner),
    ensureDurableSendToAgentCallback: _ensureDurableSendToAgentCallback.bind(owner),
    handleCcbLocalAgentNotification: handleCcbLocalAgentNotification.bind(owner),
    handleCcbLocalAgentDelivered: handleCcbLocalAgentDelivered.bind(owner),
    flushCcbLocalAgentPendingOnFinalize: flushCcbLocalAgentPendingOnFinalize.bind(owner),
    queueCcbLocalAgentInject: queueCcbLocalAgentInject.bind(owner),
    injectCcbLocalAgentCallback: injectCcbLocalAgentCallback.bind(owner),
    tryCcbLocalAgentCallbackDispatch: tryCcbLocalAgentCallbackDispatch.bind(owner),
    queueSendToAgentCallback: _queueSendToAgentCallback.bind(owner),
    injectSendToAgentCallback: injectSendToAgentCallback.bind(owner),
    trySendToAgentCallbackDispatch: trySendToAgentCallbackDispatch.bind(owner),
    sendToAgentCallbackTurnAlreadyQueued: _sendToAgentCallbackTurnAlreadyQueued.bind(owner),
  }
}

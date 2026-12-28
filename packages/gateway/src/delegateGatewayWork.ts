/** Per-gateway delegation controls. Admission, cancellation and notification
 * must all reference the same owner as trace waits and durable callbacks. */
import { clientSessionIsActive } from '@openclaude/storage'
import type { DelegateRuntimeHost } from './delegate/runtimeTypes.js'
import type { DelegateCancelHost } from './delegateCancel.js'
import { bindClientBackgroundWork } from './delegateSessionWork.js'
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

export type DelegationOwner = DelegateRuntimeHost & DelegateGuardHost & DelegateSupervisionHost & DelegateCallbacksHost

export function bindDelegatedWork(owner: DelegationOwner) {
  return {
    client: bindClientBackgroundWork(clientSessionIsActive),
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

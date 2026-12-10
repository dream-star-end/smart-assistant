/**
 * Zero-DOM ChatSocketCore entrypoint (`@openclaude/client-core/chat/socketCore/index`).
 * Note: R2 architecture gate forbids `export *` in any `index.ts`; all exports here are explicit.
 */
export type { ChatStatusClass } from '../pure'
export { recoverySkippedNotice } from '../recoveryNotices'
export type { TransientNotice } from '../recoveryNotices'
export {
  automaticTurnRecoveryTarget,
  exactUserReplayPayload,
  interruptedContinuationIdentity,
  interruptedContinuationTarget,
  messageAttemptIdempotencyKey,
  nextStreamRenderCostMs,
  preciseRetryEligible,
  streamNotifyWindowMs,
} from '../socket/pureHelpers'
export { ChatSocketCore } from './chatSocketCore'
export {
  cancelWsAuthRecoveryInSocket,
  clearReconnectTimersInSocket,
  notifyNetworkOfflineFlow,
  notifyNetworkOnlineFlow,
  notifyTabVisibleFlow,
  openSocketConnection,
  probeWsAliveOnSocket,
  retryConnectNowFlow,
  safeWsSendOnSocket,
  setGateReadyOnSocket,
  startWsAuthRecoveryInSocket,
  teardownSocketOnStop,
} from './connectionTransport'
export {
  applyControlReceiptFrame,
  collectTransportPendingOfflineSummary,
  countTransportPendingOfflineItems,
  enqueueControlItem,
  flushAllRepoBindsOnSocket,
  flushRepoBindForSession,
  hasSessionSteerHold,
  kickControlPumpFlow,
  kickDispatchPumpFlow,
  maybeClearPendingRepoBindOnSocket,
  persistControlItem,
  pumpPendingDispatchesFlow,
  resetControlsForReplayInSocket,
  resetUnadmittedDispatchesForReplayInSocket,
  respondPermissionFlow,
  sendRepoBindControl,
  sendRepoUnbindControl,
  settleControlItem,
  stopTurnFlow,
  tryEnqueueOfflineItem,
} from './controlAndOfflineQueue'
export {
  MODEL_SWITCH_CANCELLED_MESSAGE,
  authorizeQueuedModelSwitch,
  commitAuthorizedModelSwitchDispatch,
} from './modelSwitchCostDispatch'
export type { QueueCostDeps } from './modelSwitchCostDispatch'
export {
  bufferStampedFrameDuringDurableHydration,
  createSocketFrameEffects,
  deferTapeCommitFinalTimer,
  dispatchOutboundFrame,
} from './outboundFramePump'
export {
  claimQueuedMessageForSteer,
  dispatchInboundPayload,
  editQueuedMessageInSession,
  ensureGenPlaceholderRow,
  ensureServerSessionOnceFlow,
  retryUserMessageFlow,
  sendQueuedMessageNow,
  sendUserMessageFlow,
} from './outboundSendAndRetry'
export type { SendMessageParams } from './outboundSendAndRetry'
export {
  adoptCronOriginTurnInSocket,
  adoptMasterAutomaticRecoveryTurn,
  adoptPendingAutomaticRecoveryFromHistory,
  autoContinueEmptyTurnFlow,
  autoRecoverTerminalTurnFlow,
  clearAutoContinueInFlightByIdem,
  continueInterruptedTurnFlow,
  dispatchTurnRecoveryMessage,
} from './recoveryController'
export {
  clearPendingDispatchForSocket,
  confirmDispatchAdmissionForSocket,
  finishDispatchForSocket,
  shouldIgnoreStaleTurnAck,
} from './steerDispatchOwnership'
export {
  LIVE_JOURNAL_MAX_MS,
  LIVE_JOURNAL_MAX_PAGES,
  LIVE_JOURNAL_OPEN_CURSOR,
  NOTIFY_FALLBACK_MS,
  RECOVERY_ADOPTION_GRACE_MS,
  RECOVERY_DECISION_GRACE_MS,
  STREAM_NOTIFY_COST_FACTOR,
  STREAM_NOTIFY_MAX_MS,
  STREAM_NOTIFY_MS,
  TAPE_COMMIT_FINAL_GRACE_MS,
  UNPUBLISHED_TAPE_RETRY_DELAYS_MS,
  UNPUBLISHED_TAPE_RETRY_MAX_MS,
  WS_PATH,
} from './types'
export type {
  AuthorizeSwitchLike,
  ChatSnapshot,
  ChatSocketCoreDeps,
  ChatSocketDeps,
  ChatSocketHostAdapter,
  ClaimedQueuedSteer,
  ClearSendingOptions,
  ClientDeviceClass,
  ConfirmOptsLike,
  DispatchStatus,
  DurableFrameSeqCheckpointEntry,
  DurableJournalCheckpoint,
  InterruptedContinuationTarget,
  OfflineItem,
  PendingPingState,
  PendingRecoveryErrorEntry,
  QueuedSteerClaimHandle,
  ReleaseQueuedSteerOptions,
  RuntimeLifecycleEvent,
  ServerMessagesArchive,
  SnapshotApplyContext,
  SocketCoreCtx,
  SocketCtx,
  SwitchAuthorizationLike,
  UnpublishedTapeRetryState,
} from './types'

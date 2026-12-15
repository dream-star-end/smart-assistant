import { assistantPromptProjector } from './assistant/promptProjector.js'
import {
  broadcastAssistantInflightToWsClients,
  buildAssistantRoutesIo,
  loadDecisionRouter,
  registerAssistantTerminalHook,
} from './assistant/runtime.js'
import { registerAssistantPromptProjector } from './promptSlots.js'
import { ASSISTANT_DEFAULT_MODEL_MAP, type SysAssistantInflight, withUserError } from '@openclaude/protocol'
import {
  activeSystemHelpAttemptBinding,
  activeSystemHelpAttemptContextFile,
  getSystemHelpRelay,
  installSystemHelpRelay,
  type GatewayPortAuthority,
} from './systemHelpRelay.js'
import { resolveGatewayListen } from './gatewayBind.js'
import { handleSystemHelpLocal } from './systemHelpHttp.js'
import { createGatewayRemoteSwarmRuntime, createGatewayToolBrokerRuntime, handleGatewayRemoteSwarmHttp, interruptGatewayRemoteSwarmSession, isGatewayToolBrokerSelfhostEnabled, reconcileGatewayRemoteSwarmOnBoot, setDefaultRemoteSwarmRuntimeFactory, type GatewayToolBrokerRuntime, type RemoteSwarmRuntime, type ToolBrokerApprovalBridge } from './remoteSwarmLocal.js'
import { bindNativeHookAdmission } from './nativeHookAdmission.js'
import { observeNativeDelegation } from './engine/nativeDelegation.js'
import { handleToolBrokerLocalHttp } from './routes/toolBrokerLocalRoute.js'
import type { ToolBrokerWireFrame } from '@openclaude/protocol/exec-env'
import { createTaskboardPreflight } from './taskboard/stagePreflight.js'
import { runSessionPreheat, validateEnginePreheatBody } from './sessionPreheat.js'
export { runSessionPreheat, validateEnginePreheatBody }
export type { EnginePreheatBody, EnginePreheatValidation, SessionPreheatHost } from './sessionPreheat.js'
import type { GatewayFilePolicyPort, LocalExecutionPort, SessionPreheatPort } from './contracts/gatewayPorts.js'
import type { GatewayHttpIo } from './routes/httpIo.js'
export { _buildHealthzDeps } from './routes/system.js'
import type { PreAuthRoutesIo } from './routes/preAuth.js'
import type { PlatformRoutesIo } from './routes/platform.js'
import type { SystemRoutesIo } from './routes/system.js'
import type { AppConfigRoutesIo } from './routes/appConfig.js'
import type { AgentRoutesIo } from './routes/agents.js'
import type { WorkspaceApiRoutesIo } from './routes/workspaceApi.js'
import type { ClientSessionsHttpIo } from './routes/clientSessions.js'
export { _parseHistoryRevisionCursor, filterUserVisibleLiveSessions, _parseArchiveQuery, _immutableRecordIdHeaders } from './routes/clientSessions.js'
import {
  GATEWAY_OAUTH_PROVIDERS,
  buildPromptQueueCoordinatorCallbacks,
  collectAvailableMcpToolNames,
  createGatewayToolBrokerApprovalBridge,
  lookupGatewayIdempotencyEntry,
  mapLocalExecutionRejectCodeToHttp,
  type GatewayIdempotencyEntry,
  type OAuthProviderConfig,
} from './routes/autoDreamMountHandlers.js'
import { buildAppConfigRoutesIo, buildClientSessionsIo, buildPlatformRoutesIo, buildPreAuthRoutesIo, buildSystemRoutesIo, buildWorkspaceApiRoutesIo } from './routes/gatewayRouteIoHandlers.js'
import { buildAgentRoutesIo, readJsonBodySafe, syncMarketplaceHubSafe } from './routes/skillEvalHandlers.js'
export { collectAvailableMcpToolNames }
import { randomBytes } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse, createServer } from 'node:http'
import { disposeStandbyCc5ToolHostPool, prewarmStandbyCc5ToolHost } from './cc5ToolHost.js'
import { CC5_AUTHORITY_KEYRING_FILE } from './execEnv/remoteToolPrimitives.js'
import type { ChannelAdapter } from '@openclaude/plugin-sdk'
import { type InboundFrame, type OutboundMessage, shouldServeInline, type JobTerminal } from '@openclaude/protocol'
import { getDelegateMaxConcurrent, getDelegateReviewReservedSlots } from './delegateCapacity.js'
import { ContainerPreviewHandler } from './containerPreview.js'
import { PromptQueueCoordinator, type PromptQueueDispatchRequest, type PromptQueueSessionContext, type PromptQueueTurnLifecycle } from './promptQueueCoordinator.js'
import type { AgentSession, PromptQueueExecutionFence } from './sessionManager.js'
import { HttpPromptQueueClient, readPromptQueueClientConfig } from './promptQueueClient.js'
import { type AgentDef, type AgentsConfig, type OpenClaudeConfig, SkillDraftStore, TaskStore, paths, readAgentsConfig, readConfig, runRuntimeHygieneGc } from '@openclaude/storage'
import { DETACHED_ASK_USER_TTL_MS, buildDetachedAskUserAnswerMessageId, type pendingFromDetachedAskUserMessage } from './detachedAskUser.js'
import type { AskUserWaiter, AskUserWaiterAnswer } from './askUserWaiter.js'
import { filterUserVisibleAgentsForManagement, filterUserVisibleRoutesForManagement, userVisibleDefaultAgentId } from './agentVisibility.js'
import type { AdvisorConsultStore } from './advisorConsultStore.js'
import type { AdvisorConfigStore } from './advisorConfigStore.js'
import type { SessionStreamEvent } from './ccbMessageParser.js'
import { type SkillTrainRun, SkillTrainJobStore } from './skillTrainJobs.js'
import { type SkillEvalRun, SkillEvalJobStore } from './skillEvalJobs.js'
import { SkillEvalGenJobStore, type SkillEvalGenRun } from './skillEvalGenJobs.js'
import type { GenSessionExcerpt } from './skillEvalGen.js'
import type { FeedbackScenario } from './skillTrain.js'
import type { WebSocket, WebSocketServer } from 'ws'
import type { CronScheduler, CronDeliveryContext, CronJob } from './cron.js'
import type { CronProjectPorts } from './cronProject.js'
import type { CronOriginFireResult } from './cronOriginSession.js'
import { clearCcbLocalAgentPendingForSession, type CcbLocalAgentNotification } from './ccbLocalAgentCallback.js'
import type { SendToAgentIntent } from './sendToAgentIntentStore.js'
import type { PatrolEngine } from './taskboard/patrol.js'
import { projectTaskboardRunSnapshots } from './taskboard/runSnapshots.js'
import { postInboxMessage } from './v3InboxPost.js'
import type { DelegateProgressRouting } from './delegateProgress.js'
import type { DelegateTimeoutConfig } from './delegateTimeout.js'
import type { DelegateJobStore, DelegateJobHttpResult, DelegateJobSnapshot } from './delegateJobs.js'
import type { DelegateResumeRegistry } from './delegateResume.js'
import type { DelegateInflightSurfaceStore } from './delegateInflightSurface.js'
import type { DefaultEngineNotifier } from './engineNotifier.js'
import type { parseParentEngine } from './jobTerminal.js'
import type { acquireDelegateGrokRoute } from './delegateGrokRoute.js'
import type { acquireDelegateAntigravityRoute } from './delegateAntigravityRoute.js'
import type { defaultDelegateEngineBilling, DelegateEngineBillingClient } from './delegateEngineBilling.js'
import type { AdvisorAdmitRouteOk } from './advisorCodexRoute.js'
import type { DelegateOwnerTurnLocator } from './delegateLateCompletion.js'
import { createLogger } from './logger.js'
import { outboundRingEvictedTotal, outboundRingSizeBytes } from './metrics.js'
import { RateLimiter } from './rateLimit.js'
import { DEFAULT_RING_CONFIG, OutboundRingBuffer, type EvictionStats } from './outboundRing.js'
import { Router } from './router.js'
import { RunLog } from './runLog.js'
import { SessionRepoWorkspaceManager, type SessionRepoBindFrame, type SessionRepoStatusOut } from './sessionRepoWorkspace.js'
import { SessionManager, persistInterruptedPromptQueueTurn } from './sessionManager.js'
import type { WebhookRouter } from './webhooks.js'
import type { ToolFailureReporter } from './v3ToolFailureReporter.js'
import type { SkillShadowReporter } from './skillShadowReporter.js'
import { ModelAuthorityConsumer, isEngineLocalTurnExempt, type ConnectionAuthorityContext } from './modelAuthority.js'
import { DispatchAuthorityConsumer, type DispatchTurnContext, type admitTurnDispatch } from './turnDispatchInbox.js'
import type { RuntimeRecycleDrainCoordinator } from './runtimeRecycleDrain.js'
import { localExecutionRejectCode, type LocalExecutionRejectCode } from './modelCatalogClient.js'
import { runtimeConfigClient, type RuntimeConfigClient } from './runtimeConfigClient.js'
import { AutoDreamService, formatAutoDreamReceipt, type AutoDreamModelRun } from './autoDream.js'
import { AutoDreamOptimizerService, type AutoDreamAuditDataset, type AutoDreamOptimizerModelRun, type AutoDreamOptimizerProposal } from './autoDreamOptimizer.js'
import { AutoDreamOptimizerClient } from './autoDreamOptimizerClient.js'
import { GATEWAY_PENDING_PERMISSION_TTL_MS } from './pendingPermissionSnapshot.js'
import { type AgentHandlersHost, handleAgentsCollection as handleAgentsCollectionImpl, handleAgentItem as handleAgentItemImpl, handlePersona as handlePersonaImpl, handleMemory as handleMemoryImpl, handleMemoryUsage as handleMemoryUsageImpl, handleMemoryContext as handleMemoryContextImpl, handleAutoDreamReport as handleAutoDreamReportImpl, handleAutoDreamOptimizer as handleAutoDreamOptimizerImpl, handleAutoDreamOptimizerCancel as handleAutoDreamOptimizerCancelImpl, handleAutoDreamOptimizerProposal as handleAutoDreamOptimizerProposalImpl, handleMemoryFile as handleMemoryFileImpl, _loadAutoDreamAuditDataset as _loadAutoDreamAuditDatasetImpl, _runAutoDreamOptimizerModel as _runAutoDreamOptimizerModelImpl, _hydrateAutoDreamOptimizerProposals as _hydrateAutoDreamOptimizerProposalsImpl, _applyAutoDreamOptimizerProposal as _applyAutoDreamOptimizerProposalImpl, _runAutoDreamModel as _runAutoDreamModelImpl } from './agentHandlers.js'
import { type SkillHandlersHost, handleSkillsList as handleSkillsListImpl, handleSkillItem as handleSkillItemImpl, handleUserSkillsList as handleUserSkillsListImpl, _handleUserSkillFiles as _handleUserSkillFilesImpl, _handleUserSkillHistory as _handleUserSkillHistoryImpl, _handleUserSkillRestore as _handleUserSkillRestoreImpl, validateSkillAgentScopeInput as validateSkillAgentScopeInputImpl, handleUserSkillItem as handleUserSkillItemImpl, _handleSkillEvalsFile as _handleSkillEvalsFileImpl, _handleSkillEvalStart as _handleSkillEvalStartImpl, _handleSkillEvalRunStatus as _handleSkillEvalRunStatusImpl, _handleSkillEvalGenStart as _handleSkillEvalGenStartImpl, _handleSkillEvalGenStatus as _handleSkillEvalGenStatusImpl, _handleReleaseJobStatus as _handleReleaseJobStatusImpl, _runSkillEvalGen as _runSkillEvalGenImpl, _skillEvalTurn as _skillEvalTurnImpl, _runSkillEval as _runSkillEvalImpl, _startSkillAutoRegression as _startSkillAutoRegressionImpl, _skillAutoRegressionTick as _skillAutoRegressionTickImpl, _collectSkillFeedbackScenarios as _collectSkillFeedbackScenariosImpl, _handleSkillTrainStart as _handleSkillTrainStartImpl, _handleSkillTrainList as _handleSkillTrainListImpl, _handleSkillTrainRun as _handleSkillTrainRunImpl, _handleSkillTrainDrafts as _handleSkillTrainDraftsImpl, _handleSkillTrainDraftItem as _handleSkillTrainDraftItemImpl, _handleSkillTrainComment as _handleSkillTrainCommentImpl, _handleSkillTrainMerge as _handleSkillTrainMergeImpl } from './skillHandlers.js'
import { type DelegateCallbacksHost, _dispatchDelegateNotify as _dispatchDelegateNotifyImpl, _adoptOrphanedStdoutWaitDelegates as _adoptOrphanedStdoutWaitDelegatesImpl, _retryDelegateNotifies as _retryDelegateNotifiesImpl, _persistSendToAgentIntent as _persistSendToAgentIntentImpl, _deliverInterruptedSendToAgentIntent as _deliverInterruptedSendToAgentIntentImpl, _persistInterruptedSendToAgentCallbacks as _persistInterruptedSendToAgentCallbacksImpl, _ensureDurableSendToAgentCallback as _ensureDurableSendToAgentCallbackImpl, handleCcbLocalAgentNotification as handleCcbLocalAgentNotificationImpl, handleCcbLocalAgentDelivered as handleCcbLocalAgentDeliveredImpl, flushCcbLocalAgentPendingOnFinalize as flushCcbLocalAgentPendingOnFinalizeImpl, queueCcbLocalAgentInject as queueCcbLocalAgentInjectImpl, injectCcbLocalAgentCallback as injectCcbLocalAgentCallbackImpl, tryCcbLocalAgentCallbackDispatch as tryCcbLocalAgentCallbackDispatchImpl, _queueSendToAgentCallback as _queueSendToAgentCallbackImpl, injectSendToAgentCallback as injectSendToAgentCallbackImpl, trySendToAgentCallbackDispatch as trySendToAgentCallbackDispatchImpl, _sendToAgentCallbackTurnAlreadyQueued as _sendToAgentCallbackTurnAlreadyQueuedImpl } from './delegateCallbacks.js'
import { type DelegateSupervisionHost, _ensureDelegateInflightSurface as _ensureDelegateInflightSurfaceImpl, _projectDelegateInflightFromJob as _projectDelegateInflightFromJobImpl, _forgetDelegateInflight as _forgetDelegateInflightImpl, _dropDelegateInflightSurface as _dropDelegateInflightSurfaceImpl, _touchDelegateInflightSurface as _touchDelegateInflightSurfaceImpl, _armDelegateReconcileFollowup as _armDelegateReconcileFollowupImpl, _armDelegateReaper as _armDelegateReaperImpl, _delegateRunnerIdle as _delegateRunnerIdleImpl, _delegateChildAlive as _delegateChildAliveImpl, _forgetEvictedDelegateResumes as _forgetEvictedDelegateResumesImpl, _completeDelegateResumeClaim as _completeDelegateResumeClaimImpl, _persistAndCloseDelegateJobs as _persistAndCloseDelegateJobsImpl } from './delegateSupervision.js'
import { type DelegateRuntimeHost, type DelegateTaskResult, _isDelegateHttpPath as _isDelegateHttpPathImpl, _hasValidDelegateContext as _hasValidDelegateContextImpl, _ensureDelegateJobStore as _ensureDelegateJobStoreImpl, _resolveDelegateParentEngine as _resolveDelegateParentEngineImpl, _resolveDelegateProgressTarget as _resolveDelegateProgressTargetImpl, _resolveDelegateParent as _resolveDelegateParentImpl, _markDelegateAncestorActivity as _markDelegateAncestorActivityImpl, handleDelegateTask as handleDelegateTaskImpl, _delegateResultToHttp as _delegateResultToHttpImpl, handleDelegateWait as handleDelegateWaitImpl, _runDelegateTask as _runDelegateTaskImpl, _runDelegateTaskCore as _runDelegateTaskCoreImpl, _runTaskboardDelegate as _runTaskboardDelegateImpl, _readDelegateMemoryPressure as _readDelegateMemoryPressureImpl, _tryReserveDelegateSlot as _tryReserveDelegateSlotImpl, _releaseDelegateSlot as _releaseDelegateSlotImpl, _waitForDelegateCapacity as _waitForDelegateCapacityImpl, _releasePreadmittedDelegateCapacity as _releasePreadmittedDelegateCapacityImpl, _admitDelegateCreate as _admitDelegateCreateImpl, _applyDelegateCapacityReject as _applyDelegateCapacityRejectImpl } from './delegateRuntime.js'
import { type AdvisorHandlersHost, advisorConsultStore as advisorConsultStoreImpl, _ensureConsultBillingProjection as _ensureConsultBillingProjectionImpl, advisorConfigStore as advisorConfigStoreImpl, _projectAdvisorConsultSettled as _projectAdvisorConsultSettledImpl, _adviceFromConsult as _adviceFromConsultImpl, _advisorSessionKey as _advisorSessionKeyImpl, _closeStaleConsult as _closeStaleConsultImpl, _presentConsultBody as _presentConsultBodyImpl, _presentExistingConsult as _presentExistingConsultImpl, _freezeAdvisorTurn as _freezeAdvisorTurnImpl, _invocationFromLiveConsultTool as _invocationFromLiveConsultToolImpl, handleConsultAdvisor as handleConsultAdvisorImpl, _loadConsultHistoryTape as _loadConsultHistoryTapeImpl, _resolveAdvisorConsultExecution as _resolveAdvisorConsultExecutionImpl, _spawnCcbAdvisorConsult as _spawnCcbAdvisorConsultImpl, _advisorConsultRouteOverride as _advisorConsultRouteOverrideImpl, _spawnAdvisorConsult as _spawnAdvisorConsultImpl } from './advisorHandlers.js'
import { type AskUserPermissionsHost, DISCONNECTED_ASK_USER_DETACH_MS, __setDisconnectedAskUserDetachMsForTests, cancelDisconnectedAskUserForSession, handlePermissionResponse as handlePermissionResponseImpl, _broadcastPermissionSettled as _broadcastPermissionSettledImpl, handleEngineAskUser as handleEngineAskUserImpl, _finishInWindowAskUserWait as _finishInWindowAskUserWaitImpl, _compensateInWindowAskUserAnswer as _compensateInWindowAskUserAnswerImpl, _persistDetachedAskUserCard as _persistDetachedAskUserCardImpl, _patchDetachedAskUserResolved as _patchDetachedAskUserResolvedImpl, _loadDetachedAskUserCard as _loadDetachedAskUserCardImpl, _hydrateDetachedAskUserPending as _hydrateDetachedAskUserPendingImpl, _submitDetachedAskUserAnswer as _submitDetachedAskUserAnswerImpl, _forceDenyPendingPermission as _forceDenyPendingPermissionImpl, _reapCrashedSessionPendingPermissions as _reapCrashedSessionPendingPermissionsImpl, _settlePendingPermissionsForStop as _settlePendingPermissionsForStopImpl, _autoDenyPendingPermissions as _autoDenyPendingPermissionsImpl, _handlePeerBrowserPresence as _handlePeerBrowserPresenceImpl, _sweepStalePendingPermissions as _sweepStalePendingPermissionsImpl } from './askUserPermissions.js'
export { DISCONNECTED_ASK_USER_DETACH_MS, __setDisconnectedAskUserDetachMsForTests }
import { type CronTaskWebhookHost, _drainFlagOffCronOriginNotifies as _drainFlagOffCronOriginNotifiesImpl, _handleWebhooksApi as _handleWebhooksApiImpl, _handleWebhook as _handleWebhookImpl, _handleWebhookTest as _handleWebhookTestImpl, _handleTasksApi as _handleTasksApiImpl, _handleTaskItem as _handleTaskItemImpl, _triggerTask as _triggerTaskImpl, injectCronOriginFromTerminal as injectCronOriginFromTerminalImpl, injectCronOriginSession as injectCronOriginSessionImpl, cronProjectPorts as cronProjectPortsImpl, stampCronProject as stampCronProjectImpl, handleCronChannels as handleCronChannelsImpl, handleCronApi as handleCronApiImpl, handleCronItem as handleCronItemImpl, handleCronRun as handleCronRunImpl, handleCronRuns as handleCronRunsImpl } from './cronTaskWebhook.js'
import { type HttpMiscHandlersHost, _resolveMediaDirs as _resolveMediaDirsImpl, _sendMediaResolveError as _sendMediaResolveErrorImpl, handleApiFile as handleApiFileImpl, handleMediaGet as handleMediaGetImpl, handleUpload as handleUploadImpl, handleCollaborationConfig as handleCollaborationConfigImpl, handleSearch as handleSearchImpl, handleOAuthStart as handleOAuthStartImpl, handleOAuthCallback as handleOAuthCallbackImpl, refreshClaudeOAuthIfNeeded as refreshClaudeOAuthIfNeededImpl } from './httpMiscHandlers.js'
import { handleChunkedUpload as handleChunkedUploadImpl } from './httpUploadChunks.js'
import { LiveBrowserController, handleLiveBrowserActionHttp, handleLiveBrowserLiveHttp, isPersonalStudioBrowser } from './liveBrowserController.js'
import { type ChannelHandlersHost, _updateWechatIdempotency as _updateWechatIdempotencyImpl, checkInboundBypass as checkInboundBypassImpl, handleTurnCancelIfQueued as handleTurnCancelIfQueuedImpl, handleTurnRejectIfAbsent as handleTurnRejectIfAbsentImpl, handleTurnDispatchState as handleTurnDispatchStateImpl, handleWechatInbound as handleWechatInboundImpl, handleWechatStop as handleWechatStopImpl, handleWechatInboundCompensate as handleWechatInboundCompensateImpl, _handleWechat as _handleWechatImpl, handleEnginePreheat as handleEnginePreheatImpl } from './channelHandlers.js'
import { type EngineCapsuleRuntime, type InboundDispatchHost, dispatchInbound as dispatchInboundImpl, installTurnAuthorityRuntime } from './inboundDispatch.js'
import { type WsConnectionHost, handleWsConnection as handleWsConnectionImpl, autoResumeFromHello as autoResumeFromHelloImpl, handleStop as handleStopImpl, deliver as deliverImpl, _sendStatusFrame as _sendStatusFrameImpl, _sendStampedSessionFrame as _sendStampedSessionFrameImpl, _consumeFrameAuthority as _consumeFrameAuthorityImpl } from './wsConnection.js'
import { FILE_BLOCKED_PATTERNS, isFileAllowed, FILE_ALLOWED_DIRS, MIME_MAP, uploadExtForMime, UPLOAD_MIME_TO_EXT, isUploadMimeAllowed, makeUserScopedMediaPredicate, COMMERCIAL_USER_VOLUME_MEDIA_GATE, MEDIA_EXTENSIONS, TRUSTED_CONTAINER_HOME, isTrustedContainerFileServeEnabled, OPT_OPENCLAUDE_EXPORT_RE, TEMP_PREFIX, isFileBlocked, safeUploadExtension } from './gatewayFilePolicy.js'
export { FILE_BLOCKED_PATTERNS, isFileAllowed, FILE_ALLOWED_DIRS, MIME_MAP, uploadExtForMime, UPLOAD_MIME_TO_EXT, isUploadMimeAllowed, makeUserScopedMediaPredicate, COMMERCIAL_USER_VOLUME_MEDIA_GATE, MEDIA_EXTENSIONS, TRUSTED_CONTAINER_HOME, isTrustedContainerFileServeEnabled, OPT_OPENCLAUDE_EXPORT_RE, TEMP_PREFIX, isFileBlocked, safeUploadExtension }
export type { UserMediaLocationLike, UploadFsOps } from './gatewayFilePolicy.js'
export { _uploadFsOps, __setUploadFsOpsForTests } from './httpUploadFsOps.js'
import { decideLocalExecution, resolveLocalExecutionIfEnforced, localExecutionOverride, resolveExecutionModel, EXECUTION_MODEL_FALLBACK_ROUTE, resolveSyntheticTurnModel, downgradeSyntheticCodex, readLiveRunnerModel, peekLiveRunnerModel, liveSessionModelUnusableReason, liveSessionReuseSkipReason, EXECUTION_MODEL_FALLBACK, SYNTHETIC_TURN_NON_CODEX_MODEL_DEFAULT, TICKETLESS_INBOUND_LIVE_SESSION_FALLBACK_WARN, TICKETLESS_LIVE_SESSION_REPLACING_REASON } from './localExecution.js'
export { decideLocalExecution, resolveLocalExecutionIfEnforced, localExecutionOverride, resolveExecutionModel, EXECUTION_MODEL_FALLBACK_ROUTE, resolveSyntheticTurnModel, downgradeSyntheticCodex, readLiveRunnerModel, peekLiveRunnerModel, liveSessionModelUnusableReason, liveSessionReuseSkipReason, EXECUTION_MODEL_FALLBACK, SYNTHETIC_TURN_NON_CODEX_MODEL_DEFAULT, TICKETLESS_INBOUND_LIVE_SESSION_FALLBACK_WARN, TICKETLESS_LIVE_SESSION_REPLACING_REASON }
export type { LocalExecutionDecision, LocalTurnKind, SyntheticTurnModel } from './localExecution.js'
import { _shouldPushTurnInterruptedFinal, _buildTurnTraceContext, _buildEngineErrorFrame, _earlyRejectErrorFrames, _inheritOutboundRouting, preparedModelSwitchCatchupFrame, _stripPrivateRoutingFields, _buildTurnStatusFrame, _turnStatusWireFields, _helloTurnStatusResendPhase, _buildContextRebuiltFrame, _matchActiveTurnReplayCandidate, _unservedActiveTurnReplay, _noteActiveTurnReplayServed, _shouldInterruptUnknownInFlight, GATEWAY_TERMINAL_CODE_MESSAGES, _safeErrorFrameDetail, _parseConnectionTraceIdFromUpgrade, ACTIVE_TURN_REPLAY_CANDIDATE_MAX } from './turnFrames.js'
export { _shouldPushTurnInterruptedFinal, _buildTurnTraceContext, _buildEngineErrorFrame, _earlyRejectErrorFrames, _inheritOutboundRouting, preparedModelSwitchCatchupFrame, _stripPrivateRoutingFields, _buildTurnStatusFrame, _turnStatusWireFields, _helloTurnStatusResendPhase, _buildContextRebuiltFrame, _matchActiveTurnReplayCandidate, _unservedActiveTurnReplay, _noteActiveTurnReplayServed, _shouldInterruptUnknownInFlight, GATEWAY_TERMINAL_CODE_MESSAGES, _safeErrorFrameDetail, _parseConnectionTraceIdFromUpgrade, ACTIVE_TURN_REPLAY_CANDIDATE_MAX }
export type { PrivateRoutingFields } from './turnFrames.js'
import {
  JWT_TTL_SECONDS,
  PENDING_PERMISSION_SWEEP_MS,
  REPO_BIND_HELLO_GRACE_MS,
  REPO_BIND_PENDING_TIMEOUT_MS,
  SESSION_OPEN_PREHEAT_DEBOUNCE_MS,
  V3_QQBOT_OUTBOUND_ADAPTER_ID,
  V3_WECHAT_OUTBOUND_ADAPTER_ID,
  makePeerKey,
  registerGatewayPort,
  type CommercialHook,
  type GatewayDeps,
  type LiveRunnerSessionView,
} from './gatewayTypes.js'
export {
  JWT_TTL_SECONDS,
  PENDING_PERMISSION_SWEEP_MS,
  REPO_BIND_HELLO_GRACE_MS,
  REPO_BIND_PENDING_TIMEOUT_MS,
  SESSION_OPEN_PREHEAT_DEBOUNCE_MS,
  V3_QQBOT_OUTBOUND_ADAPTER_ID,
  V3_WECHAT_OUTBOUND_ADAPTER_ID,
  makePeerKey,
  type CommercialHook,
  type GatewayDeps,
  type LiveRunnerSessionView,
}
import { type GatewayLifecycleHost, start as startImpl, _doShutdown as _doShutdownImpl, shutdown as shutdownImpl, bootAutoResume as bootAutoResumeImpl, _recoverTurnDispatchInbox as _recoverTurnDispatchInboxImpl, _startTurnDispatchRecoveryLoop as _startTurnDispatchRecoveryLoopImpl, _runTurnDispatchRecoverySweep as _runTurnDispatchRecoverySweepImpl, _ensureEngineNotifier as _ensureEngineNotifierImpl, _armNotifyRetryScheduler as _armNotifyRetrySchedulerImpl, _tickScheduledTasks as _tickScheduledTasksImpl } from './gatewayLifecycle.js'
import { type GatewayHttpHost, handleHttp as handleHttpImpl, _handleHttpAfterCommercial as _handleHttpAfterCommercialImpl, _serveStaticCached as _serveStaticCachedImpl, _staticCacheFreshOnDisk as _staticCacheFreshOnDiskImpl, openFileHardened as openFileHardenedImpl, setSessionCookie as setSessionCookieImpl, _refreshToken as _refreshTokenImpl, verifyCommercialJwt as verifyCommercialJwtImpl, checkHttpAuth as checkHttpAuthImpl, extractToken as extractTokenImpl, isHttps as isHttpsImpl, getUserId as getUserIdImpl, readBody as readBodyImpl } from './gatewayHttp.js'
import { type SessionRepoBindingHost, _handleSessionRepoBind as _handleSessionRepoBindImpl, _handleSessionRepoUnbind as _handleSessionRepoUnbindImpl, _checkRepoBindSession as _checkRepoBindSessionImpl, _flushPendingRepoBinds as _flushPendingRepoBindsImpl } from './sessionRepoBinding.js'
import { type AdmittedClientTurnMeta, type TurnDispatchHost, _notifyDispatchHooks as _notifyDispatchHooksImpl, _acquireSyntheticTurnBarrier as _acquireSyntheticTurnBarrierImpl, _rejectAuthority as _rejectAuthorityImpl, _sendTurnDispatchReceipt as _sendTurnDispatchReceiptImpl, _consumeDispatchAuthority as _consumeDispatchAuthorityImpl, _buildStatusCallback as _buildStatusCallbackImpl, _dispatchAdmittedClientTurn as _dispatchAdmittedClientTurnImpl, _recordSettlement as _recordSettlementImpl, _lookupSettlement as _lookupSettlementImpl } from './turnDispatch.js'
import { type PromptQueueDispatchHost, _promptQueueContext as _promptQueueContextImpl, _registerPromptQueueClient as _registerPromptQueueClientImpl, _sendPromptQueueGrantCancellation as _sendPromptQueueGrantCancellationImpl, _broadcastPromptQueueSnapshot as _broadcastPromptQueueSnapshotImpl, _sendPromptQueueSnapshotToClient as _sendPromptQueueSnapshotToClientImpl, _sendPromptQueueDispatch as _sendPromptQueueDispatchImpl } from './promptQueueDispatch.js'
import { type SkillTrainRunsHost, _collectGenSessionExcerpts as _collectGenSessionExcerptsImpl, _trainingAgent as _trainingAgentImpl, _ownedTrainRun as _ownedTrainRunImpl, _onTrainEvent as _onTrainEventImpl, _maybeAutoEvalTrainRun as _maybeAutoEvalTrainRunImpl } from './skillTrainRuns.js'
import { type AgentMessageHost, handleAgentMessage as handleAgentMessageImpl, _sendAdapterOutboundMessage as _sendAdapterOutboundMessageImpl, checkBridgeBypass as checkBridgeBypassImpl, _preheatSessionOnOpen as _preheatSessionOnOpenImpl } from './agentMessage.js'
import { type DelegateGuardHost, _checkDelegateResourceGate as _checkDelegateResourceGateImpl, _formatDelegateConcurrencyReject as _formatDelegateConcurrencyRejectImpl, _registerActiveDelegation as _registerActiveDelegationImpl, _interruptDelegationsForParent as _interruptDelegationsForParentImpl, _liveMainSessionForClient as _liveMainSessionForClientImpl, _catalogEngineForModel as _catalogEngineForModelImpl, _loadClientSession as _loadClientSessionImpl, _parentEngineForCollabSession as _parentEngineForCollabSessionImpl, _collaborationCapabilityFields as _collaborationCapabilityFieldsImpl, _consultWaitMs as _consultWaitMsImpl, _consultJobFailedState as _consultJobFailedStateImpl, _consultStillLive as _consultStillLiveImpl } from './delegateGuard.js'
export { ALLOWED_INBOUND_MODELS, DELEGATE_DEFAULT_PREFERRED_MODELS, DELEGATE_GROK_FALLBACK_MODEL, assertKnownExplicitDelegateModel, DELEGATE_QUEUE_MAX_WAITERS, MAX_HIDDEN_DELEGATIONS_PER_TURN, MEMBER_DELEGATIONS_PER_TURN_DEFAULT, PerTurnDelegationGuard, resolveDelegateParentClientSessionId } from './delegatePolicy.js'
export type { DelegateGateBlock, RunDelegateInput } from './delegatePolicy.js'
import { PerTurnDelegationGuard } from './delegatePolicy.js'
import type { DelegateGateBlock, RunDelegateInput } from './delegatePolicy.js'
export { COMPENSATE_SESSION_ID_RE, COMPENSATE_BINDING_USER_ID_RE, COMPENSATE_TRACE_ID_MAX_LEN, validateWechatInboundCompensateBody } from './wechatInboundCompensate.js'
export type { WechatStartOutcome, WechatInboundCompensatePayload, WechatInboundCompensateValidation } from './wechatInboundCompensate.js'
import type { UpdateWechatIdempotencyPatch } from './channelHandlers.js'
import type { ResolveMediaDirsResult } from './httpMiscHandlers.js'
import type { SkillEvalTurnOpts } from './skillHandlers.js'
import type { HydrateAutoDreamOptimizerProposalsInput, LoadAutoDreamAuditDatasetInput } from './agentHandlers.js'
import type { TouchDelegateInflightSurfaceInput } from './delegateSupervision.js'
import type { CheckDelegateResourceGateOpts, CollaborationCapabilityFieldsInput, ConsultJobFailedStateView, FormatDelegateConcurrencyRejectOpts, ParentEngineForCollabSessionInput } from './delegateGuard.js'
import type { ApplyDelegateCapacityRejectArgs, ReleaseDelegateSlotOpts, ResolveDelegateParentArgs, ResolveDelegateParentResult, ResolveDelegateProgressTargetArgs, TryReserveDelegateSlotOpts, WaitForDelegateCapacityArgs, WaitForDelegateCapacityResult } from './delegateRuntime.js'
import type { AdviceFromConsultRecord, InvocationFromLiveConsultToolParent, PresentExistingConsultInput, ResolveAdvisorConsultExecutionResult, SpawnAdvisorConsultInput, SpawnAdvisorConsultResult, SpawnCcbAdvisorConsultInput, SpawnCcbAdvisorConsultResult } from './advisorHandlers.js'
import type { AcquireSyntheticTurnBarrierResult, LookupSettlementResult, RecordSettlementEntry } from './turnDispatch.js'
import type { InjectCcbLocalAgentCallbackArgs, InjectSendToAgentCallbackArgs, SendToAgentCallbackTurnAlreadyQueuedArgs } from './delegateCallbacks.js'
import type { AutoResumeFromHelloPeers, DeliverOut, HandleStopFrame } from './wsConnection.js'
import type { BroadcastPermissionSettledPayload, CompensateInWindowAskUserAnswerPending, FinishInWindowAskUserWaitArgs, HandlePermissionResponseFrame, HydrateDetachedAskUserPendingFrame, PatchDetachedAskUserResolvedPending, PersistDetachedAskUserCardArgs, SubmitDetachedAskUserAnswerPending } from './askUserPermissions.js'
export { MAX_UPLOAD_SINGLE, MAX_UPLOAD_TOTAL, MAX_UPLOAD_FILE, SAFE_UPLOAD_EXTENSION_RE, mimeFor, staticCacheControl, shouldLogHttpAccess } from './httpUploadStatic.js'
export { AUTO_DREAM_SCHEDULE_KEYS, normalizeAutoDreamSchedule } from './autoDreamSchedule.js'
export { sanitizeAskUserQuestionUpdatedInput, sanitizeEngineAskUserQuestions, ASK_USER_QUESTION_STRING_MAX_LEN } from './askUserSanitize.js'
export type { EngineAskUserSettlement } from './askUserSanitize.js'
export { _buildSafeCodexRouteOverride, _buildSafeAntigravityRouteOverride, _buildSafeZcodeRouteOverride, _buildSafeGrokRouteOverride, CODEX_OFFICIAL_RELAY_PROVIDER_ID, CODEX_API_RELAY_ROUTE_KEYS, CODEX_OFFICIAL_RELAY_BASE_PATH, CODEX_ROUTE_PROVIDER_ID_RE, CODEX_ROUTE_BASE_URL_MAX, CODEX_ROUTE_PROVIDER_NAME_MAX } from './routeOverrides.js'
export { GATEWAY_PENDING_PERMISSION_TTL_MS, BLOCKING_USER_INPUT_TOOLS, _isBlockingUserInputTool, _permissionRequestExpiresAt, type PendingPermissionCatchupEntry, _pendingPermissionCatchupFrames, parsePermissionLookupQuery, projectRuntimePermissionSnapshot, attachPermissionSnapshotIfMissing } from './pendingPermissionSnapshot.js'

void _stripPrivateRoutingFields

export const CLAUDE_OAUTH_USER_AGENT = `claude-cli/${process.env.OPENCLAUDE_CC_VERSION_FOR_OAUTH || '2.1.888'} (external, cli)`

const DEFAULT_GATEWAY_LOCAL_EXECUTION_PORT: LocalExecutionPort = {
  resolveLocalExecutionIfEnforced,
  localExecutionOverride,
  resolveSyntheticTurnModel,
  resolveExecutionModel,
}

const DEFAULT_GATEWAY_PREHEAT_PORT: SessionPreheatPort = {
  validateEnginePreheatBody,
  runSessionPreheat,
}

const DEFAULT_GATEWAY_FILE_POLICY_PORT: GatewayFilePolicyPort = {
  isFileAllowed,
  makeUserScopedMediaPredicate,
  isFileBlocked,
  isUploadMimeAllowed,
  uploadExtForMime,
}

registerGatewayPort('localExecution', DEFAULT_GATEWAY_LOCAL_EXECUTION_PORT)
registerGatewayPort('preheat', DEFAULT_GATEWAY_PREHEAT_PORT)
registerGatewayPort('filePolicy', DEFAULT_GATEWAY_FILE_POLICY_PORT)
registerGatewayPort('claudeOauthUserAgent', CLAUDE_OAUTH_USER_AGENT)
registerGatewayPort('hasContainerCatalogEnv', hasContainerCatalogEnv)
registerGatewayPort('buildTurnStatusFrame', _buildTurnStatusFrame)

export class Gateway {
  /** @internal */ get _localExecution(): LocalExecutionPort { return DEFAULT_GATEWAY_LOCAL_EXECUTION_PORT }
  /** @internal */ get _preheatPort(): SessionPreheatPort { return DEFAULT_GATEWAY_PREHEAT_PORT }
  /** @internal */ get _filePolicy(): GatewayFilePolicyPort { return DEFAULT_GATEWAY_FILE_POLICY_PORT }
  /** @internal */ get _claudeOauthUserAgent(): string { return CLAUDE_OAUTH_USER_AGENT }
  /** @internal */ get _hasContainerCatalogEnv(): typeof hasContainerCatalogEnv { return hasContainerCatalogEnv }
  /** @internal */ get _buildTurnStatusFrame(): typeof _buildTurnStatusFrame { return _buildTurnStatusFrame }
  private wss!: WebSocketServer
  private readonly httpIo: GatewayHttpIo = {
    sendJson: (res, code, body) => this.sendJson(res, code, body),
    readBody: (req, maxBytes) => this.readBody(req, maxBytes),
    getUserId: (req) => this.getUserId(req),
  }
  private httpServer!: ReturnType<typeof createServer>
  private router: Router
  /** @internal */ sessions: SessionManager
  readonly capsuleRuntime: EngineCapsuleRuntime | undefined
  private autoDream: AutoDreamService
  private autoDreamOptimizer: AutoDreamOptimizerService
  /** @internal */ cron: CronScheduler | null = null
  /** @internal */ webhookRouter: WebhookRouter | null = null
  /** @internal */ _taskStore = new TaskStore()
  /** @internal */ _runLog = new RunLog()
  private skillTrainJobs = new SkillTrainJobStore({ maxConcurrent: 2 })
  private skillEvalJobs = new SkillEvalJobStore({ maxConcurrent: 1 })
  private skillEvalGenJobs = new SkillEvalGenJobStore({ maxConcurrent: 1 })
  private skillDrafts = new SkillDraftStore()
  private channels = new Map<string, ChannelAdapter>()
  /** @internal */ log = createLogger({ module: 'gateway' })
  private _containerPreview: ContainerPreviewHandler
  private readonly liveBrowser = new LiveBrowserController()
  /** @internal */ rateLimiter = new RateLimiter()
  private _wsKeepaliveTimer: ReturnType<typeof setInterval> | null = null
  private _taskSchedulerTimer: ReturnType<typeof setInterval> | null = null
  private _taskboardTickTimer: ReturnType<typeof setInterval> | null = null
  private _taskboardPatrol: PatrolEngine | null = null
  private _oauthRefreshTimer: ReturnType<typeof setInterval> | null = null
  private _pendingPermissionSweepTimer: ReturnType<typeof setInterval> | null = null
  private _stopEviction: (() => void) | null = null
  private _stopV3RetryDrainer: (() => void) | null = null
  private _kickV3RetryDrainer: (() => void) | null = null
  private _turnDispatchQueue: import('./v3MasterRetryQueue.js').V3MasterRetryQueue | null = null
  /** @internal */ _durableTurnDispatchReady = false
  private _turnDispatchRecoveryTimer: NodeJS.Timeout | null = null
  private _turnDispatchRecoveryInFlight = false
  private _toolFailureReporter: ToolFailureReporter | null = null
  private _skillShadowReporter: SkillShadowReporter | null = null
  /** @internal */ _runtimeConfigClient: RuntimeConfigClient = runtimeConfigClient
  private _shuttingDown = false
  private _shutdownPromise: Promise<void> | null = null
  /** @internal */ _runtimeRecycleDrainUntil = 0
  /** @internal */ _runtimeRecycleIngressActive = 0
  /** @internal */ _runtimeRecycleDrainCoordinator: RuntimeRecycleDrainCoordinator | null = null

  private _seenIdempotencyKeys = new Map<string, GatewayIdempotencyEntry>()
  private static readonly IDEMPOTENCY_MAX_KEYS = 1000
  private static readonly IDEMPOTENCY_TTL_MS = 5 * 60_000
  private static readonly WECHAT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000

  private _isIdempotencyDuplicate(key: string): boolean {
    return this._getIdempotencyEntry(key) !== null
  }
  private _getIdempotencyEntry(key: string): GatewayIdempotencyEntry | null {
    return lookupGatewayIdempotencyEntry(this._seenIdempotencyKeys, key, (entry) =>
      entry.wechat ? Gateway.WECHAT_IDEMPOTENCY_TTL_MS : Gateway.IDEMPOTENCY_TTL_MS,
    )
  }
  private _markIdempotencyKey(key: string, wechat?: GatewayIdempotencyEntry['wechat']): void {
    if (key) this._seenIdempotencyKeys.set(key, { ts: Date.now(), ...(wechat ? { wechat } : {}) })
  }
  private _updateWechatIdempotency(key: string, patch: UpdateWechatIdempotencyPatch): void {
    _updateWechatIdempotencyImpl.call(this as unknown as ChannelHandlersHost, key, patch)
  }

  private _cachedTasks: Awaited<ReturnType<TaskStore['list']>> | null = null
  private async _getCachedTasks() {
    if (!this._cachedTasks) this._cachedTasks = await this._taskStore.list()
    return this._cachedTasks
  }
  private _invalidateTaskCache() {
    this._cachedTasks = null
  }

  private _agentsConfigCache: AgentsConfig | null = null
  private _agentsConfigMtime: number = 0
  private async _getAgentsConfig(): Promise<AgentsConfig> {
    try {
      const st = await stat(paths.agentsYaml)
      if (this._agentsConfigCache && st.mtimeMs === this._agentsConfigMtime) {
        return this._agentsConfigCache
      }
      this._agentsConfigCache = await readAgentsConfig()
      this._agentsConfigMtime = st.mtimeMs
      return this._agentsConfigCache
    } catch {
      this._agentsConfigCache = await readAgentsConfig()
      this._agentsConfigMtime = 0
      return this._agentsConfigCache
    }
  }

  private _agentsConfigUserViewSource: AgentsConfig | null = null
  private _agentsConfigUserViewCache: AgentsConfig | null = null
  /** @internal */ async _getAgentsConfigUserView(): Promise<AgentsConfig> {
    const cfg = await this._getAgentsConfig()
    if (this._agentsConfigUserViewCache && this._agentsConfigUserViewSource === cfg) {
      return this._agentsConfigUserViewCache
    }
    const view: AgentsConfig = {
      ...cfg,
      agents: filterUserVisibleAgentsForManagement(cfg.agents),
      routes: filterUserVisibleRoutesForManagement(cfg.routes),
      default: userVisibleDefaultAgentId(cfg.default),
    }
    this._agentsConfigUserViewSource = cfg
    this._agentsConfigUserViewCache = view
    return view
  }

  private _staticFileCache = new Map<
    string,
    { content: Buffer; mime: string; etag: string; mtimeMs: number; ino?: number; size?: number }
  >()
  private clientsByPeer = new Map<string, Set<WebSocket>>()
  private _bridgeConnections = new WeakSet<WebSocket>()
  private _promptQueueCoordinator: PromptQueueCoordinator | null = null
  private _remoteSwarmRuntime: RemoteSwarmRuntime | null = null
  private _toolBrokerRuntime: GatewayToolBrokerRuntime | null = null
  private _gatewayPortGeneration = 0
  private _lastObservedGatewayPort: number | undefined = undefined
  private _hasObservedGatewayPortBind = false
  private _observedHttpServers = new WeakSet<object>()
  private _promptQueueLifecycleByFrame = new WeakMap<object, PromptQueueTurnLifecycle>()
  private _promptQueueExecutionFenceByFrame = new WeakMap<object, PromptQueueExecutionFence>()
  private _promptQueueClientSessions = new WeakMap<WebSocket, Set<string>>()
  /** @internal */ _pendingPermissions = new Map<
    string,
    {
      sessionKey: string
      toolName: string
      input: Record<string, unknown>
      toolUseId?: string
      clientMessageId?: string
      peerKey: string
      userId: string
      channel: string
      peer: { id: string; kind: 'dm' | 'group' }
      expiresAt: number
      detachedAskUser?: boolean
      blockingUserInput?: boolean
    }
  >()
  private readonly assistantRoutesIo: ReturnType<typeof buildAssistantRoutesIo>
  private readonly clientSessionsIo: ClientSessionsHttpIo = buildClientSessionsIo(this)
  private _askUserWaiters = new Map<string, AskUserWaiter>()
  private static readonly PENDING_PERMISSION_TTL_MS = GATEWAY_PENDING_PERMISSION_TTL_MS
  private static readonly DETACHED_ASK_USER_TTL_MS = DETACHED_ASK_USER_TTL_MS
  private static readonly PENDING_PERMISSION_SWEEP_MS = PENDING_PERMISSION_SWEEP_MS
  private _recentSettlements = new Map<
    string,
    {
      behavior: 'allow' | 'deny'
      channel: string
      peer: { id: string; kind: 'dm' | 'group' }
      sessionKey: string
      userId: string
      answers?: Record<string, string>
      ts: number
    }
  >()
  private lastActiveChannel = new Map<
    string,
    { channel: string; peerId: string; sessionKey: string; at: number; userId: string }
  >()
  private _outboundRing!: OutboundRingBuffer
  private readonly _activeTurnReplaysServed = new WeakMap<object, Set<string>>()
  private _modelAuthority = ModelAuthorityConsumer.fromEnv(process.env, (event, fields) =>
    this.log.error(event, fields),
  )
  /** @internal */ _dispatchAuthority = DispatchAuthorityConsumer.fromEnv(process.env)
  private _authorityConns = new WeakMap<WebSocket, ConnectionAuthorityContext>()
  private _recentHelloPeers = new WeakMap<WebSocket, Map<string, number>>()
  private _pendingRepoBinds = new Map<
    string,
    { ws: WebSocket; frame: SessionRepoBindFrame; timer: ReturnType<typeof setTimeout> }
  >()
  private static readonly REPO_BIND_HELLO_GRACE_MS = REPO_BIND_HELLO_GRACE_MS
  private static readonly REPO_BIND_PENDING_TIMEOUT_MS = REPO_BIND_PENDING_TIMEOUT_MS
  private _repoWorkspace = new SessionRepoWorkspaceManager({
    info: (msg, fields) => this.log.info(msg, fields),
    warn: (msg, fields) => this.log.warn(msg, fields),
    error: (msg, fields) =>
      this.log.error(msg, undefined, fields ? new Error(JSON.stringify(fields)) : undefined),
  })

  private containerOwnerId(): string | undefined { return process.env.OC_USER_ID }

  constructor(/** @internal */ readonly deps: GatewayDeps) {
    this.router = new Router(deps.agentsConfig)
    this.sessions = new SessionManager(deps.config)
    this.assistantRoutesIo = buildAssistantRoutesIo(this, {
      uid: this.containerOwnerId(),
      port: () => this._resolveToolBrokerGatewayPort(),
      router: loadDecisionRouter(join(paths.home, 'config', 'gcli.json'), ASSISTANT_DEFAULT_MODEL_MAP, { homeDir: paths.home }),
      replay: args => this.injectSendToAgentCallback(args),
      sendLocal: args => this.trySendToAgentCallbackDispatch(args),
      resolveGoal: jobId => this._activeSendToAgentCallbacks.get(jobId)?.goal,
      broadcastInflightPush: (userId, frame) => this.broadcastInflightPush(userId, frame),
    })
    const personalAssistant = Boolean(this.assistantRoutesIo.coordination)
    registerAssistantPromptProjector(key => assistantPromptProjector(key, personalAssistant))
    registerAssistantTerminalHook(this, job => this.assistantRoutesIo.onDelegateTerminal(job))
    this.capsuleRuntime = installTurnAuthorityRuntime(this.sessions).capsuleRuntime
    installSystemHelpRelay(this.sessions)
    this.sessions.onCcbTaskNotification = (session, payload) => {
      void this.handleCcbLocalAgentNotification(session, payload)
    }
    this.sessions.onCcbTaskNotificationDelivered = (session, payload) => {
      this.handleCcbLocalAgentDelivered(session.sessionKey, payload.taskId)
    }
    this.autoDream = this._createAutoDreamService()
    this.autoDreamOptimizer = this._createAutoDreamOptimizerService()
    this._containerPreview = new ContainerPreviewHandler({
      log: {
        info: (m, f) => this.log.info(m, f),
        warn: (m, f) => this.log.warn(m, f),
        error: (m, f, err) => this.log.error(m, f, err),
      },
    })
    void this.skillTrainJobs.loadAll(Date.now())
    void this.skillEvalJobs.loadAll(Date.now())
    void this.skillEvalGenJobs.loadAll(Date.now())
    this._startSkillAutoRegression()
    this.sessions.onAuthError = () => this.refreshClaudeOAuthIfNeeded(true)
    this.sessions.setRepoSnapshotProvider(this._repoWorkspace.getRepoSnapshot.bind(this._repoWorkspace))
    const ringCfg = deps.config.gateway.outboundRing ?? {}
    this._outboundRing = new OutboundRingBuffer({
      maxEntries: ringCfg.maxEntries ?? DEFAULT_RING_CONFIG.maxEntries,
      maxAgeMs: ringCfg.maxAgeMs ?? DEFAULT_RING_CONFIG.maxAgeMs,
      maxBytes: ringCfg.maxBytes ?? DEFAULT_RING_CONFIG.maxBytes,
    })
    this._initPromptQueueCoordinator()
    this.sessions.onSessionDestroyed = (sessionKey) => {
      cancelDisconnectedAskUserForSession(this, sessionKey)
      try {
        this._outboundRing.clear(sessionKey)
        outboundRingSizeBytes.value = this._outboundRing.totalBytes()
      } catch (err) {
        void err
      }
      clearCcbLocalAgentPendingForSession(sessionKey)
      void this._remoteSwarmRuntime?.shutdownSession(sessionKey).catch((err) => {
        void err
      })
      this._toolBrokerRuntime?.cancelSessionCalls(sessionKey, 'session_destroyed')
    }
    setDefaultRemoteSwarmRuntimeFactory(() => this._ensureRemoteSwarmRuntime())
  }

  private _createAutoDreamService(): AutoDreamService {
    return new AutoDreamService({
      runModel: (input) => this._runAutoDreamModel(input),
      notifyResult: (report) =>
        postInboxMessage({
          ...formatAutoDreamReceipt(report),
          category: 'automation',
          threadKey: 'auto-dream',
        }),
      runRuntimeGc: (nowMs) =>
        runRuntimeHygieneGc({
          nowMs,
          inflightSurface: this._delegateInflightSurface,
          log: (e, f) => this.log.info(e, f),
        }),
      log: (event, fields) => this.log.info(event, fields),
    })
  }

  private _createAutoDreamOptimizerService(): AutoDreamOptimizerService {
    const optimizerClient = new AutoDreamOptimizerClient()
    return new AutoDreamOptimizerService({
      loadAuditDataset: (input) => this._loadAutoDreamAuditDataset(input),
      runModel: (input) => this._runAutoDreamOptimizerModel(input, optimizerClient),
      finishModelRun: (input) =>
        this.sessions.destroySession(`auto-dream-optimizer:${input.runId}:reduce`).then(() => undefined),
      hydrateProposals: (input) => this._hydrateAutoDreamOptimizerProposals(input),
      reportPlatformFindings: (input) => optimizerClient.reportFindings(input),
      applyProposal: (input) => this._applyAutoDreamOptimizerProposal(input, optimizerClient),
      log: (event, fields) => this.log.info(event, fields),
    })
  }

  private _initPromptQueueCoordinator(): void {
    const promptQueueConfig = readPromptQueueClientConfig()
    if (!promptQueueConfig) return
    this._promptQueueCoordinator = new PromptQueueCoordinator(
      new HttpPromptQueueClient(promptQueueConfig),
      buildPromptQueueCoordinatorCallbacks({
        broadcast: (context, snapshot) => this._broadcastPromptQueueSnapshot(context, snapshot),
        direct: (context, requester, snapshot) =>
          this._sendPromptQueueSnapshotToClient(context, requester, snapshot),
        sendDispatch: (context, frame) => this._sendPromptQueueDispatch(context, frame),
        interruptExactSession: (sessionKey, turnId) => this.sessions.interruptExact(sessionKey, turnId),
        interruptRemoteSwarm: (sessionKey, reason) => this._interruptRemoteSwarmForSession(sessionKey, reason),
        persistInterruptedTurn: persistInterruptedPromptQueueTurn,
        kickPersistence: () => this._kickV3RetryDrainer?.(),
        log: this.log,
      }),
    )
    this.log.info('prompt queue coordinator enabled', { baseUrl: promptQueueConfig.baseUrl })
  }

  private _ensureRemoteSwarmRuntime(): RemoteSwarmRuntime {
    return (this._remoteSwarmRuntime ??= createGatewayRemoteSwarmRuntime({
      sessions: this.sessions,
      getAgentsConfig: () => this._getAgentsConfig(),
      defaultModel: this.deps.config.defaults.model,
      log: this.log,
    }))
  }

  private _toolBrokerApprovalBridge(): ToolBrokerApprovalBridge {
    return createGatewayToolBrokerApprovalBridge({
      getSessionByKey: (sessionKey) => this.sessions.getByKey(sessionKey),
      makePeerKey,
      setPendingPermission: (requestId, entry) => this._pendingPermissions.set(requestId, entry),
      takePendingPermission: (requestId) => {
        const entry = this._pendingPermissions.get(requestId)
        this._pendingPermissions.delete(requestId)
        return entry
      },
      persistDetachedAskUserCard: (args) => this._persistDetachedAskUserCard(args),
      sendStampedSessionFrame: (sk, pk, f) => this._sendStampedSessionFrame(sk, pk, f),
      recordSettlement: (requestId, entry) => this._recordSettlement(requestId, entry),
      broadcastPermissionSettled: (peerKey, payload) => this._broadcastPermissionSettled(peerKey, payload),
      patchDetachedAskUserResolved: (pending, requestId, patch) =>
        this._patchDetachedAskUserResolved(pending, requestId, patch),
    })
  }

  private _isToolBrokerEnabled(): boolean {
    return isGatewayToolBrokerSelfhostEnabled(this.deps.toolBrokerSelfhostEnabled)
  }
  private _readLiveHttpListeningPort(): number | undefined {
    const server = this.httpServer
    if (!server) return undefined
    if ('listening' in server && server.listening === false) return undefined
    let addr: ReturnType<typeof server.address>
    try {
      addr = server.address()
    } catch (err) {
      void err
      return undefined
    }
    if (
      addr &&
      typeof addr === 'object' &&
      typeof addr.port === 'number' &&
      Number.isInteger(addr.port) &&
      addr.port >= 1 &&
      addr.port <= 65535
    ) {
      return addr.port
    }
    return undefined
  }
  private _attachHttpServerPortListeners(): void {
    const server = this.httpServer
    if (!server || this._observedHttpServers.has(server)) return
    this._observedHttpServers.add(server)
    if (typeof server.on === 'function') {
      server.on('listening', () => {
        this._resolveToolBrokerGatewayPortAuthority()
      })
      server.on('close', () => {
        this._resolveToolBrokerGatewayPortAuthority()
      })
    }
  }
  private _resolveToolBrokerGatewayPortAuthority(): GatewayPortAuthority {
    this._attachHttpServerPortListeners()
    const livePort = this._readLiveHttpListeningPort()
    if (livePort !== this._lastObservedGatewayPort) {
      const wasBoundBefore = this._hasObservedGatewayPortBind
      this._lastObservedGatewayPort = livePort
      this._gatewayPortGeneration += 1
      if (livePort !== undefined) this._hasObservedGatewayPortBind = true
      if (wasBoundBefore) {
        this._toolBrokerRuntime?.handleGatewayPortRebound?.(livePort, this._gatewayPortGeneration)
      }
    }
    return livePort !== undefined
      ? { ready: true, port: livePort, generation: this._gatewayPortGeneration }
      : { ready: false, port: undefined, generation: this._gatewayPortGeneration }
  }
  private _resolveToolBrokerGatewayPort(): number | undefined {
    const authority = this._resolveToolBrokerGatewayPortAuthority()
    return authority.ready ? authority.port : undefined
  }
  private _ensureToolBrokerRuntime(): GatewayToolBrokerRuntime {
    const baselineSkillsDir = process.env.OPENCLAUDE_BASELINE_SKILLS_DIR?.trim() || undefined
    return (this._toolBrokerRuntime ??= createGatewayToolBrokerRuntime({
      homeDir: paths.home,
      defaultMainModel: this.deps.config.defaults.model,
      approvalBridge: this._toolBrokerApprovalBridge(),
      bindNativeAdmission: observeNativeDelegation()
        ? key => bindNativeHookAdmission(this as unknown as DelegateRuntimeHost, key) : undefined,
      resolveGatewayPort: () => this._resolveToolBrokerGatewayPort(),
      resolveGatewayPortAuthority: () => this._resolveToolBrokerGatewayPortAuthority(),
      resolveSystemHelpAttempt: (sessionKey) => activeSystemHelpAttemptBinding(this.sessions, sessionKey),
      resolveSystemHelpContextFile: (sessionKey) => activeSystemHelpAttemptContextFile(this.sessions, sessionKey),
      ...(baselineSkillsDir ? { baselineSkillsDir } : {}),
      registerAntigravityHook: true,
      registerEfficiencyHook: true,
      registerRemoteLaneBroker: true,
      log: this.log,
    }))
  }
  private _ensureToolBrokerRuntimeOrNull(): GatewayToolBrokerRuntime | null {
    return this._isToolBrokerEnabled() ? this._ensureToolBrokerRuntime() : null
  }
  private _handleToolBrokerBridgeFrame(ws: WebSocket, frame: ToolBrokerWireFrame): void {
    this._ensureToolBrokerRuntimeOrNull()?.handleBridgeWireFrame(ws, frame, (raw) => {
      if (ws.readyState === ws.OPEN) ws.send(raw)
    })
  }
  private _detachToolBrokerBridgeSocket(ws: WebSocket): void {
    this._toolBrokerRuntime?.detachBridgeSocket(ws)
  }
  private _cancelToolBrokerSession(sessionKey: string, reason = 'user_stop'): void {
    if (reason === 'user_stop') {
      this._toolBrokerRuntime?.cancelActiveTurnCalls(sessionKey, reason)
      return
    }
    this._toolBrokerRuntime?.cancelSessionCalls(sessionKey, reason)
  }
  private _interruptRemoteSwarmForSession(sessionKey: string, reason = 'user_stop'): Promise<boolean> {
    return interruptGatewayRemoteSwarmSession(this._remoteSwarmRuntime, sessionKey, reason)
  }
  private _recordRingEvictions(stats: EvictionStats): void {
    if (stats.entries) outboundRingEvictedTotal.inc({ cause: 'entries' }, stats.entries)
    if (stats.age) outboundRingEvictedTotal.inc({ cause: 'age' }, stats.age)
    if (stats.bytes) outboundRingEvictedTotal.inc({ cause: 'bytes' }, stats.bytes)
    outboundRingSizeBytes.value = this._outboundRing.totalBytes()
  }

  async start(): Promise<void> {
    if (this._isToolBrokerEnabled()) this._ensureToolBrokerRuntime()
    await reconcileGatewayRemoteSwarmOnBoot({ agentsConfig: this.deps.agentsConfig, log: this.log })
    await startImpl.call(this as unknown as GatewayLifecycleHost)
    this._resolveToolBrokerGatewayPortAuthority()
    this._prewarmStandbyCc5ToolHostIfContainer()
  }
  private _prewarmStandbyCc5ToolHostIfContainer(): void {
    if (!hasContainerCatalogEnv()) return
    const executionRoot = join(paths.home, '.cc5-native-tools')
    void stat(CC5_AUTHORITY_KEYRING_FILE)
      .then(() => prewarmStandbyCc5ToolHost(executionRoot))
      .catch((err) => {
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        if (code !== 'ENOENT' && code !== 'EACCES') {
          this.log.warn('standby cc5 toolhost prewarm failed', undefined, err)
        }
      })
  }
  public shutdown(exit = true): Promise<void> { return shutdownImpl.call(this as unknown as GatewayLifecycleHost, exit) }
  public get isShuttingDown(): boolean { return this._shuttingDown }
  private async _doShutdown(exit: boolean): Promise<void> {
    this._toolBrokerRuntime?.dispose()
    await disposeStandbyCc5ToolHostPool().catch((err) => {
      this.log.warn('standby cc5 toolhost dispose failed', undefined, err)
    })
    this.assistantRoutesIo.stop()
    return _doShutdownImpl.call(this as unknown as GatewayLifecycleHost, exit).finally(() => this.assistantRoutesIo.inbox.close())
  }
  // ───────── HTTP ─────────
  private handleHttp(req: IncomingMessage, res: ServerResponse): void { handleHttpImpl.call(this as unknown as GatewayHttpHost, req, res) }
  /** @internal */ _delegateCancelHost(): import('./delegateCancel.js').DelegateCancelHost {
    return {
      traceHost: this,
      delegateJobs: () => this._delegateJobs,
      delegateInflightSurface: () => this._ensureDelegateInflightSurface(),
      sessions: this.sessions,
      _delegateQueueWaiters: this._delegateQueueWaiters,
      _activeDelegationsByParent: this._activeDelegationsByParent,
      _interruptDelegationsForParent: (k: string) => this._interruptDelegationsForParent(k),
    }
  }
  private readonly preAuthRoutesIo: PreAuthRoutesIo = buildPreAuthRoutesIo(
    this,
    {
      ultraOwner: () => isEngineLocalTurnExempt() ? this.containerOwnerId() : undefined,
      handleSystemHelp: (req, res) => handleSystemHelpLocal(req, res, getSystemHelpRelay(this.sessions)),
      handleRemoteSwarmLocal: (req, res, url) =>
        handleGatewayRemoteSwarmHttp({
          req, res, url,
          extractToken: (r) => this.extractToken(r),
          accessToken: this.deps.config.gateway.accessToken,
          readBody: (r, m) => this.readBody(r, m),
          sendJson: (r, c, b) => this.sendJson(r, c, b),
          runtime: this._ensureRemoteSwarmRuntime(),
          sessions: this.sessions,
        }),
      handleToolBrokerLocal: (req, res, url) => {
        const rt = this._ensureToolBrokerRuntimeOrNull()
        if (!rt) {
          this.sendJson(res, 404, { ok: false, errorCode: 'TOOL_BROKER_DISABLED' })
          return Promise.resolve()
        }
        return handleToolBrokerLocalHttp({
          req, res, url,
          readBody: (r, m) => this.readBody(r, m),
          sendJson: (r, c, b) => this.sendJson(r, c, b),
          runtime: rt,
        })
      },
    },
    JWT_TTL_SECONDS,
  )
  private readonly platformRoutesIo: PlatformRoutesIo = buildPlatformRoutesIo(this)
  private readonly systemRoutesIo: SystemRoutesIo = buildSystemRoutesIo(this)
  private readonly appConfigRoutesIo: AppConfigRoutesIo = buildAppConfigRoutesIo(this)
  private readonly agentRoutesIo: AgentRoutesIo = ((gw: Gateway): AgentRoutesIo =>
    buildAgentRoutesIo(gw, { handleMemoryFile: (...args) => gw.handleMemoryFile(...args) })
  )(this)
  private readonly workspaceApiRoutesIo: WorkspaceApiRoutesIo = buildWorkspaceApiRoutesIo(this, {
    preflightStages: (stages) =>
      createTaskboardPreflight({
        getAgentsConfig: () => this._getAgentsConfig(),
        defaultModel: this.deps.config.defaults.model,
      })(stages),
    getRunSnapshots: (runs) => projectTaskboardRunSnapshots(runs, (key) => this.sessions.getByKey(key)),
  })

  private _handleHttpAfterCommercial(req: IncomingMessage, res: ServerResponse): void { _handleHttpAfterCommercialImpl.call(this as unknown as GatewayHttpHost, req, res) }
  private _serveStaticCached(filePath: string, cacheHeader: string, req: IncomingMessage, res: ServerResponse, mime: string): boolean { return _serveStaticCachedImpl.call(this as unknown as GatewayHttpHost, filePath, cacheHeader, req, res, mime) }
  private _staticCacheFreshOnDisk(filePath: string, entry: { mtimeMs: number; ino?: number; size?: number }): boolean { return _staticCacheFreshOnDiskImpl.call(this as unknown as GatewayHttpHost, filePath, entry) }
  /** @internal */ extractToken(req: IncomingMessage): string { return extractTokenImpl.call(this as unknown as GatewayHttpHost, req) }
  private _isDelegateHttpPath(pathname: string): boolean { return _isDelegateHttpPathImpl.call(this as unknown as DelegateRuntimeHost, pathname) }
  private _hasValidDelegateContext(req: IncomingMessage): boolean { return _hasValidDelegateContextImpl.call(this as unknown as DelegateRuntimeHost, req) }
  /** @internal */ checkHttpAuth(req: IncomingMessage): boolean { return checkHttpAuthImpl.call(this as unknown as GatewayHttpHost, req) }
  /** @internal */ checkBridgeBypass(req: IncomingMessage, url: URL): boolean { return checkBridgeBypassImpl.call(this as unknown as AgentMessageHost, req, url) }
  /** @internal */ checkInboundBypass(req: IncomingMessage, url: URL): boolean { return checkInboundBypassImpl.call(this as unknown as ChannelHandlersHost, req, url) }
  /** @internal */ getRuntimeServerFeatures() { return this._runtimeConfigClient.getServerFeatures() }
  /** @internal */ getRuntimeConfigMeta() { return { epoch: this._runtimeConfigClient.getEpoch(), etag: this._runtimeConfigClient.getEtag() } }
  /** @internal */ refreshRuntimeConfig() { return this._runtimeConfigClient.refreshNow() }
  /** @internal */ getRuntimeConfigHealthz() { return { version: 1, epoch: this._runtimeConfigClient.getEpoch() } }
  /** @internal */ handleTurnCancelIfQueued(req: IncomingMessage, res: ServerResponse): Promise<void> { return handleTurnCancelIfQueuedImpl.call(this as unknown as ChannelHandlersHost, req, res) }
  /** @internal */ handleTurnRejectIfAbsent(req: IncomingMessage, res: ServerResponse): Promise<void> { return handleTurnRejectIfAbsentImpl.call(this as unknown as ChannelHandlersHost, req, res) }
  /** @internal */ handleTurnDispatchState(url: URL, res: ServerResponse): Promise<void> { return handleTurnDispatchStateImpl.call(this as unknown as ChannelHandlersHost, url, res) }
  /** @internal */ handleWechatInbound(req: IncomingMessage, res: ServerResponse, source: 'wechat' | 'qqbot' = 'wechat'): Promise<void> { return handleWechatInboundImpl.call(this as unknown as ChannelHandlersHost, req, res, source) }
  /** @internal */ handleWechatStop(req: IncomingMessage, res: ServerResponse): Promise<void> { return handleWechatStopImpl.call(this as unknown as ChannelHandlersHost, req, res) }
  /** @internal */ handleWechatInboundCompensate(req: IncomingMessage, res: ServerResponse): Promise<void> { return handleWechatInboundCompensateImpl.call(this as unknown as ChannelHandlersHost, req, res) }
  private openFileHardened(res: ServerResponse, realPath: string, agentCwds: string[], extraAllowed?: (p: string) => boolean): number | null { return openFileHardenedImpl.call(this as unknown as GatewayHttpHost, res, realPath, agentCwds, extraAllowed) }
  /** @internal */ getUserId(req: IncomingMessage): string { return getUserIdImpl.call(this as unknown as GatewayHttpHost, req) }
  private _resolveMediaDirs(userId: string): Promise<ResolveMediaDirsResult> { return _resolveMediaDirsImpl.call(this as unknown as HttpMiscHandlersHost, userId) }
  private _sendMediaResolveError(res: ServerResponse, fail: { reason: 'invalid-uid' | 'not-ready' | 'remote-host' | 'volume-missing' | 'ambiguous' | 'daemon-error'; logCtx: Record<string, unknown> }, context: 'upload' | 'media' | 'file'): void { _sendMediaResolveErrorImpl.call(this as unknown as HttpMiscHandlersHost, res, fail, context) }
  /** @internal */ verifyCommercialJwt(token: string): { sub: string; role: 'user' | 'admin'; exp: number } | null { return verifyCommercialJwtImpl.call(this as unknown as GatewayHttpHost, token) }
  private getWsUserId(ws: WebSocket): string {
    const uid = (ws as WebSocket & { _userId?: unknown })._userId
    return typeof uid === 'string' && uid.length > 0 ? uid : 'default'
  }
  private broadcastInflightPush(userId: string, frame: SysAssistantInflight): void {
    broadcastAssistantInflightToWsClients(this.wsClients, ws => this.getWsUserId(ws), userId, frame, process.env.OC_USER_ID)
  }
  private static makePeerKey = makePeerKey
  /** @internal */ isHttps(req: IncomingMessage): boolean { return isHttpsImpl.call(this as unknown as GatewayHttpHost, req) }
  private static readonly JWT_TTL_SECONDS = JWT_TTL_SECONDS
  /** @internal */ setSessionCookie(res: ServerResponse, req: IncomingMessage): boolean { return setSessionCookieImpl.call(this as unknown as GatewayHttpHost, res, req) }

  /** @internal */ sendJson(res: ServerResponse, code: number, body: unknown): void {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(withUserError(body, code)))
  }
  private sendSessionReadFailure(
    res: ServerResponse,
    error: unknown,
    sessionId: string,
    publicError: string,
  ): void {
    const requestId = randomBytes(8).toString('hex')
    const err = error instanceof Error ? error : new Error(String(error))
    this.log.error('session read failed', { sessionId, requestId, publicError }, err)
    this.sendJson(res, 500, { error: publicError, requestId })
  }
  /** @internal */ _sendSessionReadFailureBridge(res: ServerResponse, error: unknown, sessionId: string, publicError: string): void {
    this.sendSessionReadFailure(res, error, sessionId, publicError)
  }
  /** @internal */ sendError(res: ServerResponse, code: number, message: string): void { this.sendJson(res, code, { error: message }) }
  private _mapLocalExecutionError(err: unknown): { code: LocalExecutionRejectCode; httpStatus: number; message: string } | undefined {
    return mapLocalExecutionRejectCodeToHttp(localExecutionRejectCode(err), err, this.log)
  }
  /** @internal */ sendInternalError(res: ServerResponse, err: unknown): void {
    this.log.error('internal error', undefined, err)
    this.sendJson(res, 500, { error: 'internal error' })
  }
  private readJsonBody<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
    return readJsonBodySafe<T>(req)
  }

  /** @internal */ handleApiFile(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> { return handleApiFileImpl.call(this as unknown as HttpMiscHandlersHost, req, res, url) }
  /** @internal */ handleMediaGet(req: IncomingMessage, res: ServerResponse, rawFilename: string): Promise<void> { return handleMediaGetImpl.call(this as unknown as HttpMiscHandlersHost, req, res, rawFilename) }
  /** @internal */ handleUpload(req: IncomingMessage, res: ServerResponse): Promise<void> { return handleUploadImpl.call(this as unknown as HttpMiscHandlersHost, req, res) }
  /** @internal */ handleChunkedUpload(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> { return handleChunkedUploadImpl.call(this as unknown as HttpMiscHandlersHost, req, res, url) }
  /** @internal */ handleAgentsCollection(req: IncomingMessage, res: ServerResponse): Promise<void> { return handleAgentsCollectionImpl.call(this as unknown as AgentHandlersHost, req, res) }
  /** @internal */ handleAgentItem(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> { return handleAgentItemImpl.call(this as unknown as AgentHandlersHost, req, res, id) }
  /** @internal */ handlePersona(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> { return handlePersonaImpl.call(this as unknown as AgentHandlersHost, req, res, id) }
  /** @internal */ handleLiveBrowserLive(req: IncomingMessage, res: ServerResponse, agentId: string, url: URL): Promise<void> { return handleLiveBrowserLiveHttp(this.liveBrowserHttpHost(), req, res, agentId, url) }
  /** @internal */ handleLiveBrowserAction(req: IncomingMessage, res: ServerResponse, agentId: string): Promise<void> { return handleLiveBrowserActionHttp(this.liveBrowserHttpHost(), req, res, agentId) }
  private liveBrowserHttpHost() {
    return {
      controller: this.liveBrowser,
      hasAgent: async (id: string) => isPersonalStudioBrowser(id, process.env) || (await this._getAgentsConfig()).agents.some((a) => a.id === id),
      sendJson: (r: ServerResponse, c: number, b: unknown) => this.sendJson(r, c, b),
      sendError: (r: ServerResponse, c: number, m: string) => this.sendError(r, c, m),
    }
  }
  /** @internal */ handleMemory(req: IncomingMessage, res: ServerResponse, agentId: string, target: 'memory' | 'user'): Promise<void> { return handleMemoryImpl.call(this as unknown as AgentHandlersHost, req, res, agentId, target) }
  /** @internal */ handleMemoryUsage(req: IncomingMessage, res: ServerResponse, agentId: string, url: URL): Promise<void> { return handleMemoryUsageImpl.call(this as unknown as AgentHandlersHost, req, res, agentId, url) }
  /** @internal */ handleMemoryContext(req: IncomingMessage, res: ServerResponse, agentId: string): Promise<void> { return handleMemoryContextImpl.call(this as unknown as AgentHandlersHost, req, res, agentId) }
  /** @internal */ handleAutoDreamReport(req: IncomingMessage, res: ServerResponse, agentId: string): Promise<void> { return handleAutoDreamReportImpl.call(this as unknown as AgentHandlersHost, req, res, agentId) }
  /** @internal */ handleAutoDreamOptimizer(req: IncomingMessage, res: ServerResponse, agentId: string): Promise<void> { return handleAutoDreamOptimizerImpl.call(this as unknown as AgentHandlersHost, req, res, agentId) }
  /** @internal */ handleAutoDreamOptimizerCancel(req: IncomingMessage, res: ServerResponse, agentId: string): Promise<void> { return handleAutoDreamOptimizerCancelImpl.call(this as unknown as AgentHandlersHost, req, res, agentId) }
  /** @internal */ handleAutoDreamOptimizerProposal(req: IncomingMessage, res: ServerResponse, agentId: string, proposalId: string, action: 'apply' | 'dismiss'): Promise<void> { return handleAutoDreamOptimizerProposalImpl.call(this as unknown as AgentHandlersHost, req, res, agentId, proposalId, action) }
  /** @internal */ handleMemoryFile(req: IncomingMessage, res: ServerResponse, agentId: string, file: string): Promise<void> { return handleMemoryFileImpl.call(this as unknown as AgentHandlersHost, req, res, agentId, file) }
  /** @internal */ handleSkillsList(req: IncomingMessage, res: ServerResponse, agentId: string): Promise<void> { return handleSkillsListImpl.call(this as unknown as SkillHandlersHost, req, res, agentId) }
  /** @internal */ handleSkillItem(req: IncomingMessage, res: ServerResponse, agentId: string, skillName: string): Promise<void> { return handleSkillItemImpl.call(this as unknown as SkillHandlersHost, req, res, agentId, skillName) }
  /** @internal */ handleUserSkillsList(req: IncomingMessage, res: ServerResponse): Promise<void> { return handleUserSkillsListImpl.call(this as unknown as SkillHandlersHost, req, res) }
  private syncMarketplaceHubForManagement(): Promise<void> { return syncMarketplaceHubSafe(4000) }
  /** @internal */ _handleUserSkillFiles(req: IncomingMessage, res: ServerResponse, skillName: string): Promise<void> { return _handleUserSkillFilesImpl.call(this as unknown as SkillHandlersHost, req, res, skillName) }
  /** @internal */ _handleUserSkillHistory(req: IncomingMessage, res: ServerResponse, skillName: string): Promise<void> { return _handleUserSkillHistoryImpl.call(this as unknown as SkillHandlersHost, req, res, skillName) }
  /** @internal */ _handleUserSkillRestore(req: IncomingMessage, res: ServerResponse, skillName: string): Promise<void> { return _handleUserSkillRestoreImpl.call(this as unknown as SkillHandlersHost, req, res, skillName) }
  private validateSkillAgentScopeInput(input: unknown): Promise<string[] | { error: string }> { return validateSkillAgentScopeInputImpl.call(this as unknown as SkillHandlersHost, input) }
  /** @internal */ handleUserSkillItem(req: IncomingMessage, res: ServerResponse, skillName: string): Promise<void> { return handleUserSkillItemImpl.call(this as unknown as SkillHandlersHost, req, res, skillName) }
  /** @internal */ _handleSkillEvalsFile(req: IncomingMessage, res: ServerResponse, skillName: string): Promise<void> { return _handleSkillEvalsFileImpl.call(this as unknown as SkillHandlersHost, req, res, skillName) }
  /** @internal */ _handleSkillEvalStart(req: IncomingMessage, res: ServerResponse, skillName: string): Promise<void> { return _handleSkillEvalStartImpl.call(this as unknown as SkillHandlersHost, req, res, skillName) }
  /** @internal */ _handleSkillEvalRunStatus(req: IncomingMessage, res: ServerResponse, runId: string): Promise<void> { return _handleSkillEvalRunStatusImpl.call(this as unknown as SkillHandlersHost, req, res, runId) }
  /** @internal */ _handleSkillEvalGenStart(req: IncomingMessage, res: ServerResponse, skillName: string): Promise<void> { return _handleSkillEvalGenStartImpl.call(this as unknown as SkillHandlersHost, req, res, skillName) }
  /** @internal */ _handleSkillEvalGenStatus(req: IncomingMessage, res: ServerResponse, runId: string): Promise<void> { return _handleSkillEvalGenStatusImpl.call(this as unknown as SkillHandlersHost, req, res, runId) }
  /** @internal */ _handleReleaseJobStatus(req: IncomingMessage, res: ServerResponse, id: string): void { _handleReleaseJobStatusImpl.call(this as unknown as SkillHandlersHost, req, res, id) }
  private _collectGenSessionExcerpts(name: string, description: string): Promise<GenSessionExcerpt[]> { return _collectGenSessionExcerptsImpl.call(this as unknown as SkillTrainRunsHost, name, description) }
  private _runSkillEvalGen(run: SkillEvalGenRun, input: { skillMd: string; description: string }): Promise<void> { return _runSkillEvalGenImpl.call(this as unknown as SkillHandlersHost, run, input) }
  private _skillEvalTurn(sessionKey: string, userId: string, prompt: string, model: string, opts: SkillEvalTurnOpts): Promise<{ text: string; usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheCreationTokens?: number } }> { return _skillEvalTurnImpl.call(this as unknown as SkillHandlersHost, sessionKey, userId, prompt, model, opts) }
  private _loadAutoDreamAuditDataset(input: LoadAutoDreamAuditDatasetInput): Promise<AutoDreamAuditDataset> { return _loadAutoDreamAuditDatasetImpl.call(this as unknown as AgentHandlersHost, input) }
  private _runAutoDreamOptimizerModel(input: AutoDreamOptimizerModelRun, client: AutoDreamOptimizerClient): Promise<string> { return _runAutoDreamOptimizerModelImpl.call(this as unknown as AgentHandlersHost, input, client) }
  private _hydrateAutoDreamOptimizerProposals(input: HydrateAutoDreamOptimizerProposalsInput): Promise<AutoDreamOptimizerProposal[]> { return _hydrateAutoDreamOptimizerProposalsImpl.call(this as unknown as AgentHandlersHost, input) }
  private _applyAutoDreamOptimizerProposal(input: { agentId: string; proposal: AutoDreamOptimizerProposal }, client: AutoDreamOptimizerClient): Promise<{ ok: true; result?: string } | { ok: false; conflict: string }> { return _applyAutoDreamOptimizerProposalImpl.call(this as unknown as AgentHandlersHost, input, client) }
  private _runAutoDreamModel(input: AutoDreamModelRun): Promise<string> { return _runAutoDreamModelImpl.call(this as unknown as AgentHandlersHost, input) }
  private _runSkillEval(run: SkillEvalRun, opts: { draftDir?: string }): Promise<void> { return _runSkillEvalImpl.call(this as unknown as SkillHandlersHost, run, opts) }
  private _skillRegressionTimer: ReturnType<typeof setInterval> | null = null
  private _startSkillAutoRegression(): void { _startSkillAutoRegressionImpl.call(this as unknown as SkillHandlersHost) }
  private _skillAutoRegressionTick(minGapMs: number): Promise<void> { return _skillAutoRegressionTickImpl.call(this as unknown as SkillHandlersHost, minGapMs) }
  private _trainingAgent() { return _trainingAgentImpl.call(this as unknown as SkillTrainRunsHost) }
  private _ownedTrainRun(req: IncomingMessage, res: ServerResponse, runId: string): SkillTrainRun | null { return _ownedTrainRunImpl.call(this as unknown as SkillTrainRunsHost, req, res, runId) }
  private _onTrainEvent(runId: string, e: SessionStreamEvent): void { _onTrainEventImpl.call(this as unknown as SkillTrainRunsHost, runId, e) }
  private _maybeAutoEvalTrainRun(trainRunId: string): Promise<void> { return _maybeAutoEvalTrainRunImpl.call(this as unknown as SkillTrainRunsHost, trainRunId) }
  private _collectSkillFeedbackScenarios(skillName: string): Promise<{ scenarios: FeedbackScenario[]; total: number }> { return _collectSkillFeedbackScenariosImpl.call(this as unknown as SkillHandlersHost, skillName) }
  /** @internal */ _handleSkillTrainStart(req: IncomingMessage, res: ServerResponse, skillName: string): Promise<void> { return _handleSkillTrainStartImpl.call(this as unknown as SkillHandlersHost, req, res, skillName) }
  /** @internal */ _handleSkillTrainList(req: IncomingMessage, res: ServerResponse): Promise<void> { return _handleSkillTrainListImpl.call(this as unknown as SkillHandlersHost, req, res) }
  /** @internal */ _handleSkillTrainRun(req: IncomingMessage, res: ServerResponse, runId: string): Promise<void> { return _handleSkillTrainRunImpl.call(this as unknown as SkillHandlersHost, req, res, runId) }
  /** @internal */ _handleSkillTrainDrafts(req: IncomingMessage, res: ServerResponse, runId: string): Promise<void> { return _handleSkillTrainDraftsImpl.call(this as unknown as SkillHandlersHost, req, res, runId) }
  /** @internal */ _handleSkillTrainDraftItem(req: IncomingMessage, res: ServerResponse, runId: string, skillName: string): Promise<void> { return _handleSkillTrainDraftItemImpl.call(this as unknown as SkillHandlersHost, req, res, runId, skillName) }
  /** @internal */ _handleSkillTrainComment(req: IncomingMessage, res: ServerResponse, runId: string, skillName: string): Promise<void> { return _handleSkillTrainCommentImpl.call(this as unknown as SkillHandlersHost, req, res, runId, skillName) }
  /** @internal */ _handleSkillTrainMerge(req: IncomingMessage, res: ServerResponse, runId: string): Promise<void> { return _handleSkillTrainMergeImpl.call(this as unknown as SkillHandlersHost, req, res, runId) }
  /** @internal */ handleAgentMessage(req: IncomingMessage, res: ServerResponse, targetAgentId: string): Promise<void> { return handleAgentMessageImpl.call(this as unknown as AgentMessageHost, req, res, targetAgentId) }

  private _activeDelegations = 0
  private static get MAX_CONCURRENT_DELEGATIONS(): number { return getDelegateMaxConcurrent() }
  private static get DELEGATE_REVIEW_RESERVED_SLOTS(): number { return getDelegateReviewReservedSlots() }
  private _activeDelegationsByParent = new Map<string, Set<string>>()
  private _runningDelegationsByParent: Map<string, number> | undefined
  private _turnDelegatedNonHiddenByParent: Set<string> | undefined
  private _delegateModelByRunId: Map<string, string> | undefined
  private _delegateOwnerByRunId: Map<string, DelegateOwnerTurnLocator> | undefined
  private _hiddenDelegateGuard = new PerTurnDelegationGuard()
  private _memberDelegateGuard: PerTurnDelegationGuard | undefined
  private _delegateQueueWaiters: Map<string, () => void> | undefined
  private _advisorConsultAborts: Map<string, AbortController> | undefined
  private _delegateQueuePollMs: number | undefined
  private _delegateMonotonicMs: (() => number) | undefined
  /** @internal */ _delegateJobs: DelegateJobStore | undefined
  private _advisorConsults: AdvisorConsultStore | undefined
  private _consultBillingHookBound: boolean | undefined
  private _consultBillingProjecting: boolean | undefined
  private _consultBillingRetryTimer: ReturnType<typeof setTimeout> | undefined
  private _consultBillingRetryMs: number | undefined
  private _advisorConsultWaitMs: number | undefined
  private _advisorConfig: AdvisorConfigStore | undefined
  private _delegateEngineBilling: DelegateEngineBillingClient | undefined
  private _acquireDelegateGrokRoute: typeof acquireDelegateGrokRoute | undefined
  private _acquireDelegateAntigravityRoute: typeof acquireDelegateAntigravityRoute | undefined
  private _delegateTimeoutConfig: DelegateTimeoutConfig | undefined
  private _delegateReconcileReady = false
  private _delegateDurablePath: string | undefined
  private _delegateReconcileTimer: ReturnType<typeof setTimeout> | undefined
  private _delegateReapTimer: ReturnType<typeof setInterval> | undefined
  private _notifyRetryTimer: ReturnType<typeof setTimeout> | undefined
  private _engineNotifier: DefaultEngineNotifier | undefined
  private _delegateInflightSurface: DelegateInflightSurfaceStore | undefined

  /** @internal */ _ensureDelegateJobStore(): DelegateJobStore { return _ensureDelegateJobStoreImpl.call(this as unknown as DelegateRuntimeHost) }
  /** @internal */ _ensureDelegateInflightSurface(): DelegateInflightSurfaceStore { return _ensureDelegateInflightSurfaceImpl.call(this as unknown as DelegateSupervisionHost) }
  private _projectDelegateInflightFromJob(job: DelegateJobSnapshot): void { _projectDelegateInflightFromJobImpl.call(this as unknown as DelegateSupervisionHost, job) }
  private _forgetDelegateInflight(jobId: string): void { _forgetDelegateInflightImpl.call(this as unknown as DelegateSupervisionHost, jobId) }
  private _dropDelegateInflightSurface(jobId: string): void { _dropDelegateInflightSurfaceImpl.call(this as unknown as DelegateSupervisionHost, jobId) }
  private _touchDelegateInflightSurface(input: TouchDelegateInflightSurfaceInput): void { _touchDelegateInflightSurfaceImpl.call(this as unknown as DelegateSupervisionHost, input) }
  private _armDelegateReconcileFollowup(store: DelegateJobStore, queueWaitMs: number): void { _armDelegateReconcileFollowupImpl.call(this as unknown as DelegateSupervisionHost, store, queueWaitMs) }
  private _armDelegateReaper(store: DelegateJobStore): void { _armDelegateReaperImpl.call(this as unknown as DelegateSupervisionHost, store) }
  /** @internal */ _delegateRunnerIdle(job: DelegateJobSnapshot): boolean { return _delegateRunnerIdleImpl.call(this as unknown as DelegateSupervisionHost, job) }
  private _delegateChildAlive(sessionKey: string | undefined): boolean | undefined { return _delegateChildAliveImpl.call(this as unknown as DelegateSupervisionHost, sessionKey) }
  private _resolveDelegateParentEngine(sessionKey?: string): ReturnType<typeof parseParentEngine> { return _resolveDelegateParentEngineImpl.call(this as unknown as DelegateRuntimeHost, sessionKey) }
  private _notifyDispatchHooks() { return _notifyDispatchHooksImpl.call(this as unknown as TurnDispatchHost) }
  private _ensureEngineNotifier(): DefaultEngineNotifier | undefined { return _ensureEngineNotifierImpl.call(this as unknown as GatewayLifecycleHost) }
  private _dispatchDelegateNotify(job: DelegateJobSnapshot): Promise<void> { return _dispatchDelegateNotifyImpl.call(this as unknown as DelegateCallbacksHost, job) }
  private _adoptOrphanedStdoutWaitDelegates(parentSessionKey: string | undefined, meta: { userId?: string; turnStartedAt?: number }): void { _adoptOrphanedStdoutWaitDelegatesImpl.call(this as unknown as DelegateCallbacksHost, parentSessionKey, meta) }
  private _retryDelegateNotifies(opts: { dueOnly?: boolean } = {}): Promise<void> { return _retryDelegateNotifiesImpl.call(this as unknown as DelegateCallbacksHost, opts) }
  private _drainFlagOffCronOriginNotifies(opts: { dueOnly?: boolean } = {}): Promise<void> { return _drainFlagOffCronOriginNotifiesImpl.call(this as unknown as CronTaskWebhookHost, opts) }
  private _armNotifyRetryScheduler(): void { _armNotifyRetrySchedulerImpl.call(this as unknown as GatewayLifecycleHost) }

  private readonly _activeSendToAgentCallbacks = new Map<string, { originSessionKey: string; userId?: string; agentId: string; goal: string }>()
  private _syntheticTurnBarriers: Map<string, { owner: string; done: Promise<void>; release: () => void }> | undefined
  private _admittedClientTurns: Map<string, number> | undefined
  private _admittedClientTurnMeta: Map<string, AdmittedClientTurnMeta> | undefined
  private _delegateResume: DelegateResumeRegistry | undefined

  private _readDelegateMemoryPressure(): { current: number; max: number; ratio: number } | null { return _readDelegateMemoryPressureImpl.call(this as unknown as DelegateRuntimeHost) }
  private _checkDelegateResourceGate(opts?: CheckDelegateResourceGateOpts): DelegateGateBlock | null { return _checkDelegateResourceGateImpl.call(this as unknown as DelegateGuardHost, opts) }
  private _tryReserveDelegateSlot(opts?: TryReserveDelegateSlotOpts): DelegateGateBlock | null { return _tryReserveDelegateSlotImpl.call(this as unknown as DelegateRuntimeHost, opts) }
  private _releaseDelegateSlot(opts?: ReleaseDelegateSlotOpts): void { _releaseDelegateSlotImpl.call(this as unknown as DelegateRuntimeHost, opts) }
  private _waitForDelegateCapacity(args: WaitForDelegateCapacityArgs): Promise<WaitForDelegateCapacityResult> { return _waitForDelegateCapacityImpl.call(this as unknown as DelegateRuntimeHost, args) }
  private _releasePreadmittedDelegateCapacity(input: RunDelegateInput): void { _releasePreadmittedDelegateCapacityImpl.call(this as unknown as DelegateRuntimeHost, input) }
  private _admitDelegateCreate(sessionKey: string, opts: { parentBucketKey?: string; isReview?: boolean }): 'slot' | 'wait' | 'full' { return _admitDelegateCreateImpl.call(this as unknown as DelegateRuntimeHost, sessionKey, opts) }
  private _formatDelegateConcurrencyReject(opts: FormatDelegateConcurrencyRejectOpts): string { return _formatDelegateConcurrencyRejectImpl.call(this as unknown as DelegateGuardHost, opts) }
  private _applyDelegateCapacityReject(input: RunDelegateInput, args: ApplyDelegateCapacityRejectArgs): DelegateTaskResult { return _applyDelegateCapacityRejectImpl.call(this as unknown as DelegateRuntimeHost, input, args) }
  private _resolveDelegateProgressTarget(args: ResolveDelegateProgressTargetArgs): DelegateProgressRouting | null { return _resolveDelegateProgressTargetImpl.call(this as unknown as DelegateRuntimeHost, args) }
  private _resolveDelegateParent(args: ResolveDelegateParentArgs): ResolveDelegateParentResult { return _resolveDelegateParentImpl.call(this as unknown as DelegateRuntimeHost, args) }
  private _registerActiveDelegation(parentSessionKey: string | undefined, childSessionKey: string): (() => void) | null { return _registerActiveDelegationImpl.call(this as unknown as DelegateGuardHost, parentSessionKey, childSessionKey) }
  private _markingDelegateAncestorActivity = false
  private _markDelegateAncestorActivity(parentSessionKey: string | undefined): void { _markDelegateAncestorActivityImpl.call(this as unknown as DelegateRuntimeHost, parentSessionKey) }
  private _interruptDelegationsForParent(parentSessionKey: string, visited = new Set<string>()): boolean { return _interruptDelegationsForParentImpl.call(this as unknown as DelegateGuardHost, parentSessionKey, visited) }

  private advisorConsultStore(): AdvisorConsultStore { return advisorConsultStoreImpl.call(this as unknown as AdvisorHandlersHost) }
  private _ensureConsultBillingProjection(store: AdvisorConsultStore, billing: typeof defaultDelegateEngineBilling): void { _ensureConsultBillingProjectionImpl.call(this as unknown as AdvisorHandlersHost, store, billing) }
  /** @internal */ advisorConfigStore(): AdvisorConfigStore { return advisorConfigStoreImpl.call(this as unknown as AdvisorHandlersHost) }
  private _liveMainSessionForClient(sessionId: string, userId: string, agentId?: string): AgentSession | undefined { return _liveMainSessionForClientImpl.call(this as unknown as DelegateGuardHost, sessionId, userId, agentId) }
  private _catalogEngineForModel(modelId: string | undefined): Promise<string | undefined> { return _catalogEngineForModelImpl.call(this as unknown as DelegateGuardHost, modelId) }
  private _loadClientSession(sessionId: string, userId: string) { return _loadClientSessionImpl.call(this as unknown as DelegateGuardHost, sessionId, userId) }
  private _parentEngineForCollabSession(input: ParentEngineForCollabSessionInput): Promise<{ missing: boolean; agentId?: string; engine?: string }> { return _parentEngineForCollabSessionImpl.call(this as unknown as DelegateGuardHost, input) }
  private _projectAdvisorConsultSettled(billing: { requestId?: string }): void { _projectAdvisorConsultSettledImpl.call(this as unknown as AdvisorHandlersHost, billing) }
  private _collaborationCapabilityFields(input: CollaborationCapabilityFieldsInput): Record<string, unknown> { return _collaborationCapabilityFieldsImpl.call(this as unknown as DelegateGuardHost, input) }
  private _consultWaitMs(): number { return _consultWaitMsImpl.call(this as unknown as DelegateGuardHost) }
  private _adviceFromConsult(record: AdviceFromConsultRecord): string { return _adviceFromConsultImpl.call(this as unknown as AdvisorHandlersHost, record) }
  private _consultJobFailedState(view: ConsultJobFailedStateView): 'failed' | 'cancelled' | null { return _consultJobFailedStateImpl.call(this as unknown as DelegateGuardHost, view) }
  private _advisorSessionKey(record: { originTurnKey: string; consultId: string }): string { return _advisorSessionKeyImpl.call(this as unknown as AdvisorHandlersHost, record) }
  private _consultStillLive(record: { originTurnKey: string; consultId: string; jobId?: string | null }): boolean { return _consultStillLiveImpl.call(this as unknown as DelegateGuardHost, record) }
  private _closeStaleConsult(record: import('./advisorConsultStore.js').AdvisorConsultRecord): import('./advisorConsultStore.js').AdvisorConsultRecord { return _closeStaleConsultImpl.call(this as unknown as AdvisorHandlersHost, record) }
  private _presentConsultBody(current: import('./advisorConsultStore.js').AdvisorConsultRecord, extra: Record<string, unknown> = {}): Record<string, unknown> { return _presentConsultBodyImpl.call(this as unknown as AdvisorHandlersHost, current, extra) }
  private _presentExistingConsult(input: PresentExistingConsultInput): Promise<{ status: number; body: Record<string, unknown> }> { return _presentExistingConsultImpl.call(this as unknown as AdvisorHandlersHost, input) }
  private _freezeAdvisorTurn(requested: string): Promise<{ ok: true; advisorModel: string } | { ok: false; error: string }> { return _freezeAdvisorTurnImpl.call(this as unknown as AdvisorHandlersHost, requested) }
  private _invocationFromLiveConsultTool(parent: InvocationFromLiveConsultToolParent): Promise<{ ok: true; invocationId: string } | { ok: false; reason: 'none' | 'ambiguous' }> { return _invocationFromLiveConsultToolImpl.call(this as unknown as AdvisorHandlersHost, parent) }
  /** @internal */ handleConsultAdvisor(req: IncomingMessage, res: ServerResponse): Promise<void> { return handleConsultAdvisorImpl.call(this as unknown as AdvisorHandlersHost, req, res) }
  private _loadConsultHistoryTape(peerId: string, userId: string, turnKey: string) { return _loadConsultHistoryTapeImpl.call(this as unknown as AdvisorHandlersHost, peerId, userId, turnKey) }
  private _resolveAdvisorConsultExecution(advisorModel: string): Promise<ResolveAdvisorConsultExecutionResult> { return _resolveAdvisorConsultExecutionImpl.call(this as unknown as AdvisorHandlersHost, advisorModel) }
  private _spawnCcbAdvisorConsult(input: SpawnCcbAdvisorConsultInput): Promise<SpawnCcbAdvisorConsultResult> { return _spawnCcbAdvisorConsultImpl.call(this as unknown as AdvisorHandlersHost, input) }
  private _advisorConsultRouteOverride(route: AdvisorAdmitRouteOk, model: string): import('./engine/codexShared.js').CodexProviderConfigOverride | null { return _advisorConsultRouteOverrideImpl.call(this as unknown as AdvisorHandlersHost, route, model) }
  private _spawnAdvisorConsult(input: SpawnAdvisorConsultInput): Promise<SpawnAdvisorConsultResult> { return _spawnAdvisorConsultImpl.call(this as unknown as AdvisorHandlersHost, input) }
  /** @internal */ handleCollaborationConfig(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> { return handleCollaborationConfigImpl.call(this as unknown as HttpMiscHandlersHost, req, res, url) }
  /** @internal */ handleDelegateTask(req: IncomingMessage, res: ServerResponse, targetAgentId: string): Promise<void> { return handleDelegateTaskImpl.call(this as unknown as DelegateRuntimeHost, req, res, targetAgentId) }
  private _delegateResultToHttp(result: DelegateTaskResult, targetAgentId: string): DelegateJobHttpResult { return _delegateResultToHttpImpl.call(this as unknown as DelegateRuntimeHost, result, targetAgentId) }
  /** @internal */ handleDelegateWait(req: IncomingMessage, res: ServerResponse): Promise<void> { return handleDelegateWaitImpl.call(this as unknown as DelegateRuntimeHost, req, res) }
  private _forgetEvictedDelegateResumes(keys: string[]): void { _forgetEvictedDelegateResumesImpl.call(this as unknown as DelegateSupervisionHost, keys) }
  private _completeDelegateResumeClaim(input: RunDelegateInput, sessionSpawned: boolean): Promise<void> { return _completeDelegateResumeClaimImpl.call(this as unknown as DelegateSupervisionHost, input, sessionSpawned) }
  private _runDelegateTask(input: RunDelegateInput): Promise<DelegateTaskResult> { return _runDelegateTaskImpl.call(this as unknown as DelegateRuntimeHost, input) }
  private _runDelegateTaskCore(input: RunDelegateInput, hooks?: { onSessionSpawned?: () => void }): Promise<DelegateTaskResult> { return _runDelegateTaskCoreImpl.call(this as unknown as DelegateRuntimeHost, input, hooks) }
  private _runTaskboardDelegate(input: import('./taskboard/patrol.js').PatrolDelegateInput): Promise<import('./taskboard/patrol.js').PatrolDelegateResult> { return _runTaskboardDelegateImpl.call(this as unknown as DelegateRuntimeHost, input) }

  /** @internal */ _handleWebhooksApi(req: IncomingMessage, res: ServerResponse): Promise<void> { return _handleWebhooksApiImpl.call(this as unknown as CronTaskWebhookHost, req, res) }
  /** @internal */ _handleWebhook(req: IncomingMessage, res: ServerResponse, whId: string): Promise<void> { return _handleWebhookImpl.call(this as unknown as CronTaskWebhookHost, req, res, whId) }
  /** @internal */ _handleWebhookTest(req: IncomingMessage, res: ServerResponse, whId: string): Promise<void> { return _handleWebhookTestImpl.call(this as unknown as CronTaskWebhookHost, req, res, whId) }
  /** @internal */ _handleWechat(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> { return _handleWechatImpl.call(this as unknown as ChannelHandlersHost, req, res, pathname) }
  /** @internal */ _handleTasksApi(req: IncomingMessage, res: ServerResponse): Promise<void> { return _handleTasksApiImpl.call(this as unknown as CronTaskWebhookHost, req, res) }
  /** @internal */ _handleTaskItem(req: IncomingMessage, res: ServerResponse, taskId: string): Promise<void> { return _handleTaskItemImpl.call(this as unknown as CronTaskWebhookHost, req, res, taskId) }
  private _tickScheduledTasks(): Promise<void> { return _tickScheduledTasksImpl.call(this as unknown as GatewayLifecycleHost) }
  private _triggerTask(taskId: string): Promise<void> { return _triggerTaskImpl.call(this as unknown as CronTaskWebhookHost, taskId) }
  /** @internal */ handleSearch(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> { return handleSearchImpl.call(this as unknown as HttpMiscHandlersHost, req, res, url) }
  private injectCronOriginFromTerminal(event: JobTerminal): Promise<CronOriginFireResult> { return injectCronOriginFromTerminalImpl.call(this as unknown as CronTaskWebhookHost, event) }
  private injectCronOriginSession(job: CronJob, delivery: CronDeliveryContext, override?: { text?: string; clientMessageId?: string; idempotencyKey?: string }): Promise<CronOriginFireResult> { const run = () => injectCronOriginSessionImpl.call(this as unknown as CronTaskWebhookHost, job, delivery, override); return this.assistantRoutesIo?.wrapCronOriginInject ? this.assistantRoutesIo.wrapCronOriginInject(job, delivery, run) : run() }
  private _acquireSyntheticTurnBarrier(sessionKey: string): Promise<AcquireSyntheticTurnBarrierResult> { return _acquireSyntheticTurnBarrierImpl.call(this as unknown as TurnDispatchHost, sessionKey) }
  private _persistSendToAgentIntent(intent: SendToAgentIntent): Promise<void> { return _persistSendToAgentIntentImpl.call(this as unknown as DelegateCallbacksHost, intent) }
  private _deliverInterruptedSendToAgentIntent(intent: SendToAgentIntent): Promise<boolean> { return _deliverInterruptedSendToAgentIntentImpl.call(this as unknown as DelegateCallbacksHost, intent) }
  private _persistAndCloseDelegateJobs(): Promise<void> { return _persistAndCloseDelegateJobsImpl.call(this as unknown as DelegateSupervisionHost) }
  private _persistInterruptedSendToAgentCallbacks(): Promise<void> { return _persistInterruptedSendToAgentCallbacksImpl.call(this as unknown as DelegateCallbacksHost) }
  private _ensureDurableSendToAgentCallback(job: DelegateJobSnapshot, intent: SendToAgentIntent): Promise<boolean> { return _ensureDurableSendToAgentCallbackImpl.call(this as unknown as DelegateCallbacksHost, job, intent) }
  private handleCcbLocalAgentNotification(session: { sessionKey: string; userId?: string; _activeTurnCount?: number; _activeClientTurnCount?: number }, payload: CcbLocalAgentNotification): void { handleCcbLocalAgentNotificationImpl.call(this as unknown as DelegateCallbacksHost, session, payload) }
  private handleCcbLocalAgentDelivered(sessionKey: string, taskId: string): void { handleCcbLocalAgentDeliveredImpl.call(this as unknown as DelegateCallbacksHost, sessionKey, taskId) }
  private flushCcbLocalAgentPendingOnFinalize(session: { sessionKey: string; userId?: string }): void { flushCcbLocalAgentPendingOnFinalizeImpl.call(this as unknown as DelegateCallbacksHost, session) }
  private queueCcbLocalAgentInject(sessionKey: string, payload: CcbLocalAgentNotification, userId?: string): void { queueCcbLocalAgentInjectImpl.call(this as unknown as DelegateCallbacksHost, sessionKey, payload, userId) }
  private injectCcbLocalAgentCallback(args: InjectCcbLocalAgentCallbackArgs): Promise<CronOriginFireResult> { return injectCcbLocalAgentCallbackImpl.call(this as unknown as DelegateCallbacksHost, args) }
  private tryCcbLocalAgentCallbackDispatch(args: { origin: { sessionKey: string; agentId: string; channel: 'webchat'; peerKind: 'dm'; peerId: string }; userId: string; text: string; clientMessageId: string; taskId: string; sessionKey: string; barrierOwner?: string; onQueued?: () => void }): Promise<CronOriginFireResult> { return tryCcbLocalAgentCallbackDispatchImpl.call(this as unknown as DelegateCallbacksHost, args) }
  private _queueSendToAgentCallback(runInput: RunDelegateInput, args: { jobId: string; agentId: string; goal: string; output?: string; error?: string }): void { _queueSendToAgentCallbackImpl.call(this as unknown as DelegateCallbacksHost, runInput, args) }
  private injectSendToAgentCallback(args: InjectSendToAgentCallbackArgs): Promise<CronOriginFireResult> { return injectSendToAgentCallbackImpl.call(this as unknown as DelegateCallbacksHost, args) }
  private trySendToAgentCallbackDispatch(args: { origin: { sessionKey: string; agentId: string; channel: 'webchat'; peerKind: 'dm'; peerId: string }; userId: string; text: string; clientMessageId: string; jobId: string; barrierOwner?: string; onQueued?: () => void }): Promise<CronOriginFireResult> { return trySendToAgentCallbackDispatchImpl.call(this as unknown as DelegateCallbacksHost, args) }
  private _sendToAgentCallbackTurnAlreadyQueued(args: SendToAgentCallbackTurnAlreadyQueuedArgs): Promise<boolean> { return _sendToAgentCallbackTurnAlreadyQueuedImpl.call(this as unknown as DelegateCallbacksHost, args) }

  private cronProjectPorts(): CronProjectPorts { return cronProjectPortsImpl.call(this as unknown as CronTaskWebhookHost) }
  private stampCronProject(parsed: { projectMode?: unknown; boardProjectId?: unknown }, originPeerId?: string): Promise<{ projectMode: 'follow_session' | 'fixed'; boardProjectId: string | null } | { error: string }> { return stampCronProjectImpl.call(this as unknown as CronTaskWebhookHost, parsed, originPeerId) }
  /** @internal */ handleCronChannels(req: IncomingMessage, res: ServerResponse): Promise<void> { return handleCronChannelsImpl.call(this as unknown as CronTaskWebhookHost, req, res) }
  /** @internal */ handleCronApi(req: IncomingMessage, res: ServerResponse): Promise<void> { return handleCronApiImpl.call(this as unknown as CronTaskWebhookHost, req, res) }
  /** @internal */ handleCronItem(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> { return handleCronItemImpl.call(this as unknown as CronTaskWebhookHost, req, res, id) }
  /** @internal */ handleCronRun(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> { return handleCronRunImpl.call(this as unknown as CronTaskWebhookHost, req, res, id) }
  /** @internal */ handleCronRuns(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> { return handleCronRunsImpl.call(this as unknown as CronTaskWebhookHost, req, res, id) }

  private oauthPending = new Map<string, { codeVerifier: string; createdAt: number; provider: string }>()
  private readonly OAUTH_PROVIDERS: Record<string, OAuthProviderConfig> = GATEWAY_OAUTH_PROVIDERS
  /** @internal */ handleOAuthStart(req: IncomingMessage, res: ServerResponse): Promise<void> { return handleOAuthStartImpl.call(this as unknown as HttpMiscHandlersHost, req, res) }
  /** @internal */ handleOAuthCallback(req: IncomingMessage, res: ServerResponse): Promise<void> { return handleOAuthCallbackImpl.call(this as unknown as HttpMiscHandlersHost, req, res) }
  private _refreshPromise: Promise<void> | null = null
  private _refreshForced = false
  private refreshClaudeOAuthIfNeeded(force = false): Promise<void> { return refreshClaudeOAuthIfNeededImpl.call(this as unknown as HttpMiscHandlersHost, force) }
  private async _refreshClaudeOAuthImpl(force: boolean): Promise<void> {
    const REFRESH_LEAD_MS = 15 * 60_000
    const claudeOAuth = this.deps.config.auth.claudeOAuth
    if (claudeOAuth?.refreshToken && (force || Date.now() >= claudeOAuth.expiresAt - REFRESH_LEAD_MS)) {
      await this._refreshToken('claude', claudeOAuth)
    }
  }
  private _refreshToken(providerKey: string, oauth: { refreshToken: string; scope: string; expiresAt: number }): Promise<void> { return _refreshTokenImpl.call(this as unknown as GatewayHttpHost, providerKey, oauth) }
  /** @internal */ readBody(req: IncomingMessage, maxBytes = 10 * 1024 * 1024): Promise<string> { return readBodyImpl.call(this as unknown as GatewayHttpHost, req, maxBytes) }

  private wsClients = new Set<WebSocket>()
  private trustedGoalFrames = new WeakSet<object>()
  private _consumeFrameAuthority(ws: WebSocket, frame: Record<string, unknown>, isFromBridge: boolean): boolean { return _consumeFrameAuthorityImpl.call(this as unknown as WsConnectionHost, ws, frame, isFromBridge) }
  private _rejectAuthority(ws: WebSocket, code: string, detail: string, frame?: Record<string, unknown>): void { _rejectAuthorityImpl.call(this as unknown as TurnDispatchHost, ws, code, detail, frame) }
  private _recoverTurnDispatchInbox(queue: import('./v3MasterRetryQueue.js').V3MasterRetryQueue): Promise<void> { return _recoverTurnDispatchInboxImpl.call(this as unknown as GatewayLifecycleHost, queue) }
  private _runTurnDispatchRecoverySweep(queue: import('./v3MasterRetryQueue.js').V3MasterRetryQueue): Promise<void> { return _runTurnDispatchRecoverySweepImpl.call(this as unknown as GatewayLifecycleHost, queue) }
  private _startTurnDispatchRecoveryLoop(queue: import('./v3MasterRetryQueue.js').V3MasterRetryQueue): void { _startTurnDispatchRecoveryLoopImpl.call(this as unknown as GatewayLifecycleHost, queue) }
  private _sendTurnDispatchReceipt(ws: WebSocket, ctx: DispatchTurnContext, row: Awaited<ReturnType<typeof admitTurnDispatch>>['row']): void { _sendTurnDispatchReceiptImpl.call(this as unknown as TurnDispatchHost, ws, ctx, row) }
  private _consumeDispatchAuthority(ws: WebSocket, frame: Record<string, unknown>, isFromBridge: boolean): boolean { return _consumeDispatchAuthorityImpl.call(this as unknown as TurnDispatchHost, ws, frame, isFromBridge) }

  // ───────── WS ─────────
  private handleWsConnection(ws: WebSocket, req: IncomingMessage): void { handleWsConnectionImpl.call(this as unknown as WsConnectionHost, ws, req) }
  private _checkRepoBindSession(ws: WebSocket, sessionId: string): 'authorized' | 'queued' { return _checkRepoBindSessionImpl.call(this as unknown as SessionRepoBindingHost, ws, sessionId) }
  private _handleSessionRepoBind(ws: WebSocket, frame: SessionRepoBindFrame): Promise<void> { return _handleSessionRepoBindImpl.call(this as unknown as SessionRepoBindingHost, ws, frame) }
  private _buildStatusCallback(ws: WebSocket, sessionId: string): (frame: SessionRepoStatusOut) => void { return _buildStatusCallbackImpl.call(this as unknown as TurnDispatchHost, ws, sessionId) }
  private _handleSessionRepoUnbind(ws: WebSocket, frame: { sessionId: string; selectionVersion?: number }): Promise<void> { return _handleSessionRepoUnbindImpl.call(this as unknown as SessionRepoBindingHost, ws, frame) }
  private _flushPendingRepoBinds(ws: WebSocket, peerIds: Set<string>): void { _flushPendingRepoBindsImpl.call(this as unknown as SessionRepoBindingHost, ws, peerIds) }
  private _sendStatusFrame(ws: WebSocket, frame: SessionRepoStatusOut): void { _sendStatusFrameImpl.call(this as unknown as WsConnectionHost, ws, frame) }
  private _dispatchAdmittedClientTurn(frame: InboundFrame): Promise<void> { return _dispatchAdmittedClientTurnImpl.call(this as unknown as TurnDispatchHost, frame) }
  private handleStop(frame: HandleStopFrame): Promise<boolean> { return handleStopImpl.call(this as unknown as WsConnectionHost, frame) }
  private handlePermissionResponse(frame: HandlePermissionResponseFrame): Promise<void> {
    if (this._toolBrokerRuntime?.handlePermissionResponse(frame)) return Promise.resolve()
    return handlePermissionResponseImpl.call(this as unknown as AskUserPermissionsHost, frame)
  }
  private _broadcastPermissionSettled(peerKey: string, payload: BroadcastPermissionSettledPayload): void { _broadcastPermissionSettledImpl.call(this as unknown as AskUserPermissionsHost, peerKey, payload) }
  private _sendStampedSessionFrame(sessionKey: string, peerKey: string, wireFrame: Record<string, unknown>): void { _sendStampedSessionFrameImpl.call(this as unknown as WsConnectionHost, sessionKey, peerKey, wireFrame) }
  private _promptQueueContext(userId: string, peerId: string, agentId: string): PromptQueueSessionContext { return _promptQueueContextImpl.call(this as unknown as PromptQueueDispatchHost, userId, peerId, agentId) }
  private _registerPromptQueueClient(ws: WebSocket, context: PromptQueueSessionContext, browserConnected?: boolean): void { _registerPromptQueueClientImpl.call(this as unknown as PromptQueueDispatchHost, ws, context, browserConnected) }
  private _sendPromptQueueGrantCancellation(ws: WebSocket, context: PromptQueueSessionContext, markerValue: unknown, reasonCode: string): boolean { return _sendPromptQueueGrantCancellationImpl.call(this as unknown as PromptQueueDispatchHost, ws, context, markerValue, reasonCode) }
  private _broadcastPromptQueueSnapshot(context: PromptQueueSessionContext, snapshot: import('@openclaude/protocol').PromptQueueSnapshot): void { _broadcastPromptQueueSnapshotImpl.call(this as unknown as PromptQueueDispatchHost, context, snapshot) }
  private _sendPromptQueueSnapshotToClient(_context: PromptQueueSessionContext, ws: WebSocket, snapshot: import('@openclaude/protocol').PromptQueueSnapshot): void { _sendPromptQueueSnapshotToClientImpl.call(this as unknown as PromptQueueDispatchHost, _context, ws, snapshot) }
  private _sendPromptQueueDispatch(context: PromptQueueSessionContext, frame: PromptQueueDispatchRequest): boolean { return _sendPromptQueueDispatchImpl.call(this as unknown as PromptQueueDispatchHost, context, frame) }
  private _recordSettlement(requestId: string, entry: RecordSettlementEntry): void { _recordSettlementImpl.call(this as unknown as TurnDispatchHost, requestId, entry) }
  private _lookupSettlement(requestId: string): LookupSettlementResult { return _lookupSettlementImpl.call(this as unknown as TurnDispatchHost, requestId) }
  /** @internal */ handleEngineAskUser(req: IncomingMessage, res: ServerResponse, targetAgentId: string): Promise<void> { return handleEngineAskUserImpl.call(this as unknown as AskUserPermissionsHost, req, res, targetAgentId) }
  private _finishInWindowAskUserWait(args: FinishInWindowAskUserWaitArgs): Promise<void> { return _finishInWindowAskUserWaitImpl.call(this as unknown as AskUserPermissionsHost, args) }
  private _compensateInWindowAskUserAnswer(pending: CompensateInWindowAskUserAnswerPending, requestId: string, answer: AskUserWaiterAnswer): Promise<void> { return _compensateInWindowAskUserAnswerImpl.call(this as unknown as AskUserPermissionsHost, pending, requestId, answer) }
  private _persistDetachedAskUserCard(args: PersistDetachedAskUserCardArgs): Promise<boolean> { return _persistDetachedAskUserCardImpl.call({ log: this.log }, args) }
  private _patchDetachedAskUserResolved(pending: PatchDetachedAskUserResolvedPending, requestId: string, patch: Record<string, unknown>, userAnswer?: { id: string; text: string; ts?: number }): Promise<void> { return _patchDetachedAskUserResolvedImpl.call({ log: this.log }, pending, requestId, patch, userAnswer) }
  private _loadDetachedAskUserCard(sessionId: string, userId: string, requestId: string): Promise<Record<string, unknown> | null> { return _loadDetachedAskUserCardImpl.call(this as unknown as AskUserPermissionsHost, sessionId, userId, requestId) }
  private _hydrateDetachedAskUserPending(frame: HydrateDetachedAskUserPendingFrame): Promise<ReturnType<typeof pendingFromDetachedAskUserMessage>> { return _hydrateDetachedAskUserPendingImpl.call(this as unknown as AskUserPermissionsHost, frame) }
  private async _submitDetachedAskUserAnswer(pending: SubmitDetachedAskUserAnswerPending, text: string, requestId: string, clientMessageId: string = buildDetachedAskUserAnswerMessageId(requestId)): Promise<void> { return _submitDetachedAskUserAnswerImpl.call(this as unknown as AskUserPermissionsHost, pending, text, requestId, clientMessageId) }
  private _forceDenyPendingPermission(requestId: string, reason: 'disconnect' | 'timeout' | 'crashed' | 'user_stop', denyMessage: string): boolean { return _forceDenyPendingPermissionImpl.call(this as unknown as AskUserPermissionsHost, requestId, reason, denyMessage) }
  private _reapCrashedSessionPendingPermissions(sessionKey: string): void { _reapCrashedSessionPendingPermissionsImpl.call(this as unknown as AskUserPermissionsHost, sessionKey) }
  private _settlePendingPermissionsForStop(sessionKey: string, clientMessageId?: string): number { return _settlePendingPermissionsForStopImpl.call(this as unknown as AskUserPermissionsHost, sessionKey, clientMessageId) }
  private _autoDenyPendingPermissions(peerKey: string): void { _autoDenyPendingPermissionsImpl.call(this as unknown as AskUserPermissionsHost, peerKey) }
  private _handlePeerBrowserPresence(ws: object, peerKey: string | null, browserConnected: boolean): void { _handlePeerBrowserPresenceImpl.call(this as unknown as AskUserPermissionsHost, ws, peerKey, browserConnected) }
  private _sweepStalePendingPermissions(): void { _sweepStalePendingPermissionsImpl.call(this as unknown as AskUserPermissionsHost) }
  private bootAutoResume(): Promise<void> { return bootAutoResumeImpl.call(this as unknown as GatewayLifecycleHost) }
  private _sessionOpenPreheatAt = new Map<string, number>()
  /** @internal */ _preheatSessionOnOpen(sessId: string, userId: string, row: { agentId?: string; modelId?: string }): void { _preheatSessionOnOpenImpl.call(this as unknown as AgentMessageHost, sessId, userId, row) }
  /** @internal */ handleEnginePreheat(req: IncomingMessage, res: ServerResponse): Promise<void> { return handleEnginePreheatImpl.call(this as unknown as ChannelHandlersHost, req, res) }
  private autoResumeFromHello(peers: AutoResumeFromHelloPeers, ws: WebSocket): Promise<void> { return autoResumeFromHelloImpl.call(this as unknown as WsConnectionHost, peers, ws) }
  private dispatchInbound(frame: InboundFrame, adapter?: ChannelAdapter): Promise<void> { return dispatchInboundImpl.call(this as unknown as InboundDispatchHost, frame, adapter) }
  private _sendAdapterOutboundMessage(out: OutboundMessage, adapter: ChannelAdapter): Promise<void> { return _sendAdapterOutboundMessageImpl.call(this as unknown as AgentMessageHost, out, adapter) }
  private deliver(out: DeliverOut, adapter?: ChannelAdapter): void { deliverImpl.call(this as unknown as WsConnectionHost, out, adapter) }
}

export function hasContainerCatalogEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.OPENCLAUDE_V3_MASTER_BASE_URL?.trim() && env.OPENCLAUDE_V3_CONTAINER_TOKEN?.trim(),
  )
}

export { shouldServeInline }

export async function createGateway(opts?: { webRoot?: string }): Promise<Gateway> {
  const config = await readConfig()
  if (!config) throw new Error('Run `openclaude onboard` first to create config.')
  const agentsConfig = await readAgentsConfig()
  return new Gateway({ config, agentsConfig, webRoot: opts?.webRoot })
}

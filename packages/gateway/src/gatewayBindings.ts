// Bind a selected execution recipe to the shared listener and compatibility API.
// No model selection, I/O, or per-session state is cached at this boundary.
import { requireGatewayRuntime } from './contracts/runtimeInstallation.js'
import { oauthCliVersion } from './settings/containerRuntime.js'
import {
  hasContainerCatalogEnv,
} from './gatewayRuntimeSettings.js'
export { runSessionPreheat, validateEnginePreheatBody }
export type { EnginePreheatBody, EnginePreheatValidation, SessionPreheatHost } from './sessionPreheat.js'
import type { GatewayFilePolicyPort } from './contracts/gatewayPorts.js'
export { _buildHealthzDeps } from './routes/system.js'
export { _parseHistoryRevisionCursor, filterUserVisibleLiveSessions, _parseArchiveQuery, _immutableRecordIdHeaders } from './routes/clientSessions.js'
import { collectAvailableMcpToolNames } from './routes/autoDreamMountHandlers.js'
export { collectAvailableMcpToolNames }
import { shouldServeInline } from '@openclaude/protocol'
// The SDK and _initPromptQueueCoordinator must expose/use the same client and error constructor.
export { HttpPromptQueueClient, PromptQueueClientError, readPromptQueueClientConfig }
export { DISCONNECTED_ASK_USER_DETACH_MS, __setDisconnectedAskUserDetachMsForTests }
import { FILE_BLOCKED_PATTERNS, isFileAllowed, FILE_ALLOWED_DIRS, MIME_MAP, uploadExtForMime, UPLOAD_MIME_TO_EXT, isUploadMimeAllowed, makeUserScopedMediaPredicate, COMMERCIAL_USER_VOLUME_MEDIA_GATE, MEDIA_EXTENSIONS, TRUSTED_CONTAINER_HOME, isTrustedContainerFileServeEnabled, OPT_OPENCLAUDE_EXPORT_RE, TEMP_PREFIX, isFileBlocked, safeUploadExtension } from './files/mediaAccess.js'
export { FILE_BLOCKED_PATTERNS, isFileAllowed, FILE_ALLOWED_DIRS, MIME_MAP, uploadExtForMime, UPLOAD_MIME_TO_EXT, isUploadMimeAllowed, makeUserScopedMediaPredicate, COMMERCIAL_USER_VOLUME_MEDIA_GATE, MEDIA_EXTENSIONS, TRUSTED_CONTAINER_HOME, isTrustedContainerFileServeEnabled, OPT_OPENCLAUDE_EXPORT_RE, TEMP_PREFIX, isFileBlocked, safeUploadExtension }
export type { UserMediaLocationLike, UploadFsOps } from './files/mediaAccess.js'
export { _uploadFsOps, __setUploadFsOpsForTests } from './httpUploadFsOps.js'
export { decideLocalExecution, resolveLocalExecutionIfEnforced, localExecutionOverride, resolveExecutionModel, EXECUTION_MODEL_FALLBACK_ROUTE, resolveSyntheticTurnModel, downgradeSyntheticCodex, readLiveRunnerModel, peekLiveRunnerModel, liveSessionModelUnusableReason, liveSessionReuseSkipReason, EXECUTION_MODEL_FALLBACK, SYNTHETIC_TURN_NON_CODEX_MODEL_DEFAULT, TICKETLESS_INBOUND_LIVE_SESSION_FALLBACK_WARN, TICKETLESS_LIVE_SESSION_REPLACING_REASON }
export type { LocalExecutionDecision, LocalTurnKind, SyntheticTurnModel } from './localExecution.js'
import {
  _shouldPushTurnInterruptedFinal, preparedModelSwitchCatchupFrame, _turnStatusWireFields,
  _helloTurnStatusResendPhase, _matchActiveTurnReplayCandidate, _unservedActiveTurnReplay,
  _noteActiveTurnReplayServed, _shouldInterruptUnknownInFlight, ACTIVE_TURN_REPLAY_CANDIDATE_MAX,
} from './contracts/routeHelloReplay.js'
import {
  _buildTurnTraceContext, _buildEngineErrorFrame, _earlyRejectErrorFrames, _inheritOutboundRouting,
  _buildTurnStatusFrame, _buildContextRebuiltFrame, GATEWAY_TERMINAL_CODE_MESSAGES,
  _safeErrorFrameDetail,
} from './contracts/turnPresentation.js'
import {
  _stripPrivateRoutingFields, _parseConnectionTraceIdFromUpgrade,
} from './contracts/routeWireFrames.js'
export { _shouldPushTurnInterruptedFinal, _buildTurnTraceContext, _buildEngineErrorFrame, _earlyRejectErrorFrames, _inheritOutboundRouting, preparedModelSwitchCatchupFrame, _stripPrivateRoutingFields, _buildTurnStatusFrame, _turnStatusWireFields, _helloTurnStatusResendPhase, _buildContextRebuiltFrame, _matchActiveTurnReplayCandidate, _unservedActiveTurnReplay, _noteActiveTurnReplayServed, _shouldInterruptUnknownInFlight, GATEWAY_TERMINAL_CODE_MESSAGES, _safeErrorFrameDetail, _parseConnectionTraceIdFromUpgrade, ACTIVE_TURN_REPLAY_CANDIDATE_MAX }
export type { PrivateRoutingFields } from './contracts/routeWireFrames.js'
import {
  registerGatewayPort,
} from './gatewayTypes.js'
export {
  JWT_TTL_SECONDS, PENDING_PERMISSION_SWEEP_MS, REPO_BIND_HELLO_GRACE_MS, REPO_BIND_PENDING_TIMEOUT_MS,
  SESSION_OPEN_PREHEAT_DEBOUNCE_MS, V3_QQBOT_OUTBOUND_ADAPTER_ID, V3_WECHAT_OUTBOUND_ADAPTER_ID,
  makePeerKey, type GatewayDeps, type CommercialHook, type LiveRunnerSessionView,
} from './gatewayTypes.js'
import type { DelegateGateBlock, RunDelegateInput } from './delegatePolicy.js'
export type { DelegateGateBlock, RunDelegateInput }
export { ALLOWED_INBOUND_MODELS, DELEGATE_DEFAULT_PREFERRED_MODELS } from './contracts/inboundModels.js'
export { assertKnownExplicitDelegateModel } from './contracts/delegateModelChoice.js'
export {
  DELEGATE_GROK_FALLBACK_MODEL, DELEGATE_QUEUE_MAX_WAITERS, MAX_HIDDEN_DELEGATIONS_PER_TURN,
  MEMBER_DELEGATIONS_PER_TURN_DEFAULT, PerTurnDelegationGuard, resolveDelegateParentClientSessionId,
} from './contracts/delegationQuota.js'
export { COMPENSATE_SESSION_ID_RE, COMPENSATE_BINDING_USER_ID_RE, COMPENSATE_TRACE_ID_MAX_LEN, validateWechatInboundCompensateBody } from './contracts/wechatCompensation.js'
export type { WechatStartOutcome, WechatInboundCompensatePayload, WechatInboundCompensateValidation } from './contracts/wechatCompensation.js'
export { MAX_UPLOAD_SINGLE, MAX_UPLOAD_TOTAL, MAX_UPLOAD_FILE, SAFE_UPLOAD_EXTENSION_RE, mimeFor, staticCacheControl, shouldLogHttpAccess } from './httpUploadStatic.js'
export { AUTO_DREAM_SCHEDULE_KEYS, normalizeAutoDreamSchedule } from './contracts/scheduleRequest.js'
export { sanitizeAskUserQuestionUpdatedInput, sanitizeEngineAskUserQuestions, ASK_USER_QUESTION_STRING_MAX_LEN } from './contracts/askUserQuestions.js'
export type { EngineAskUserSettlement } from './contracts/askUserQuestions.js'
export { _buildSafeCodexRouteOverride, _buildSafeAntigravityRouteOverride, _buildSafeZcodeRouteOverride, _buildSafeGrokRouteOverride, CODEX_OFFICIAL_RELAY_PROVIDER_ID, CODEX_API_RELAY_ROUTE_KEYS, CODEX_OFFICIAL_RELAY_BASE_PATH, CODEX_ROUTE_PROVIDER_ID_RE, CODEX_ROUTE_BASE_URL_MAX, CODEX_ROUTE_PROVIDER_NAME_MAX }
export {
  GATEWAY_PENDING_PERMISSION_TTL_MS, BLOCKING_USER_INPUT_TOOLS, _isBlockingUserInputTool,
  _permissionRequestExpiresAt,
} from './contracts/permissionPrompt.js'
export {
  type PendingPermissionCatchupEntry, _pendingPermissionCatchupFrames,
} from './contracts/routeHelloReplay.js'
export {
  parsePermissionLookupQuery, projectRuntimePermissionSnapshot, attachPermissionSnapshotIfMissing,
} from './contracts/permissionProjection.js'


const services = requireGatewayRuntime()
const {
  TurnSessionRuntime,
  HttpPromptQueueClient,
  PromptQueueClientError,
  readPromptQueueClientConfig,
  bindTurnDecisions,
  runSessionPreheat,
  validateEnginePreheatBody,
  decideLocalExecution,
  resolveLocalExecutionIfEnforced,
  localExecutionOverride,
  resolveExecutionModel,
  EXECUTION_MODEL_FALLBACK_ROUTE,
  resolveSyntheticTurnModel,
  downgradeSyntheticCodex,
  readLiveRunnerModel,
  peekLiveRunnerModel,
  liveSessionModelUnusableReason,
  liveSessionReuseSkipReason,
  EXECUTION_MODEL_FALLBACK,
  SYNTHETIC_TURN_NON_CODEX_MODEL_DEFAULT,
  TICKETLESS_INBOUND_LIVE_SESSION_FALLBACK_WARN,
  TICKETLESS_LIVE_SESSION_REPLACING_REASON,
  _buildSafeCodexRouteOverride,
  _buildSafeAntigravityRouteOverride,
  _buildSafeZcodeRouteOverride,
  _buildSafeGrokRouteOverride,
  CODEX_OFFICIAL_RELAY_PROVIDER_ID,
  CODEX_API_RELAY_ROUTE_KEYS,
  CODEX_OFFICIAL_RELAY_BASE_PATH,
  CODEX_ROUTE_PROVIDER_ID_RE,
  CODEX_ROUTE_BASE_URL_MAX,
  CODEX_ROUTE_PROVIDER_NAME_MAX,
  DISCONNECTED_ASK_USER_DETACH_MS,
  __setDisconnectedAskUserDetachMsForTests,
  _persistDetachedAskUserCard: _persistDetachedAskUserCardImpl,
  _patchDetachedAskUserResolved: _patchDetachedAskUserResolvedImpl,
  createAdvisorAdmission,
  advisorChoices,
  installTurnHost,
  bindTurnLifecycle,
  bindWorkspaceFeatures,
  bindBoardAutomation,
  attachGatewayAssistant,
  bindManagedMemory,
  createSkillStores,
  bindSkillWork,
  createTurnMaintenance,
  dreamOperations
} = services.turn
const {
  bindDelegatedWork,
  delegationPolicy
} = services.delegation
const {
  startGatewayScheduling,
  restoreCronOccurrenceLinks,
  _drainFlagOffCronOriginNotifies: _drainFlagOffCronOriginNotifiesImpl,
  _handleWebhooksApi: _handleWebhooksApiImpl,
  _handleWebhook: _handleWebhookImpl,
  _handleWebhookTest: _handleWebhookTestImpl,
  _handleTasksApi: _handleTasksApiImpl,
  _handleTaskItem: _handleTaskItemImpl,
  _triggerTask: _triggerTaskImpl,
  injectCronOriginFromTerminal: injectCronOriginFromTerminalImpl,
  injectCronOriginSession: injectCronOriginSessionImpl,
  cronProjectPorts: cronProjectPortsImpl,
  stampCronProject: stampCronProjectImpl,
  handleCronChannels: handleCronChannelsImpl,
  handleCronApi: handleCronApiImpl,
  handleCronItem: handleCronItemImpl,
  handleCronRun: handleCronRunImpl,
  handleCronRuns: handleCronRunsImpl
} = services.schedule

void _stripPrivateRoutingFields

export const CLAUDE_OAUTH_USER_AGENT = `claude-cli/${oauthCliVersion() || '2.1.888'} (external, cli)`

const DEFAULT_ADVISOR_ADMISSION = createAdvisorAdmission(delegationPolicy.advisorAdmissionDefaults)

const DEFAULT_GATEWAY_FILE_POLICY_PORT: GatewayFilePolicyPort = {
  isFileAllowed,
  makeUserScopedMediaPredicate,
  isFileBlocked,
  isUploadMimeAllowed,
  uploadExtForMime,
}

const { local: DEFAULT_GATEWAY_LOCAL_EXECUTION_PORT, preheat: DEFAULT_GATEWAY_PREHEAT_PORT } = installTurnHost()
registerGatewayPort('filePolicy', DEFAULT_GATEWAY_FILE_POLICY_PORT)
registerGatewayPort('claudeOauthUserAgent', CLAUDE_OAUTH_USER_AGENT)
registerGatewayPort('hasContainerCatalogEnv', hasContainerCatalogEnv)
registerGatewayPort('buildTurnStatusFrame', _buildTurnStatusFrame)

export { hasContainerCatalogEnv, shouldServeInline }

// Installed defaults are fixed at role selection. Instance-local operations
// receive their owner at construction, never at module import.
export {
  TurnSessionRuntime, bindTurnDecisions, _persistDetachedAskUserCardImpl,
  _patchDetachedAskUserResolvedImpl, advisorChoices, bindTurnLifecycle, bindWorkspaceFeatures,
  bindBoardAutomation, attachGatewayAssistant, bindManagedMemory, createSkillStores, bindSkillWork,
  createTurnMaintenance, dreamOperations, bindDelegatedWork, delegationPolicy,
  startGatewayScheduling, restoreCronOccurrenceLinks, _drainFlagOffCronOriginNotifiesImpl,
  _handleWebhooksApiImpl, _handleWebhookImpl, _handleWebhookTestImpl, _handleTasksApiImpl,
  _handleTaskItemImpl, _triggerTaskImpl, injectCronOriginFromTerminalImpl,
  injectCronOriginSessionImpl, cronProjectPortsImpl, stampCronProjectImpl, handleCronChannelsImpl,
  handleCronApiImpl, handleCronItemImpl, handleCronRunImpl, handleCronRunsImpl,
  DEFAULT_ADVISOR_ADMISSION, DEFAULT_GATEWAY_FILE_POLICY_PORT, DEFAULT_GATEWAY_LOCAL_EXECUTION_PORT,
  DEFAULT_GATEWAY_PREHEAT_PORT,
}

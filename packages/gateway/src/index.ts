export {
  createGateway, runSessionPreheat, validateEnginePreheatBody, type EnginePreheatBody,
  type EnginePreheatValidation, type SessionPreheatHost, _buildHealthzDeps, _parseHistoryRevisionCursor,
  filterUserVisibleLiveSessions, _parseArchiveQuery, _immutableRecordIdHeaders, collectAvailableMcpToolNames,
  HttpPromptQueueClient, PromptQueueClientError, readPromptQueueClientConfig, DISCONNECTED_ASK_USER_DETACH_MS,
  __setDisconnectedAskUserDetachMsForTests, FILE_BLOCKED_PATTERNS, isFileAllowed, FILE_ALLOWED_DIRS, MIME_MAP,
  uploadExtForMime, UPLOAD_MIME_TO_EXT, isUploadMimeAllowed, makeUserScopedMediaPredicate,
  COMMERCIAL_USER_VOLUME_MEDIA_GATE, MEDIA_EXTENSIONS, TRUSTED_CONTAINER_HOME,
  isTrustedContainerFileServeEnabled, OPT_OPENCLAUDE_EXPORT_RE, TEMP_PREFIX, isFileBlocked, safeUploadExtension,
  type UserMediaLocationLike, type UploadFsOps, _uploadFsOps, __setUploadFsOpsForTests, decideLocalExecution,
  resolveLocalExecutionIfEnforced, localExecutionOverride, resolveExecutionModel,
  EXECUTION_MODEL_FALLBACK_ROUTE, resolveSyntheticTurnModel, downgradeSyntheticCodex, readLiveRunnerModel,
  peekLiveRunnerModel, liveSessionModelUnusableReason, liveSessionReuseSkipReason, EXECUTION_MODEL_FALLBACK,
  SYNTHETIC_TURN_NON_CODEX_MODEL_DEFAULT, TICKETLESS_INBOUND_LIVE_SESSION_FALLBACK_WARN,
  TICKETLESS_LIVE_SESSION_REPLACING_REASON, type LocalExecutionDecision, type LocalTurnKind,
  type SyntheticTurnModel, _shouldPushTurnInterruptedFinal, _buildTurnTraceContext, _buildEngineErrorFrame,
  _earlyRejectErrorFrames, _inheritOutboundRouting, preparedModelSwitchCatchupFrame, _stripPrivateRoutingFields,
  _buildTurnStatusFrame, _turnStatusWireFields, _helloTurnStatusResendPhase, _buildContextRebuiltFrame,
  _matchActiveTurnReplayCandidate, _unservedActiveTurnReplay, _noteActiveTurnReplayServed,
  _shouldInterruptUnknownInFlight, GATEWAY_TERMINAL_CODE_MESSAGES, _safeErrorFrameDetail,
  _parseConnectionTraceIdFromUpgrade, ACTIVE_TURN_REPLAY_CANDIDATE_MAX, type PrivateRoutingFields,
  JWT_TTL_SECONDS, PENDING_PERMISSION_SWEEP_MS, REPO_BIND_HELLO_GRACE_MS, REPO_BIND_PENDING_TIMEOUT_MS,
  SESSION_OPEN_PREHEAT_DEBOUNCE_MS, V3_QQBOT_OUTBOUND_ADAPTER_ID, V3_WECHAT_OUTBOUND_ADAPTER_ID, makePeerKey,
  type CommercialHook, type GatewayDeps, type LiveRunnerSessionView, ALLOWED_INBOUND_MODELS,
  DELEGATE_DEFAULT_PREFERRED_MODELS, DELEGATE_GROK_FALLBACK_MODEL, assertKnownExplicitDelegateModel,
  DELEGATE_QUEUE_MAX_WAITERS, MAX_HIDDEN_DELEGATIONS_PER_TURN, MEMBER_DELEGATIONS_PER_TURN_DEFAULT,
  PerTurnDelegationGuard, resolveDelegateParentClientSessionId, type DelegateGateBlock, type RunDelegateInput,
  COMPENSATE_SESSION_ID_RE, COMPENSATE_BINDING_USER_ID_RE, COMPENSATE_TRACE_ID_MAX_LEN,
  validateWechatInboundCompensateBody, type WechatStartOutcome, type WechatInboundCompensatePayload,
  type WechatInboundCompensateValidation, MAX_UPLOAD_SINGLE, MAX_UPLOAD_TOTAL, MAX_UPLOAD_FILE,
  SAFE_UPLOAD_EXTENSION_RE, mimeFor, staticCacheControl, shouldLogHttpAccess, AUTO_DREAM_SCHEDULE_KEYS,
  normalizeAutoDreamSchedule, sanitizeAskUserQuestionUpdatedInput, sanitizeEngineAskUserQuestions,
  ASK_USER_QUESTION_STRING_MAX_LEN, type EngineAskUserSettlement, _buildSafeCodexRouteOverride,
  _buildSafeAntigravityRouteOverride, _buildSafeZcodeRouteOverride, _buildSafeGrokRouteOverride,
  CODEX_OFFICIAL_RELAY_PROVIDER_ID, CODEX_API_RELAY_ROUTE_KEYS, CODEX_OFFICIAL_RELAY_BASE_PATH,
  CODEX_ROUTE_PROVIDER_ID_RE, CODEX_ROUTE_BASE_URL_MAX, CODEX_ROUTE_PROVIDER_NAME_MAX,
  GATEWAY_PENDING_PERMISSION_TTL_MS, BLOCKING_USER_INPUT_TOOLS, _isBlockingUserInputTool,
  _permissionRequestExpiresAt, type PendingPermissionCatchupEntry, _pendingPermissionCatchupFrames,
  parsePermissionLookupQuery, projectRuntimePermissionSnapshot, attachPermissionSnapshotIfMissing,
  CLAUDE_OAUTH_USER_AGENT, Gateway, hasContainerCatalogEnv, shouldServeInline,
} from './server.js'
export { resolveV5WebRoot, resolveV5WebAssetsPool } from './webRootOverlay.js'
export type { WebRootDecision } from './webRootOverlay.js'
export {
  _tapeErrorCodeForGenericFailure, resolveDefaultWorkspaceCwd, isTempSessionKey, resolveEnginePreheatDeadlineMs,
  persistInterruptedPromptQueueTurn, isNativeEngineTransientContinuationSafe, extractPiPromptInput,
  normalizePiEffort, type PiImageContent, PI_AUTH_MISSING_MESSAGE, PI_GOOGLE_ULTRA_PROVIDER, PI_MCP_SERVER,
  PI_MCP_TOOL_TIMEOUT_SEC, PI_MEMORY_MCP_TOOLS, PI_PREAMBLE, type PiPlatformInput, type PiPlatformProjection,
  hasPiGoogleUltraAuth, piAuthJsonPath, piRoot, projectPiPlatform, resolvePiCliBin, PiAdapter,
  type AgentSession, persistServerAuthoredTurnOutcome, buildHistoricalContextPrompt, BOX_ACTIVE_TURN_IDLE_MS,
  BOX_GPT_WEB_ACTIVE_TURN_IDLE_MS, IDLE_TIMEOUT_DEFAULT_MS, IDLE_TIMEOUT_TOOL_MS, isCommercialManagedRuntime,
  pickIdleTimeoutMs, pickTurnSilentBackstopMs, _wireTerminalCodeForTape, type SessionStreamEvent,
  TRANSIENT_SAME_CLASS_BREAKER, advanceTransientBreaker, formatTransientCircuitOpenError,
  resolveTransientBreakerThreshold, type ChatHistoryMessage, type CronBridgeEvent, type ExactOwnerRunState,
  type ExternalTurnGuard, type GetOrCreateOpts, type PendingAgentGroupEntry, type PendingExternalExchange,
  type PreheatOutcome, type PromptQueueExecutionFence, type PromptQueueExternalTurnReservation, type SubmitOpts,
  type TailFoldItem, type TailFoldStreamState, type TailPersistQueueItem, type TapePersistResult,
  buildNativeModelHandoffPayload, buildNativeModelHandoffPrompt, buildRollingCheckpointPayload,
  historicalContextInjectionKey, normForCompare, providerGapMessagesAfterOwnTurn,
  shouldAttemptHistoricalContextInjection, shouldEmitContextRebuilt, shouldTreatMasterHistoryAsProviderGap,
  ENGINE_PREHEAT_DEADLINE_DEFAULT_MS, MODEL_THINKING_KEEPALIVE_MS, MODEL_THINKING_WORKING_DETAIL,
  PRE_ADMISSION_STOP_TTL_MS, PRE_START_STOP_TTL_MS, RESUME_MAP_INACTIVE_TTL_MS, RuntimeRecycleDrainingError,
  SESSION_PERSIST_QUEUED_NOTICE, TRANSIENT_RETRY_INPUT, activeGoalAttribution, applyTurnIdleTimeoutTick,
  assertPromptQueueExecutionAdmission, lookupRecentTerminal, lookupRecentTerminalEntry, messageSendAttempt,
  nextUserGoal, parseVerificationVerdict, preStartStopKey, recordRecentTerminal, type RecentTerminalEntry,
  scheduleSessionOutputAssetCollection, shouldFireTurnIdleTimeout, shouldTripIdleWatchdog,
  stopControlSendAttempt, takeDurableEventOrdinal, SessionManager,
} from './sessionManager.js'
export {
  __setCcbSpawnForTests, __setCcbTranscriptRestoreSocketFactoryForTests, recordContextEvalEvent,
  _officialCcProxyLane, _buildCcbServiceTierEnv, _buildCcbSpawnTraceEnv, _buildCcbUsageAttributionEnv,
  DEFAULT_SECONDARY_UTILITY_MODEL, DEFAULT_CCB_SUBAGENT_MODEL, isCcbRoutableSubagentModel,
  resolveCcbSubagentModel, resolveSecondaryUtilityModel, _buildSecondaryUtilityModelEnv, CCB_SUBAGENT_MODEL_ENV,
  _buildCcbSubagentModelEnv, buildCcbSpawnProcessEnv, finalizeCcbSpawnEnv, MODEL_EXECUTION_DESCRIPTOR_ENV,
  BOX_NATIVE_CONTEXT_OWNER, BOX_NATIVE_CONTEXT_MODEL, shouldRecycleForVisionCapability, AuthorityHeaderRejected,
  _buildAnthropicCustomHeadersEnv, _buildUpdateEnvStdinLine, AdvisorExecutionLockError,
  assertCcbAdvisorCatalogLock, buildHostSpawnProviderEnv, CCB_PLATFORM_DISALLOWED_TOOLS,
  OFFICIAL_CC_PLATFORM_DISALLOWED_TOOLS, isOfficialClaudeCursorSandLoopbackEnv, ccbOfficialCcEnabled,
  usesStaticFirstPromptLayout, resolveCcbHarness, BoxNativeHarnessError, projectCcbExecutionDescriptor,
  applyBoxNativeHarness, assertOfficialCcSpawnPreconditions, buildOfficialCcProxySpawnEnv,
  officialCcProxySpawnFingerprint, resolveClaudeCodeLaunch, buildCcbCliArgs, buildOfficialClaudeCliArgs,
  appendCrashStderrTail, redactCrashStderrTail, type UsageAttributionTag, type CcbExecutionDescriptor,
  type TurnModelAuthority, type TurnUpstreamHeaders, type HostSpawnProviderEnvInput, type HostSpawnProviderEnv,
  type SubprocessRunnerOpts, type SdkMessage, type PermissionResponse, type CcbCliArgsInput,
  type OfficialClaudeCliArgsInput, CCB_TRANSCRIPT_RETENTION_DAYS, _boxCcOneShotExitSkipsCrashLoop,
  _isExpectedOfficialClaudeAbortExit, _isOfficialClaudeAbortResult, _shutdownOriginFrames,
  appendMaxTurnsCliArgs, buildCcbSessionSettings, isCcbAdvisorHermeticProfile, renderCcbGoalPrompt,
  type CcbSpawnForTests, SubprocessRunner,
} from './subprocessRunner.js'
// M0 engine 适配层(EngineAdapter 契约 / 中立事件权威源 / registry / CCB 实现)
import './engine/engineEvents.js'
export type {
  DurableRuntimeEvent, TurnRetryMeta, EngineTurnPhase, PermissionRequest, DetectedToolUse, DetectedToolResult,
  TurnToolEntry, SegmentRecord, EngineFinalMeta, EngineContentEvent, EngineEvent, EngineBillingEvent,
  EngineExternalBillingEvent, PhantomSignals, TurnIncompleteDiagnostics, TurnSummary, PartialSnapshot,
} from './engine/engineEvents.js'
export {
  resolveForcedUnattendedPermissionDegradation, observeForcedUnattendedPermissionMode, normalizeKnownEngineId,
  getEngineCapabilities, getCatalogEngineCapabilities, isRemoteCodexEffortBackend, supportsNativeEffortEngine,
  supportsLocalNativeEffortTarget, resolvePromptSlotProfile, matchesPromptEngineBlock, resolveNativeCompactMode,
  supportsLiteratureSkillSlot, resolveAdvisorConsultKind, isMinimaxPromptProvider, isPersistentTurn,
  isUltraTurn, type PromptSlotProfile, type NativeCompactMode, type AdvisorConsultRouteKind,
  type EnginePermissionMode, type PermissionModeDegradationNotice, type NativeModelHandoffArtifact,
  type EngineCapabilities, type EngineSessionTotals, type PersistentTurn, type CollabAgentPolicy,
  type AutomaticRetryState, type TurnParams, type EngineTurnRun, type EngineAdapter,
} from './engine/engineAdapter.js'
export { ENGINE_SESSION_ID_PREFIX, engineSessionId } from './engine/engineSessionId.js'
export {
  registerRemoteDriverAdapter, registerUnifiedPoolAdapterWrapper, getUnifiedPoolAdapterWrapper,
  registerEnginePoolConfigResolver, getEnginePoolConfigResolver, registerEngineRemoteContext,
  resolveEngineRemoteContextBuilder, parseEnabledEngines, isEngineEnabled, isUnifiedPoolSelfhostEnabled,
  resolveRemoteDelegateLaneSelfhostPolicy, registerEngine, registeredEngines, resolveEngine, createEngine,
  type EngineCreateOpts, type EngineFactory, type EngineRemoteContextInput, type EngineRemotePreparedContext,
  type EngineRemoteContextBuilder, type UnifiedPoolAdapterWrapContext, type UnifiedPoolAdapterWrapper,
  type RemoteDelegateLaneSelfhostPolicy, type StructuredEnginePoolConfig, type EnginePoolConfigResolver,
  ENGINE_NOT_ENABLED, EngineNotEnabledError, type EngineAuthorityOverride, type ResolveEngineOpts,
  ModelAuthorityRequiredError, type CreateEngineRuntimeOpts,
} from './engine/registry.js'
export {
  isBoxContinuationRejectedDetail, isCcbUserCancellationDiagnostic, classifyCcbErrorKind, asCcbSessionTotals,
  FENCED_TURN_LEASE_CODES, FENCED_TURN_SHUTDOWN_GRACE_MS, type CcbSessionTotals, CcbAdapter,
} from './engine/ccbAdapter.js'
export { Router } from './router.js'
export type { RouteResult } from './router.js'
export {
  generateAccessToken, checkToken, hashPassword, verifyPassword, signJwt, verifyJwt, type JwtPayload,
} from './auth.js'
export {
  type CronDeliverValue, CRON_MAX_ATTEMPTS, CronExecutionRejectedError, DEFAULT_CRON_LABEL_MAX_CHARS,
  HEARTBEAT_OK_SILENT_MAX_CHARS, catalogRejectOutcome, cronDeliveryId, deriveDefaultCronLabel,
  isUserInitiatedCronJob, type CronDelegateHeartbeat, type CronDeliveryContext, type CronFile, type CronJob,
  type CronRetryEntry, type CronRunOutcome, type CronRunRecord, type CronRunStatus, type CronRunTrigger,
  computeNextRun, countMinuteHitsPerHour, cronMatches, deriveCronIndexPayload, frequencyQuotaError,
  getCatchupMinutes, getMaxJobs, getMaxPerHour, resolveCronOccurrence, resolveDueMinute, validateCronSchedule,
  classifySilentCronOutput, deliverCronViaAdapter, deliveryFailureOutcome, ensureCronFile,
  isUntouchedDefaultCronJob, backfillCronOccurrenceDelegateJobs, classifyCronOccurrenceRecovery,
  cronExecutionTapeIsReplaySafe, planCronRetry, startCronDelegateHeartbeat, CronScheduler,
} from './cron.js'
export {
  type GatewayEngineErrorEvent, type GatewayStreamEvent, type GatewayTerminalErrorCode, type GatewayTurnPhase,
  type ModelProgressPhase, type TurnResult, isSyntheticTaskNotificationEmptyResult, CcbMessageParser,
} from './ccbMessageParser.js'
export { createEvent, GatewayEventBus, eventBus, type GatewayEvent, type GatewayEventType } from './eventBus.js'
export { handleOpenAIRequest, type OpenAICompatDeps } from './openaiCompat.js'
export {
  localBackendSpawnOptions, createBackend, type TerminalBackendConfig, type SpawnOpts, type TerminalBackend,
  LocalBackend, DockerBackend,
} from './terminalBackend.js'
export {
  summarizeWebhookPayload, resolveTemplate, WebhookValidationError, maskWebhookSecret, redactWebhookSecret,
  type WebhookDeliverTarget, type WebhookDef, type WebhookWithEndpoint, type WebhookPublicItem,
  type WebhookLogEntry, MAX_WEBHOOK_LOGS, type WebhookCreateInput, type WebhookUpdatePatch,
  type WebhookAuthHeaders, type WebhookFile, WEBHOOK_ID_RE, WebhookRouter,
} from './webhooks.js'
export { RunLog } from './runLog.js'
export type { RunLogEntry } from './runLog.js'
export {
  applyGatewayLogLevel, createLogger, type LogLevel, type LogContext, gatewayLogLevel, type Logger, log,
} from './logger.js'
export {
  startMetricsCollection, serializeMetrics, httpRequestsTotal, httpRequestDuration, turnsTotal, turnDuration,
  turnTokens, toolCallsTotal, toolCallDuration, costTotal, sessionsActive, sessionCrashesTotal,
  wsConnectionsTotal, outboundRingReplayHitTotal, outboundRingReplayMissTotal, outboundRingEvictedTotal,
  outboundRingSizeBytes, modelHintAppliedTotal, usageLogInsertedTotal, delegateNotifyTotal,
  delegateNotifyLatencyMs, delegateCursorBackgroundAwaitTotal, usageLogDuplicateTotal, usageLogConflictTotal,
  usageLogFailedTotal, contextPressureTotal, contextCompactionsTotal, contextRebuildsTotal,
  contextPayloadOffloadsTotal,
} from './metrics.js'
export {
  type FrameClass, type StoreFrameOptions, type RingConfig, DEFAULT_RING_CONFIG, FENCED_TURN_CAP,
  type ReplayMissReason, type EvictionStats, type ReplayResult, OutboundRingBuffer,
} from './outboundRing.js'
// SDK routes are wire constants. Client construction and its value API live
// together in server.ts, the coordinator owner already exported above.
export {
  PROMPT_QUEUE_MUTATION_PATH, PROMPT_QUEUE_SNAPSHOT_PATH, PROMPT_QUEUE_DETAIL_PATH, PROMPT_QUEUE_CLAIM_PATH,
} from '@openclaude/protocol'
export type {
  PromptQueueWireOwner, PromptQueueDetail, PromptQueueClaimRequest, PromptQueueClaimResult,
  PromptQueueClientApi, PromptQueueClientConfig,
} from './promptQueueClient.js'
export {
  PROMPT_QUEUE_DISPATCH_REQUEST_TYPE, PROMPT_QUEUE_DISPATCH_RESULT_TYPE, PROMPT_QUEUE_DISPATCH_CANCEL_TYPE,
  PROMPT_QUEUE_DISPATCH_ACTIVATED_TYPE, PROMPT_QUEUE_GRANT_FIELD, type PromptQueueSessionContext,
  type PromptQueueDispatchRequest, type PromptQueueGrantMarker, type PromptQueueDispatchResult,
  type PromptQueueDispatchCancel, type PromptQueueDispatchActivated, type PromptQueueDispatchControl,
  type PromptQueueTurnLifecycle, type PromptQueueCoordinatorCallbacks, PromptQueueCoordinator,
} from './promptQueueCoordinator.js'
export {
  registerReleaseRide, getReleaseStatus, ReleaseBridgeError, type ReleaseBridgeClientOptions,
} from './ocReleaseBridgeClient.js'
export { classifyCodexErrorKind, buildCodexBillingEvent, CodexAdapter } from './engine/codexAdapter.js'
// P3-19 — grok/zcode adapter 的对称导出(与 ccb/codex 对齐)。模块各自导出
// 测试用 `_internals`,star re-export 会互相歧义,故具名导出。
export { GrokAdapter, readLatestGrokNativeHandoff, type GrokRouteOverride } from './engine/grokAdapter.js'
// Cursor Sand relay: the master's external API-key proxy drives it directly
// (serveMessages) to run cursor-* models for local Claude Code clients.
import {
  CursorSandRelay as CursorSandRelayBase,
  CURSOR_SAND_DIRECT_CLIENT_VERSION,
  CURSOR_SAND_DIRECT_CLIENT_SOURCE,
  classifyRelayTerminalCode,
  isSandRoutableModel,
  isNonRetryableUpstreamReason,
  stripNonRetryableMarker,
  describeUpstreamError,
  type CursorSandServeResult,
  type CursorSandUsage,
  type RelayCredentialKind,
  type UpstreamErrorInfo,
  type ServeMessagesOptions,
  type UsageEvidence,
  type TerminalEvidence,
} from './engine/cursorSandRelay.js'
export {
  CURSOR_SAND_DIRECT_CLIENT_VERSION,
  CURSOR_SAND_DIRECT_CLIENT_SOURCE,
  classifyRelayTerminalCode,
  isSandRoutableModel,
  isNonRetryableUpstreamReason,
  stripNonRetryableMarker,
  describeUpstreamError,
  type CursorSandServeResult,
  type CursorSandUsage,
  type RelayCredentialKind,
  type UpstreamErrorInfo,
  type ServeMessagesOptions,
  type UsageEvidence,
  type TerminalEvidence,
}
export { ZcodeAdapter, ZCODE_MAX_PROMPT_ARG_BYTES, type ZcodeRouteOverride } from './engine/zcodeAdapter.js'
// The public Pi adapter, platform and prompt API are assembled by sessionManager above.
export {
  BINARY_BLOCK_OMITTED_NOTICE, countBinaryInputBlocks, isBinaryInputBlock,
} from './engine/promptInput.js'
// Bounded paid Box-model transport reuses the existing Connect Exec wire codec.
export {
  encodeExecRequest, parseExecFramesStrict, type BoxCcExecRequest, type ExecFrame,
} from './engine/cursorBoxCcExec.js'
export {
  loadBoxBridgeMod, assertRemoteCcInteractiveRunner, boxCcInteractiveLaunchExec, type BoxBridgeMod,
} from './engine/cursorBoxCcInteractive.js'
// 模型执行权威(容器侧验签消费)。导出 CONTAINER_ATTEST_FRAME_TYPE 等常量供 commercial
// 侧的 parity 测试锁定 —— 两包不互相 import 生产代码,但「attest 帧 type 必须同值」这条
// 契约要有一处硬断言,否则改一侧就是静默失联(bridge 永远等不到 attest → 全站拒连接)。
export {
  AuthorityRejected, type AuthorityRejectCode, CONTAINER_ATTEST_FRAME_TYPE, type ContainerAttestFrame,
  attachTurnAuthority, buildContainerAttestFrame, getTurnAuthority, MODEL_AUTHORITY_CAPABILITY,
  MODEL_AUTHORITY_FIELD, stripModelAuthorityField, GATEWAY_CAPABILITY_SCHEMA_VERSION, isEngineLocalTurnExempt,
  isModelAuthorityRequired, type TurnExecutionDescriptor, type ConnectionAuthorityContext, AuthorityReplayCache,
  type ModelAuthorityConsumerOpts, ModelAuthorityConsumer,
} from './modelAuthority.js'
// 容器侧 catalog client(本地路径 cron/synthetic/delegate 的判定源)+ 上游请求凭据 header
// 的 wire 常量。commercial 的 fence(http/proxy/modelAuthorityGate.ts)另持一份同名常量
// (两包不互相 import 生产代码),漂移由 commercial 的 parity 测试硬断言锁定。
import {
  AUTHORITY_HEADER,
  DEFAULT_CONFIG_CHANGED_COOLDOWN_MS,
  LOCAL_CATALOG_HEADER,
  LOCAL_CATALOG_KIND,
  MODEL_CATALOG_EPOCH_PATH,
  MODEL_CATALOG_PATH,
  ModelCatalogClient,
  ModelCatalogUnavailableError,
  TURN_LEASE_HEADER,
  _setModelCatalogClientForTests,
  getLocalCatalogToken,
  getLocalCatalogView,
  getModelCatalogClient,
  invalidateModelCatalogOnConfigChanged,
  parseCatalogResponse,
  triggerLocalCatalogRefreshOnConfigChanged,
  type LocalCatalogModel,
  type LocalCatalogView,
} from './modelCatalogClient.js'
export {
  AUTHORITY_HEADER,
  DEFAULT_CONFIG_CHANGED_COOLDOWN_MS,
  LOCAL_CATALOG_HEADER,
  LOCAL_CATALOG_KIND,
  MODEL_CATALOG_EPOCH_PATH,
  MODEL_CATALOG_PATH,
  ModelCatalogClient,
  ModelCatalogUnavailableError,
  TURN_LEASE_HEADER,
  _setModelCatalogClientForTests,
  getLocalCatalogToken,
  getLocalCatalogView,
  getModelCatalogClient,
  invalidateModelCatalogOnConfigChanged,
  parseCatalogResponse,
  triggerLocalCatalogRefreshOnConfigChanged,
  type LocalCatalogModel,
  type LocalCatalogView,
}
// Both gateway consumers (container and external proxy) always share the
// catalog client's synchronous invalidation trigger, even on passthrough.
export class CursorSandRelay extends CursorSandRelayBase {
  protected onConfigChanged(): void {
    triggerLocalCatalogRefreshOnConfigChanged('cursor_relay_passthrough_409')
  }
}
export { RateLimiter } from './rateLimit.js'
export type { RateLimitConfig } from './rateLimit.js'
export {
  normalizeImageEditSource, orientedImageDimensions, normalizeImageEditMask, selectionBox,
  enforceMinSelectionBox, isOutpaintAspect, outpaintTargetDimensions, prepareImageOutpaint,
  compositeImageOutpaint, prepareImageEdit, compositeImageEdit, IMAGE_EDIT_PRICE_CREDITS, type ImageEditJob,
  type OutpaintAspect,
} from './imageEdit.js'
export {
  parseTrustedCollabParentHeaders, matchBridgeApiAllowlist, matchCommercialContainerApiProxy,
  type BridgeApiAllowRule, COLLAB_BRIDGE_SESSION_HEADER, COLLAB_BRIDGE_AGENT_HEADER, COLLAB_BRIDGE_MODEL_HEADER,
  COLLAB_BRIDGE_SESSION_ID_RE, COLLAB_BRIDGE_AGENT_ID_RE, COLLAB_BRIDGE_MODEL_ID_RE, type TrustedCollabParent,
  BRIDGE_API_ALLOWLIST, CODEX_NATIVE_BRIDGE_HEADER,
} from './bridgeApiAllowlist.js'
export {
  createPlaywrightContainerPreviewLauncher, resolvePlaywrightMcpPackageJson, verifyContainerPreviewUpgrade,
  probeHtmlApplication, type ContainerPreviewLog, type ContainerPreviewBrowserLauncher,
  type ContainerPreviewHandlerOptions, type AcceptedContainerPreviewAssertion, ContainerPreviewHandler,
} from './containerPreview.js'
export { parseByteRange, serveFileFdWithRange } from './httpRange.js'
export type { ByteRange } from './httpRange.js'
// V3 P1.7 slice 7c — container 侧 wechat outbound 适配器(personal 不用)。
// cli launcher 在容器 env 全集时 `channelFactories.push(() => makeV3WechatOutboundAdapter({config}))`。
export {
  makeV3WechatOutboundAdapter, makeV3QqbotOutboundAdapter, readV3WechatOutboundConfig,
  type V3WechatOutboundConfig,
} from './v3WechatOutbound.js'
// Per-model extra system prompt 注入钩子 — commercial 启动时 setModelHintProvider(...)
// 注册查询函数(查 PricingCache.extra_system_prompt)。Personal 不调即 noop。
// 仅 export setter + 类型,不暴露 promptSlots 内部 helper,避免被外部误依赖。
export { setModelHintProvider, type ModelHintProvider } from './promptSlots.js'
// Literature skill 注入钩子 — commercial 启动时 setLiteratureSkillProvider(...)
// 注册"读 DB → 返渲染好的 SKILLS_LITERATURE slot"查询函数。Personal 不调即 noop。
// 仅 export setter + 类型,不暴露内部 helper,避免外部误依赖 buildLiteratureSkillSlot()。
export { setLiteratureSkillProvider, type LiteratureSkillProvider } from './promptSlots.js'
// host 静态 provider 平台直连 key seam — commercial 启动时 setHostStaticProviderKeys(...)
// 注入平台静态 key 表(供 host 平台 agent 合成首帧解析到静态模型后 CCB 子进程直连上游)。
// Personal 不调即恒 null = 整块 no-op(settings.json 继续掌权,零行为变化)。见 hostStaticProviders。
export { setHostStaticProviderKeys } from './hostStaticProviders.js'

export {
  type ContentReviewAlert, inboundSessionKey, isContentReviewSessionBanned, observeUserContentReview,
  setContentReviewAlerter, setContentReviewPrefilter,
} from './jevContentReview.js'

// Content review management seams: commercial consumes the package boundary,
// never another package's src path. Keep the public surface intentionally small.
export { getContentReviewStore } from './contentReviewStore.js'
export { shouldBanForStrikes, violationInbox } from './contentReviewNotice.js'
export {
  BRIDGE_CONTAINER_ID_HEADER, BRIDGE_NONCE_HEADER, BRIDGE_REQ_NONCE_HEADER, BRIDGE_SIG_HEADER, BRIDGE_TS_HEADER,
  InternalBridgeReplayCache, buildSignedInternalBridgeHeaders, canonicalizeBridgePathAndQuery,
  computeInternalBridgeRequestSig, verifyInternalBridgeAuth, verifyInternalBridgeAuthDetailed,
} from './routes/internalBridgeAuth.js'
export {
  CONTAINER_PAGE_TOKEN_PREFIX, INTERNAL_OFFICE_PREVIEW_PAGE_PATH, INTERNAL_OFFICE_PREVIEW_PATH,
} from './routes/officePreviewRoute.js'
export { INTERNAL_SWARM_COMMAND_PATH, INTERNAL_SWARM_USER_ID_HEADER } from './routes/swarmCommandRoute.js'
export { SWARM_COMMAND_ROUTE_RE } from './swarmCommand.js'
export {
  SESSION_BG_COMMAND_ID_RE, cancelSessionBgCommand, listSessionBgCommands, reapSessionBgCommandsByClass,
  sweepExpiredSessionBgCommands, type CancelSessionBgCommandResult, type ReapSessionBgCommandsResult,
  type SessionBgCommandItem, type SessionBgCommandOwnerFilter, type SweepExpiredSessionBgCommandsResult,
} from './sessionBgCommands.js'
export {
  cancelSingleDelegateJob, type CancelSingleDelegateJobResult, type DelegateCancelHost,
} from './delegateCancel.js'
export {
  INTERNAL_SESSION_BG_CMD_CANCEL_RE, INTERNAL_SESSION_BG_STATE_RE, INTERNAL_SESSION_DELEGATE_CANCEL_RE,
  listSessionOriginCrons, type CronJobsWithMetaReader, type SessionOriginCronItem,
} from './routes/sessionBackgroundRoute.js'
export {
  DEPRECATED_PROVIDERS, LEGACY_MODEL_POINTER_ALIASES, gcCronOccurrenceTapes, gcDelegateInflightSurface,
  gcRetryQueueQuarantine, gcStaleBakFiles, healConfigModelPointers, resolveHealedModelPointer,
  resolveHealedProvider, runRuntimeHygieneGc, type ConfigPointerSelfHealReport,
  type HealConfigModelPointersOptions, type RuntimeHygieneGcOptions, type RuntimeHygieneGcReport,
} from '@openclaude/storage'

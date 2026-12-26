export * from './server.js'
export { resolveV5WebRoot, resolveV5WebAssetsPool } from './webRootOverlay.js'
export type { WebRootDecision } from './webRootOverlay.js'
export * from './sessionManager.js'
export * from './subprocessRunner.js'
// M0 engine 适配层(EngineAdapter 契约 / 中立事件权威源 / registry / CCB 实现)
export * from './engine/engineEvents.js'
export * from './engine/engineAdapter.js'
export { ENGINE_SESSION_ID_PREFIX, engineSessionId } from './engine/engineSessionId.js'
export * from './engine/registry.js'
export * from './engine/ccbAdapter.js'
export { Router } from './router.js'
export type { RouteResult } from './router.js'
export * from './auth.js'
export * from './cron.js'
export * from './ccbMessageParser.js'
export * from './eventBus.js'
export * from './openaiCompat.js'
export * from './terminalBackend.js'
export * from './webhooks.js'
export { RunLog } from './runLog.js'
export type { RunLogEntry } from './runLog.js'
export * from './logger.js'
export * from './metrics.js'
export * from './outboundRing.js'
// SDK routes are wire constants. Client construction and its value API live
// together in server.ts, the coordinator owner already exported above.
export {
  PROMPT_QUEUE_MUTATION_PATH,
  PROMPT_QUEUE_SNAPSHOT_PATH,
  PROMPT_QUEUE_DETAIL_PATH,
  PROMPT_QUEUE_CLAIM_PATH,
} from '@openclaude/protocol'
export type {
  PromptQueueWireOwner,
  PromptQueueDetail,
  PromptQueueClaimRequest,
  PromptQueueClaimResult,
  PromptQueueClientApi,
  PromptQueueClientConfig,
} from './promptQueueClient.js'
export * from './promptQueueCoordinator.js'
export * from './ocReleaseBridgeClient.js'
export * from './engine/codexAdapter.js'
// P3-19 — grok/zcode adapter 的对称导出(与 ccb/codex 对齐)。模块各自导出
// 测试用 `_internals`,star re-export 会互相歧义,故具名导出。
export {
  GrokAdapter,
  readLatestGrokNativeHandoff,
  type GrokRouteOverride,
} from './engine/grokAdapter.js'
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
export {
  ZcodeAdapter,
  ZCODE_MAX_PROMPT_ARG_BYTES,
  type ZcodeRouteOverride,
} from './engine/zcodeAdapter.js'
// The public Pi adapter, platform and prompt API are assembled by sessionManager above.
export {
  BINARY_BLOCK_OMITTED_NOTICE,
  countBinaryInputBlocks,
  isBinaryInputBlock,
} from './engine/promptInput.js'
// Bounded paid Box-model transport reuses the existing Connect Exec wire codec.
export { encodeExecRequest, parseExecFramesStrict, type BoxCcExecRequest,
  type ExecFrame } from './engine/cursorBoxCcExec.js'
export {
  loadBoxBridgeMod,
  assertRemoteCcInteractiveRunner,
  boxCcInteractiveLaunchExec,
  type BoxBridgeMod,
} from './engine/cursorBoxCcInteractive.js'
// 模型执行权威(容器侧验签消费)。导出 CONTAINER_ATTEST_FRAME_TYPE 等常量供 commercial
// 侧的 parity 测试锁定 —— 两包不互相 import 生产代码,但「attest 帧 type 必须同值」这条
// 契约要有一处硬断言,否则改一侧就是静默失联(bridge 永远等不到 attest → 全站拒连接)。
export * from './modelAuthority.js'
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
export * from './imageEdit.js'
export * from './bridgeApiAllowlist.js'
export * from './containerPreview.js'
export { parseByteRange, serveFileFdWithRange } from './httpRange.js'
export type { ByteRange } from './httpRange.js'
// V3 P1.7 slice 7c — container 侧 wechat outbound 适配器(personal 不用)。
// cli launcher 在容器 env 全集时 `channelFactories.push(() => makeV3WechatOutboundAdapter({config}))`。
export {
  makeV3WechatOutboundAdapter,
  makeV3QqbotOutboundAdapter,
  readV3WechatOutboundConfig,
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
  type ContentReviewAlert,
  inboundSessionKey,
  isContentReviewSessionBanned,
  observeUserContentReview,
  setContentReviewAlerter,
  setContentReviewPrefilter,
} from './jevContentReview.js'

// Content review management seams: commercial consumes the package boundary,
// never another package's src path. Keep the public surface intentionally small.
export { getContentReviewStore } from './contentReviewStore.js'
export { shouldBanForStrikes, violationInbox } from './contentReviewNotice.js'
export {
  BRIDGE_CONTAINER_ID_HEADER,
  BRIDGE_NONCE_HEADER,
  BRIDGE_REQ_NONCE_HEADER,
  BRIDGE_SIG_HEADER,
  BRIDGE_TS_HEADER,
  InternalBridgeReplayCache,
  buildSignedInternalBridgeHeaders,
  canonicalizeBridgePathAndQuery,
  computeInternalBridgeRequestSig,
  verifyInternalBridgeAuth,
  verifyInternalBridgeAuthDetailed,
} from './routes/internalBridgeAuth.js'
export {
  CONTAINER_PAGE_TOKEN_PREFIX,
  INTERNAL_OFFICE_PREVIEW_PAGE_PATH,
  INTERNAL_OFFICE_PREVIEW_PATH,
} from './routes/officePreviewRoute.js'
export {
  INTERNAL_SWARM_COMMAND_PATH,
  INTERNAL_SWARM_USER_ID_HEADER,
} from './routes/swarmCommandRoute.js'
export { SWARM_COMMAND_ROUTE_RE } from './swarmCommand.js'
export {
  SESSION_BG_COMMAND_ID_RE,
  cancelSessionBgCommand,
  listSessionBgCommands,
  reapSessionBgCommandsByClass,
  sweepExpiredSessionBgCommands,
  type CancelSessionBgCommandResult,
  type ReapSessionBgCommandsResult,
  type SessionBgCommandItem,
  type SessionBgCommandOwnerFilter,
  type SweepExpiredSessionBgCommandsResult,
} from './sessionBgCommands.js'
export {
  cancelSingleDelegateJob,
  type CancelSingleDelegateJobResult,
  type DelegateCancelHost,
} from './delegateCancel.js'
export {
  INTERNAL_SESSION_BG_CMD_CANCEL_RE,
  INTERNAL_SESSION_BG_STATE_RE,
  INTERNAL_SESSION_DELEGATE_CANCEL_RE,
  listSessionOriginCrons,
  type CronJobsWithMetaReader,
  type SessionOriginCronItem,
} from './routes/sessionBackgroundRoute.js'
export {
  DEPRECATED_PROVIDERS,
  LEGACY_MODEL_POINTER_ALIASES,
  gcCronOccurrenceTapes,
  gcDelegateInflightSurface,
  gcRetryQueueQuarantine,
  gcStaleBakFiles,
  healConfigModelPointers,
  resolveHealedModelPointer,
  resolveHealedProvider,
  runRuntimeHygieneGc,
  type ConfigPointerSelfHealReport,
  type HealConfigModelPointersOptions,
  type RuntimeHygieneGcOptions,
  type RuntimeHygieneGcReport,
} from '@openclaude/storage'

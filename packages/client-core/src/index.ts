/**
 * @openclaude/client-core 公共入口（零 DOM）。
 * 注意：架构门禁禁止 index.ts 使用 `export *`，这里只做显式具名导出；
 * 其余模块通过子路径导入（`@openclaude/client-core/chat/model` 等）。
 */
export type {
  AuthCredentialAdapter,
  CrossTabSyncAdapter,
  CrossTabSyncEvent,
  CrossTabSyncListener,
  HttpRequestInitLike,
  HttpResponseLike,
  KeyValueStorageAdapter,
  PutSessionResult,
  RefreshLockAdapter,
  RuntimeEnvAdapter,
  SessionStorageAdapter,
  StoredPendingControl,
  StoredPendingDispatch,
  StoredPendingDispatchRecord,
  StoredSessionRecord,
  WebSocketLike,
} from "./adapters";
export {
  BUILTIN_PROFILES,
  DEFAULT_PROFILE_ID,
  ProfileKeyError,
  assertValidProfileId,
  buildProfileApiUrl,
  buildProfileBroadcastChannelName,
  buildProfileDispatchStoreName,
  buildProfileRefreshTokenKey,
  buildProfileSessionStoreName,
  buildProfileWsUrl,
  createCustomProfile,
  findBuiltinProfile,
  isValidProfileId,
  safeUserKey,
  validateServerProfile,
} from "./profile";
export type { DeployEnv, ProfileValidationResult, ServerProfile } from "./profile";
export { createMemoryAuthSession } from "./auth/authSession";
export {
  decideSessionPut,
  isStaleRemoteSession,
  nextWriteEpoch,
  normalizeWriteEpoch,
  shouldApplyRemoteEpoch,
} from "./chat/sessionPersistencePolicy";
export type { SessionPutDecision } from "./chat/sessionPersistencePolicy";
export {
  IDLE_TURN_PHASE,
  canEmitTerminalErrorCard,
  deriveTurnLifecyclePhase,
  isTurnPhaseActive,
  isTurnPhaseInFlight,
  isTurnPhaseTerminal,
  selectTurnActivitySnapshot,
  syncSessionTurnPhase,
  transitionTurnPhase,
  turnPhaseClientMessageId,
} from "./chat/turnLifecycle";
export type {
  TurnActivitySnapshot,
  TurnLifecycleEvent,
  TurnLifecycleOutcome,
  TurnLifecyclePhase,
} from "./chat/turnLifecycle";
export { resolveTurnErrorCard } from "./chat/turnErrorCardResolver";
export type {
  FrozenErrorCardSnapshot,
  ResolveTurnErrorCardOptions,
  ResolvedTurnErrorCard,
  ResolvedTurnErrorCardModel,
  TurnErrorCardSource,
  TurnErrorCardTone,
} from "./chat/turnErrorCardResolver";
export {
  createCrossTabSyncCore,
  createInProcessCrossTabHub,
  createNoopCrossTabSync,
  mintTabId,
  parseCrossTabEvent,
} from "./chat/crossTabCore";
export type { CrossTabSyncCoreOptions, CrossTabTransport } from "./chat/crossTabCore";
export {
  createCookieAuthCredentialAdapter,
  createKeyValueAuthCredentialAdapter,
  createMemoryKeyValueStorage,
  createMemoryRefreshLock,
} from "./hosts/memoryHosts";
export {
  createMemorySessionBacking,
  createMemorySessionStorage,
} from "./hosts/memorySessionStorage";
export type { MemorySessionBacking, MemorySessionStorageOptions } from "./hosts/memorySessionStorage";
export { getRuntimeEnv, setRuntimeEnv } from "./runtimeEnvRegistry";
export {
  DEFAULT_PENDING_DECISIONS_POLL_MS,
  DEFAULT_PENDING_DECISIONS_THROTTLE_MS,
  DEFAULT_PENDING_DECISIONS_WS_POLL_MS,
  PENDING_DECISION_SOURCES,
  PENDING_DECISION_SOURCE_LABELS,
  computePendingDecisionCounts,
  createEmptyPendingDecisionsSnapshot,
  createPendingDecisionsController,
  isInteractiveOnlyPendingDecision,
  sanitizePendingDecisionItems,
} from "./pendingDecisions/index.js";
export type {
  PendingDecisionResolveOptions,
  PendingDecisionResolveOutcome,
  PendingDecisionResolvedEvent,
  PendingDecisionResolvingEntry,
  PendingDecisionsController,
  PendingDecisionsControllerDeps,
  PendingDecisionsErrorInfo,
  PendingDecisionsListPayload,
  PendingDecisionsRefreshOptions,
  PendingDecisionsRefreshResult,
  PendingDecisionsSnapshot,
  PendingDecisionsTransportError,
} from "./pendingDecisions/index.js";

/**
 * Runtime-neutral protocol projections for storage, gateways, adapters and the CLI.
 * Importing this surface must not load Node's signing, receipt or evidence runtimes.
 * Keep explicit exports: Node-only operations stay on the complete package entry.
 */
export { isHiddenSystemAgentId, isTopLevelInteractiveSessionKey } from './agentVisibility.js'
export { type ContextFeature, resolveContextFeature } from './contextGovernance.js'
export { ANTIGRAVITY_DEFAULT_STRONG_MODEL } from './antigravityFailover.js'
export {
  AUTHORITY_TURN_MAX_LIFETIME_MS,
  TURN_LEASE_GRACE_MS,
  BOX_NATIVE_CONTEXT_OWNER,
  DURABLE_TURN_DISPATCH_CAPABILITY,
  MODEL_AUTHORITY_FIELD,
} from './authorityWire.js'
export { isBoxApiModel } from './boxApiModels.js'
export { isCollaborationMode, type CollaborationMode } from './collaboration.js'
export { MEMBER_DELEGATIONS_PER_TURN_DEFAULT, type RuntimeConfigWirePayload } from './configContracts.js'
export {
  classifyNotifyLane,
  isDelegateParentEngine,
  type DelegateParentEngine,
  type JobTerminal,
  type NotifyLane,
} from './delegation.js'
export {
  PLATFORM_REASONING_EFFORTS,
  type PlatformReasoningEffort,
  boxClaudeRunner,
  ANTIGRAVITY_ENGINE_MODEL_IDS,
  CODEX_ENGINE_MODEL_IDS,
  CURSOR_ENGINE_MODEL_IDS,
  GROK_ENGINE_MODEL_IDS,
  PI_ENGINE_MODEL_IDS,
  ZCODE_ENGINE_MODEL_IDS,
  GEMINI_EMBEDDING_2_MODEL,
} from './engineModels.js'
export { EVENTS_SCHEMA_VERSION } from './events.js'
export { scrubToolBrokerEnv } from './exec-env/brokerChannel.js'
export {
  isClientMessageId,
  type OutboundError,
  type OutboundMessage,
  type OutboundTurnStatus,
  type SysContextRebuilt,
  type Peer,
} from './frames.js'
export { PublicModelEngineSchema } from './httpContracts.js'
export { IdentityCompatError } from './identityCompat.js'
export {
  canonicalUserFailureCode,
  PROMPT_PRIVACY_MESSAGE,
  PROMPT_PRIVACY_UNAVAILABLE,
} from './idleRecoveryError.js'
export {
  ANTIGRAVITY_RELAY_PREFIX,
  CODEX_RELAY_PREFIX,
  GROK_RELAY_PREFIX,
  MARKETPLACE_LOCAL_RELAY_PREFIX,
  ZCODE_RELAY_PREFIX,
  TURN_DISPATCH_STATE_PATH,
  TURN_LEASE_RENEW_PATH,
  MEMORY_GEMINI_PATH,
  MODEL_CATALOG_PATH,
  MODEL_CATALOG_EPOCH_PATH,
  MODEL_CATALOG_PROJECTION_FORMAT,
} from './internalRoutes.js'
export { measureLogWrite } from './logWriteTiming.js'
export type { ModelAuthorityEngine } from './modelAuthority.js'
export {
  modelHistorySemanticRole,
  modelHistorySemanticText,
  estimateModelHistoryTokens,
  type ProjectedModelHistoryRow,
  modelHistoryRoleLabel,
  projectModelHistoryForReplay,
  type ModelHistorySemanticRole,
} from './modelHistory.js'
export { effectivePromptPrivacy, TURN_PROMPT_SCOPE_HEADER } from './promptPrivacy.js'
export {
  CODEX_REMOTE_BACKEND,
  parseCodexExecutionBackend,
  type CodexExecutionBackend,
} from './remoteExecutionBackend.js'
export {
  readServerFeatures,
  SERVER_FEATURE_KEYS,
  isEnvFlagOn,
  type OptionalServerFeatureKey,
  type ServerFeatureKey,
  type ServerFeatures,
} from './serverFeatures.js'
export { CANONICAL_SESSION_ID_RE, isCanonicalSessionId, parseSessionKey } from './sessionKey.js'
export { STATIC_KEY_INBOUND_MODEL_IDS } from './staticKeyProviders.js'
export { TRACE_ID_HEADER, parseTraceIdCandidate, newTraceId } from './traceId.js'
export {
  type TurnErrorCode,
  TURN_ERROR_TAXONOMY,
  isDisplayableServerMessage,
  turnErrorSemantics,
} from './turnErrorTaxonomy.js'
export { attachmentTotalExceededFailureCode, parseAttachmentTotalExceeded } from './uploadLimits.js'
export { withUserError, USER_ERROR_CATALOG, getUserError } from './userErrorCatalog.js'
export { createPresentOptionsCodec, PRESENT_OPTIONS_LIMITS, type PresentOption, type PresentOptionsPayload } from './presentOptions.js'

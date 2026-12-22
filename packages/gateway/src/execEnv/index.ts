/**
 * OCV5-890 Layer 3 — Execution Environment runtime public barrel.
 * Explicit named re-exports only (R2-export-star compliant).
 */
export {
  BoundedDeltaStreamBuffer,
  EXEC_ENV_JOB_DEFAULT_CLOSE_DRAIN_MS,
  EXEC_ENV_JOB_DEFAULT_KILL_GRACE_MS,
  EXEC_ENV_JOB_DEFAULT_MAX_LIFETIME_MS,
  EXEC_ENV_JOB_DEFAULT_TOMBSTONE_MAX,
  EXEC_ENV_JOB_HEAD_BYTES,
  EXEC_ENV_JOB_MAX_OUTPUT_BYTES,
  EXEC_ENV_JOB_TAIL_BYTES,
  ExecEnvJobError,
  ExecEnvJobRegistry,
  hasAliveVerifiedProcessGroup,
  leadingContinuationUtf8Count,
  parseProcStatStartTimeTicks,
  readProcStartTimeTicks,
  readProcStartTimeTicksAsync,
  sendVerifiedGroupSignalAsync,
  trailingIncompleteUtf8Count,
} from './jobRegistry.js'
export type {
  BoundedDeltaReadResult,
  BoundedDeltaStreamBufferOptions,
  ExecEnvJobErrorCode,
  ExecEnvJobRegistryOptions,
  ExecEnvJobStartResult,
  ExecEnvMigrationTombstoneResult,
  ExecEnvReapStopProof,
  ExecEnvStartJobSpec,
  ExecEnvWaitJobAction,
  ExecEnvWaitJobResult,
  WaitJobOptions,
} from './jobRegistry.js'

export { ExecEnvLeaseError, ExecEnvLeaseManager } from './execEnvLease.js'
export type {
  AttachmentDigestSnapshotProviders,
  ExecEnvIncarnationRecord,
  ExecEnvLeaseErrorCode,
  ExecEnvLeaseManagerOptions,
  ExecEnvLeaseRecord,
  ExecEnvLeaseState,
  ExecEnvLiveBrowserSnapshot,
  ExecEnvPreviewPort,
  ExecEnvRepoBinding,
  ExecEnvRuntimeAttachmentDigest,
  IssueExecEnvLeaseInput,
  RebindBrainResult,
} from './execEnvLease.js'

export {
  SCOPED_CAPABILITY_TOKEN_PREFIX,
  ScopedCapabilityTokenAuthority,
  ScopedCapabilityTokenError,
  constantTimeBytesEqual,
  rfc2104HmacSha256,
} from './scopedCapabilityToken.js'
export type {
  IssueScopedCapabilityTokenInput,
  ScopedCapabilityTokenAuthorityOptions,
  ScopedCapabilityTokenErrorCode,
  ScopedToolCapabilityClaims,
  VerifyScopedCapabilityTokenExpected,
} from './scopedCapabilityToken.js'

export {
  CAPABILITY_TOKEN_LIMIT_IDS,
  CAPABILITY_TOKEN_LIMITS,
  CAPABILITY_TOKEN_PREFIX,
  createCapabilityTokenAuthority,
  createCapabilityTokenLimitRegistry,
  mintCapabilityToken,
  verifyCapabilityToken,
} from './capabilityToken.js'
export type {
  CapabilityTokenAuthority,
  CapabilityTokenAuthorityOptions,
  CapabilityTokenClaimInput,
  CapabilityTokenFailureCode,
  CapabilityTokenReissueResult,
  CapabilityTokenVerifyResult,
  MintCapabilityTokenInput,
  ReissueCapabilityTokenInput,
  VerifyCapabilityTokenOptions,
} from './capabilityToken.js'

export {
  TOOL_BROKER_DEFAULT_ABORT_SETTLE_GRACE_MS,
  TOOL_BROKER_DEFAULT_DETACHED_FALLBACK_MS,
  TOOL_BROKER_DEFAULT_MAX_CONCURRENCY,
  TOOL_BROKER_DEFAULT_MAX_INLINE_PAYLOAD_BYTES,
  ToolBrokerPolicyError,
  ToolBrokerServer,
  extractActionPolicyTarget,
  loadAuthoritativeBrokerActionPolicy,
  resolveAuthoritativeShellHookGuardMode,
} from './toolBroker.js'
export type { GuardMode } from '../agentEfficiencyGuard.js'
export type {
  DetachedApprovalCard,
  ReadOnlyLeaseToolAuthorizer,
  RegisteredToolDefinition,
  SpilledBlobRefOutput,
  ToolApprovalDecision,
  ToolApprovalHandler,
  ToolApprovalRequest,
  ToolBrokerInvokeRequest,
  ToolBrokerResultEnvelope,
  ToolBrokerServerOptions,
  ToolExecutionContext,
  ToolHandler,
  ToolSpillBlobFn,
} from './toolBroker.js'

export {
  ContainerLinkToolBrokerClient,
  ContainerLinkToolBrokerHost,
  TOOL_BROKER_LOCAL_PREFIX,
  ToolBrokerTransportError,
  createInMemoryFrameLinkPair,
  isReservedToolBrokerFrame,
  isToolBrokerWireFrame,
  openChannel,
  parseToolBrokerWireFrame,
} from './containerLinkBrokerTransport.js'
export type {
  ContainerLinkToolBrokerClientOptions,
  ContainerLinkToolBrokerHostOptions,
  FrameLinkLike,
  OpenToolBrokerChannelOptions,
  ToolBrokerRebindAck,
  ToolBrokerWireFrame,
} from './containerLinkBrokerTransport.js'

export { createLiveExecEnvHandle } from './liveExecEnvHandle.js'
export type {
  LiveExecEnvHandle,
  LiveExecEnvHandleOptions,
  OpenExecEnvFrameLinkContext,
  OpenExecEnvFrameLinkFn,
} from './liveExecEnvHandle.js'

export {
  DESKTOP_EXEC_ENV_FLAG,
  DESKTOP_NODE_TOOL_NAMES,
  DesktopNodeToolHost,
  isDesktopExecEnvEnabled,
  parseWorkspaceAddDirs,
  resolveDesktopExecutionRoot,
  type DesktopNodeToolHostOptions,
} from './desktopNodeToolHost.js'

export {
  DEFAULT_OCP_CAPABILITY_AUD,
  TOOL_BROKER_OCP_BRIDGE_LIMIT_IDS,
  TOOL_BROKER_OCP_BRIDGE_LIMITS,
  createToolBrokerOcpBridge,
  createToolBrokerOcpBridgeLimitRegistry,
  extractToolNameFromCapabilityRef,
  formatOcpCapabilityRef,
  isOcpCapabilityToken,
  mapOcpCapabilityFailureCode,
  verifyOcpCapabilityForBrokerCall,
} from './toolBrokerOcpBridge.js'
export type {
  ToolBrokerOcpArtifactSpillHook,
  ToolBrokerOcpArtifactSpillInput,
  ToolBrokerOcpArtifactSpillResult,
  ToolBrokerOcpAuthorizeAndExecuteInput,
  ToolBrokerOcpBoundedOutput,
  ToolBrokerOcpBoundedReceipt,
  ToolBrokerOcpBridge,
  ToolBrokerOcpBridgeOptions,
  ToolBrokerOcpCapabilityVerifyInput,
  ToolBrokerOcpCapabilityVerifyResult,
  ToolBrokerOcpExecutionResult,
  ToolBrokerOcpFormatOutputFn,
} from './toolBrokerOcpBridge.js'

export {
  buildCleanSandboxEnv,
  buildCowSandboxBwrapArgs,
  captureDiffToArtifactStore,
  detectBwrapInfo,
  runInCowSandbox,
} from './cowSandbox.js'
export type {
  CowDiffManifest,
  CowFile,
  CowSandboxLimits,
  CowSandboxOptions,
} from './cowSandbox.js'

export { createCredentialProxy } from './credentialProxy.js'
export type {
  CredentialProxyOptions,
  CredentialRegistration,
} from './credentialProxy.js'

export {
  COW_SANDBOX_RUNNER_LIMIT_IDS,
  COW_SANDBOX_RUNNER_LIMITS,
  createCowSandboxRunnerLimitRegistry,
  createCowSandboxToolRunner,
  executeSandboxedToolCall,
} from './cowSandboxToolRunner.js'
export type {
  CowSandboxAuthFailureCode,
  CowSandboxExecutionOverrides,
  CowSandboxRunnerHooks,
  CowSandboxToolRunner,
  CowSandboxToolRunnerOptions,
  ExecuteSandboxedToolCallInput,
  ExecuteSandboxedToolCallResult,
  SandboxArgsInput,
  SandboxCredentialRegistration,
  StandaloneExecuteSandboxedToolCallInput,
} from './cowSandboxToolRunner.js'

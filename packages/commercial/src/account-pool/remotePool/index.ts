export {
  defaultAgentRemoteRoot,
  defaultRemoteDriverRegistryPath,
  computeRemoteCoreDigest,
  computeRemoteDriverDigest,
  loadRemoteDriverRegistry,
  legacyProfileEngineForAuthority,
  legacyBindingEngineForAuthority,
  type RemoteDriverRegistryEntry,
} from './registry.js'
export {
  verifyProfileReadyForV4,
  recordDriverProbeSnapshot,
  recordProductionDriverProbeSnapshot,
  completeProductionDriverVerificationRun,
  completeDriverVerificationRun,
  reapExpiredDriverVerificationRuns,
  recordProductionDriverProbeFailure,
  REMOTE_DRIVER_VERIFICATION_SESSION_PREFIX,
  REMOTE_DRIVER_VERIFICATION_REQUEST_PREFIX,
  REMOTE_DRIVER_VERIFICATION_CASE_LANES,
  type RemoteDriverVerificationCaseLane,
  verificationSessionKeyForRun,
  verificationSessionKeyForCaseLane,
  verificationTurnRequestId,
  isReservedVerificationSessionKey,
  computeProbeFingerprintTs,
  type VerificationRunView,
  claimDriverVerificationRun,
  renewDriverVerificationLease,
  extractRemoteProbeErrorCode,
  isRemoteProbeDigestMismatchError,
  DEFAULT_MAX_PROBE_AGE_MS,
  type RecordDriverProbeInput,
  type RecordDriverProbeResult,
  type VerificationEvidenceMetadata,
  type CompleteDriverVerificationInput,
  type RecordProductionDriverProbeInput,
  type CompleteProductionDriverVerificationInput,
  type CompleteDriverVerificationResult,
  type RecordProductionDriverProbeFailureInput,
  type RecordProductionDriverProbeFailureResult,
} from './driftCoordinator.js'
export {
  computeRemoteSlotGroupId,
  resolveRemoteDriverV4ExecKeyPath,
  assertNoPendingRemoteBillingForSession,
  placeRemoteDriverLane,
  type RemotePoolSshTarget,
  recordRemoteDriverLaneState,
  recordRemoteDriverStartAttempt,
  recordRemoteDriverNativeSession,
  SLOT_GROUP_ID_RE,
  MAX_LANES_PER_SLOT_GROUP,
  type PlaceRemoteDriverLaneInput,
  type PlaceRemoteDriverLaneOptions,
  type RemoteDriverPlacementResult,
  type ExcludeCurrentPreparedBinding,
} from './placement.js'
export {
  resolveRemoteV4DrainSocketPath,
  getMasterRemoteReleaseDrainCoordinator,
  startRemoteReleaseDrainSocketServer,
  DEFAULT_REMOTE_V4_DRAIN_SOCKET,
  type DrainableRelayHandle,
  type RemoteReleaseDrainStatus,
  RemoteReleaseDrainCoordinator,
  type RemoteReleaseDrainSocketHandle,
} from './drainGate.js'
export {
  executeLiveRemoteDriverProbe,
  probeRemoteDriverProfileLive,
  type ProbeRemoteDriverProfileLiveInput,
  type ProbeRemoteDriverProfileLiveOptions,
  type ProbeRemoteDriverProfileLiveResult,
  type ExecuteLiveRemoteDriverProbeResult,
} from './liveProbe.js'
export {
  computeProductionConformanceSuiteDigest,
  convertProfileToDriverV4,
  revertDriverV4ProfileToLegacy,
  type LegacyProfileCutoverBackup,
  type ConvertProfileToDriverV4Input,
  type ConvertProfileToDriverV4Result,
  type RevertDriverV4ProfileInput,
  type RevertDriverV4ProfileResult,
} from './profileCutover.js'
export {
  resolveProbedUpstreamModel,
  buildBridgeFilesForDriver,
  buildDefaultDriverContextForNode,
  type DefaultDriverContextForNodeInput,
} from './modelResolution.js'
export {
  normalizeVerificationPolicy,
  loadVerificationPolicy,
  upsertVerificationPolicy,
  authorizeProfileInVerificationPolicy,
  assertVerificationRunAuthorized,
  admitVerificationTurnBudget,
  REMOTE_DRIVER_VERIFICATION_POLICY_KEY,
  type AuthorizedVerificationProfileBinding,
  type RemoteDriverVerificationPolicy,
  DEFAULT_VERIFICATION_POLICY,
} from './verificationBudget.js'
export {
  createDriverVerificationCatalog,
  syncProfileOffersCatalogState,
  type CreateDriverVerificationCatalogInput,
  type VerificationCatalogHandle,
} from './verificationCatalog.js'
export {
  verifySandboxRedProofForDriver,
  type SandboxRedRequirementProof,
  type SandboxRedDriverProof,
  type SandboxRedProofFile,
  type VerifySandboxRedProofInput,
  type VerifiedSandboxRedProof,
} from './sandboxRedProof.js'
export {
  proveVerificationRuntime,
  proveVerificationContainer,
  buildProveRunLocalStoppedPy,
  proveVerificationRunLocalStopped,
  V4_VERIFICATION_WORKER_DIST,
  PINNED_V4_RUNTIME_FILES,
  type ProveVerificationRuntimeDeps,
  type VerificationRuntimeProof,
  type VerificationContainerAuditInput,
  type VerificationContainerProofResult,
} from './verificationRuntimeProof.js'
export {
  runAllVerificationCases,
  type VerificationExecutedCall,
  type VerificationTurnResult,
  type VerificationLaneCloseResult,
  type VerificationSubLaneHandle,
  type VerificationCaseContext,
  assertRemoteStopProof,
} from './verificationCases.js'
export {
  executeDriverVerificationRun,
  type DriverVerificationExecutorDeps,
  type DriverVerificationTestFixtures,
  type VerificationRunExecutionResult,
  type VerificationRunInput,
  type VerificationWorkerController,
} from './verificationExecutor.js'
export {
  type CutoverJobRecord,
  type RemoteDriverV4CommissioningServiceDeps,
  RemoteDriverV4CommissioningService,
} from './commissioningService.js'
export {
  isAntigravitySyntheticFallbackSnapshot,
  startRemoteDriverDriftScheduler,
  type RemoteDriverBundleSyncer,
  type RemoteDriverDriftSchedulerDeps,
  type RemoteDriverDriftSchedulerHandle,
} from './driftScheduler.js'
export {
  type NodeTransportRttMeasurement,
  type MeasureNodeTransportRttInput,
  type NodeRttProbeFn,
  computePercentileMs,
  measureTcpHandshakeOnce,
  measureNodeTransportRtt,
  type NodeRttQueryable,
  recordNodeTransportRtt,
  type ReconciledProfileSlots,
  reconcileRemoteProfileSlotCounts,
} from './nodeRttProbe.js'
export {
  PRE_DISPATCH_RETRYABLE_ERROR_CODES,
  UnifiedPlacementRouter,
  poolCandidateKey,
} from './unifiedPlacementRouter.js'
export type {
  PoolCandidateDescriptor,
  RetryAfterFailureDecision,
  RouteTurnInput,
  RouteTurnResult,
  UnifiedPlacementRouterOptions,
} from './unifiedPlacementRouter.js'
export { MigrationCoordinator } from './migrationCoordinator.js'
export type {
  MigrationAuthorityStorePort,
  MigrationCapsulePort,
  MigrationCoordinatorDeps,
  MigrationCredentialLeasePort,
  MigrationDriverPort,
  MigrationExecEnvPort,
  MigrationHandoffInput,
  MigrationHandoffResult,
} from './migrationCoordinator.js'
export {
  LEGACY_BILLING_RECOVERY_VERSIONS,
  LEGACY_REMOTE_BACKEND_KINDS,
  createLegacyBillingReadOnlyShell,
  evaluateLegacyRetirementReadiness,
} from './legacyRetirement.js'
export type {
  LegacyBillingReadOnlyShell,
  LegacyHistoricalTurnRecord,
  LegacyRetirementReadiness,
} from './legacyRetirement.js'
export {
  LEGACY_REMOTE_TRACK_RETIRED,
  LEGACY_RETIREMENT_ADVISORY_LOCK_KEY,
  LEGACY_RETIREMENT_BLOCKED,
  LEGACY_RETIREMENT_SETTING_KEY,
  LegacyRetirementBlockedError,
  LegacyTrackRetirementGate,
  assertLegacyBillingGateAllowed,
  assertLegacyTrackNotRetiredTx,
  bootstrapLegacyRetirementGate,
  bootstrapLegacyRetirementGateAsync,
  parseLegacyRetirementMode,
  parsePersistedLegacyRetirementState,
  readPersistedLegacyRetirementState,
} from './legacyRetirementRuntime.js'
export type {
  LegacyBillingGatePort,
  LegacyRetirementGateLogger,
  LegacyRetirementGateStatus,
  LegacyRetirementMode,
  LegacyRetirementPoolClient,
  LegacyRetirementPoolLike,
  LegacyTrackRetirementGateOptions,
  PersistedLegacyRetirementState,
} from './legacyRetirementRuntime.js'
export {
  EXTENDED_RED_CONTROL_IDS,
  FULL_RED_CONTROL_IDS,
  buildExtendedRedProofArtifact,
  computeExtendedRedProofSha256,
  verifyExtendedRedProof,
  verifyFullR1ToR11Matrix,
} from './extendedRedProof.js'
export type {
  BuildExtendedRedProofInput,
  ExtendedRedControlEntry,
  ExtendedRedControlId,
  ExtendedRedProofArtifact,
  FullRedControlId,
  VerifyExtendedRedProofExpectedBase,
  VerifiedExtendedRedProof,
  VerifiedFullR1ToR11Matrix,
} from './extendedRedProof.js'
export {
  PRE_DISPATCH_REMOTE_FALLBACK_ERROR_CODES,
  createSelfhostCrossPoolFallbackSelector,
  createSelfhostForcedLocalMigrationResolver,
  createSelfhostReturnToRemoteGrantResolver,
  isPreDispatchRemotePoolFailure,
} from './selfhostCrossPoolSelector.js'
export type {
  ContinuityAppliedVerifier,
  ContinuityVerificationInput,
  ContinuityVerificationResult,
  CrossPoolFallbackMigrationGrant,
  SelfhostCrossPoolFallbackInput,
  SelfhostCrossPoolFallbackResult,
  SelfhostCrossPoolSelectorDeps,
  SelfhostForcedLocalMigrationInput,
  SelfhostReturnToRemoteInput,
} from './selfhostCrossPoolSelector.js'
export {
  CROSS_POOL_CHECKPOINT_MAX_CHARS,
  buildCrossPoolAnchoredSummary,
  ensureCrossPoolRollingCheckpoint,
} from './crossPoolContinuity.js'
export type {
  BuildCrossPoolAnchoredSummaryOptions,
  CrossPoolAnchoredSummary,
  EnsureCrossPoolRollingCheckpointInput,
} from './crossPoolContinuity.js'
export {
  DEFAULT_LOCAL_POOL_PRIORITY,
  DEFAULT_REMOTE_POOL_PRIORITY,
  ENGINE_FAMILY_BY_AUTHORITY,
  attachCatalogRebuildBindingsSync,
  deriveLogicalModelBindingsFromCatalog,
  deriveLogicalModelCapabilityFromCatalogEntry,
  loadCatalogBindingSourceEntriesFromDb,
  resolveBindingDriverIdForEngine,
  resolveSelfhostLogicalModelPoolTarget,
  selectPeekBindingCandidate,
  syncLogicalModelPoolBindingsFromCatalog,
  syncPoolBindingEnabledForCanonicalModel,
  validateExecutableBindingTuple,
} from './logicalModelBindingsSync.js'
export type {
  BindingTupleValidationFailureCode,
  CatalogBindingSourceEntry,
  CatalogBindingSourceInput,
  CatalogRebuildBindingsSyncHandle,
  DeriveLogicalModelBindingsOptions,
  ExecutableInferencePoolKind,
  PoolTransitionRequirement,
  ResolveSelfhostLogicalModelPoolTargetInput,
  ResolveSelfhostLogicalModelPoolTargetResult,
  SelectPeekBindingCandidateInput,
  SelfhostLogicalModelResolutionFailureCode,
  SyncLogicalModelBindingsOptions,
  SyncLogicalModelBindingsResult,
  ValidateExecutableBindingTupleInput,
  ValidateExecutableBindingTupleResult,
} from './logicalModelBindingsSync.js'
export { selectSelfhostRemoteDriverViaUnifiedRouter } from './remoteDriverRouterSelection.js'
export type {
  SelectSelfhostRemoteDriverInput,
  SelectSelfhostRemoteDriverOptions,
  SelfhostRemoteDriverSelectionResult,
} from './remoteDriverRouterSelection.js'
export {
  evaluateProfileDualPoolParityStatus,
  verifyDualPoolParityConformance,
} from './dualPoolParityGate.js'
export type {
  DualPoolParityGateCheck,
  DualPoolParityGateInput,
  DualPoolParityGateResult,
  ProfileDualPoolParitySummary,
} from './dualPoolParityGate.js'

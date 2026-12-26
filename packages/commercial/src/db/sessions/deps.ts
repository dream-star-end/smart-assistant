import type { Pool } from "pg";
import type {
  scanUploadReferenceRows,
  hydrateUploadReferenceMessages,
  UPLOAD_REFERENCE_MAX_BYTES,
  UPLOAD_REFERENCE_MAX_MS,
  UPLOAD_REFERENCE_MAX_ROWS,
  ClientTimelineCursorStaleError,
  CHAT_PROJECT_COLOR_MAX,
  CHAT_PROJECT_INSTRUCTIONS_MAX,
  CHAT_PROJECT_PER_USER_LIMIT,
  PROJECT_ASSET_LIST_LIMIT_DEFAULT,
  PROJECT_ASSET_LIST_LIMIT_MAX,
  PROJECT_ASSET_SEARCH_LIMIT_DEFAULT,
  PROJECT_ASSET_SEARCH_LIMIT_MAX,
  PROJECT_ASSET_SEARCH_QUERY_MAX,
  PROJECT_ASSET_PER_PROJECT_LIMIT,
  PROJECT_ASSET_PINNED_INJECT_MAX,
  PROJECT_ASSET_VERSION_GROUP_SQL,
  compareMessagesByOrder,
  deriveArchivedOrderSeqsForRead,
  deriveOrderSeqsForRead,
  MAX_SESSION_BYTES,
  hasInvisibleHistoryMutation,
  hasInvisibleMessageRemoval,
  mapClientSessionLastOutcome,
  mergePreservingServerAuthored,
  normalizeAndAssignOrderSeqs,
  normalizeAndAssignSeqs,
  _warnSeqAnomaly,
  buildSearchSnippet,
  escapeLikePattern,
  normalizeChatProjectAssetSearch,
  parseBoardProjectId,
  assetsRevision,
  parseChatProjectName,
  parseChatProjectOptionalText,
  parseChatProjectSortOrder,
  parseChatProjectTemplate,
  parseDeletedManifest,
  CHAT_PROJECT_RESTORE_WINDOW_MS,
  parseProjectAssetCreateInput,
  parseProjectAssetName,
  parseProjectAssetProjectId,
  withVersionCount,
  parseSessionBatchInput,
  rankSessionSearchHits,
  sanitizeProjectInstructions,
  LAST_MESSAGE_PREVIEW_TAIL_MAX,
  CLIENT_SESSION_UNREAD_OUTCOMES,
  lastReadAtWatermarkMsSql,
  SESSION_BATCH_IDS_MAX,
  SESSION_LIST_LIMIT_MAX,
  SESSION_SEARCH_JSON_CANDIDATE_MAX,
  SESSION_SEARCH_JSON_EXPAND_MAX_BYTES,
  SESSION_SEARCH_LIMIT_DEFAULT,
  SESSION_SEARCH_LIMIT_MAX,
  toLastMessagePreview,
  planAppendServerAuthored,
  planAppendServerAuthoredBatch,
  planReplaceServerAuthoredKeepingOrderSlots,
  planCostPatch,
  planDelegateCostMerge,
  planSpillOverflow,
  selectEngineContextSuffix,
  _stripClientPutMessages,
  WechatAccountAlreadyBoundError,
} from "@openclaude/storage";
import type {
  canonicalPublishedAgentGroupRecordFingerprint,
  computeGoalTokensUsed,
  isLosslessRuntimeBatchingEnabled,
  materializeLosslessTurn,
  materializeRootDomainAgentGroupRecord,
  parseLosslessTurnPayload,
} from "./losslessTurnTapeCore.js";
import type { bumpGoalUsageSnapshotForTape } from "../../goal/goalStateService.js";
import type { ensurePendingTurnWaiverInTransaction } from "../../billing/refund.js";
import type {
  lockTurnBillingKeys,
  lockTurnPersistenceKeys,
  numericCommercialUserId,
} from "../../billing/turnLock.js";
import type {
  ReconcileAdmissionRestartsFn,
  RecoverAdmissionAfterRestartFn,
} from "../../dispatch/admissionRestartRecoveryTypes.js";
import type {
  admitDispatch,
  casToManualReconcile,
  casToTerminal,
  getDispatch,
} from "../../dispatch/turnDispatchStore.js";
import type {
  bindRecoveryJobDispatch,
  enqueueAutomaticRecoveryJob,
  fenceCrashedDockerContainerForTurn,
  lockRecoveryRoot,
  pauseSilentRecoveryLineage,
  settleRecoveryJobForTape,
} from "../../dispatch/turnRecoveryStore.js";
import type {
  cancelPendingPermissionPromptsForTurn,
  readPermissionPromptSnapshot,
  readPermissionPromptsByRequestIds,
  serializePermissionPromptEntry,
  settleStopControlsForTurn,
} from "../../dispatch/turnControlStore.js";
import type {
  LosslessTurnTapeFinalizeResult,
  PgSessionsBackendOptions,
} from "./types.js";

/**
 * Injected runtime dependencies owned by the top-level `pgSessionsBackend.ts`
 * facade. Keeping value imports of `@openclaude/storage`, `billing/*`,
 * `dispatch/*`, `goal/*`, and `http/losslessTurnTape` in the facade preserves
 * the L2 architecture boundary with zero cross-layer violations in
 * `db/sessions/*.ts`.
 */
export interface PgSessionsDeps {
  storage: {
    scanUploadReferenceRows: typeof scanUploadReferenceRows;
    hydrateUploadReferenceMessages: typeof hydrateUploadReferenceMessages;
    UPLOAD_REFERENCE_MAX_BYTES: typeof UPLOAD_REFERENCE_MAX_BYTES;
    UPLOAD_REFERENCE_MAX_MS: typeof UPLOAD_REFERENCE_MAX_MS;
    UPLOAD_REFERENCE_MAX_ROWS: typeof UPLOAD_REFERENCE_MAX_ROWS;
    ClientTimelineCursorStaleError: typeof ClientTimelineCursorStaleError;
    CHAT_PROJECT_COLOR_MAX: typeof CHAT_PROJECT_COLOR_MAX;
    CHAT_PROJECT_INSTRUCTIONS_MAX: typeof CHAT_PROJECT_INSTRUCTIONS_MAX;
    CHAT_PROJECT_PER_USER_LIMIT: typeof CHAT_PROJECT_PER_USER_LIMIT;
    PROJECT_ASSET_LIST_LIMIT_DEFAULT: typeof PROJECT_ASSET_LIST_LIMIT_DEFAULT;
    PROJECT_ASSET_LIST_LIMIT_MAX: typeof PROJECT_ASSET_LIST_LIMIT_MAX;
    PROJECT_ASSET_SEARCH_LIMIT_DEFAULT: typeof PROJECT_ASSET_SEARCH_LIMIT_DEFAULT;
    PROJECT_ASSET_SEARCH_LIMIT_MAX: typeof PROJECT_ASSET_SEARCH_LIMIT_MAX;
    PROJECT_ASSET_SEARCH_QUERY_MAX: typeof PROJECT_ASSET_SEARCH_QUERY_MAX;
    PROJECT_ASSET_PER_PROJECT_LIMIT: typeof PROJECT_ASSET_PER_PROJECT_LIMIT;
    PROJECT_ASSET_PINNED_INJECT_MAX: typeof PROJECT_ASSET_PINNED_INJECT_MAX;
    PROJECT_ASSET_VERSION_GROUP_SQL: typeof PROJECT_ASSET_VERSION_GROUP_SQL;
    compareMessagesByOrder: typeof compareMessagesByOrder;
    deriveArchivedOrderSeqsForRead: typeof deriveArchivedOrderSeqsForRead;
    deriveOrderSeqsForRead: typeof deriveOrderSeqsForRead;
    MAX_SESSION_BYTES: typeof MAX_SESSION_BYTES;
    hasInvisibleHistoryMutation: typeof hasInvisibleHistoryMutation;
    hasInvisibleMessageRemoval: typeof hasInvisibleMessageRemoval;
    mapClientSessionLastOutcome: typeof mapClientSessionLastOutcome;
    mergePreservingServerAuthored: typeof mergePreservingServerAuthored;
    normalizeAndAssignOrderSeqs: typeof normalizeAndAssignOrderSeqs;
    normalizeAndAssignSeqs: typeof normalizeAndAssignSeqs;
    _warnSeqAnomaly: typeof _warnSeqAnomaly;
    buildSearchSnippet: typeof buildSearchSnippet;
    escapeLikePattern: typeof escapeLikePattern;
    normalizeChatProjectAssetSearch: typeof normalizeChatProjectAssetSearch;
    parseBoardProjectId: typeof parseBoardProjectId;
    assetsRevision: typeof assetsRevision;
    parseChatProjectName: typeof parseChatProjectName;
    parseChatProjectOptionalText: typeof parseChatProjectOptionalText;
    parseChatProjectSortOrder: typeof parseChatProjectSortOrder;
    parseChatProjectTemplate: typeof parseChatProjectTemplate;
    parseDeletedManifest: typeof parseDeletedManifest;
    CHAT_PROJECT_RESTORE_WINDOW_MS: typeof CHAT_PROJECT_RESTORE_WINDOW_MS;
    parseProjectAssetCreateInput: typeof parseProjectAssetCreateInput;
    parseProjectAssetName: typeof parseProjectAssetName;
    parseProjectAssetProjectId: typeof parseProjectAssetProjectId;
    withVersionCount: typeof withVersionCount;
    parseSessionBatchInput: typeof parseSessionBatchInput;
    rankSessionSearchHits: typeof rankSessionSearchHits;
    sanitizeProjectInstructions: typeof sanitizeProjectInstructions;
    LAST_MESSAGE_PREVIEW_TAIL_MAX: typeof LAST_MESSAGE_PREVIEW_TAIL_MAX;
    CLIENT_SESSION_UNREAD_OUTCOMES: typeof CLIENT_SESSION_UNREAD_OUTCOMES;
    lastReadAtWatermarkMsSql: typeof lastReadAtWatermarkMsSql;
    SESSION_BATCH_IDS_MAX: typeof SESSION_BATCH_IDS_MAX;
    SESSION_LIST_LIMIT_MAX: typeof SESSION_LIST_LIMIT_MAX;
    SESSION_SEARCH_JSON_CANDIDATE_MAX: typeof SESSION_SEARCH_JSON_CANDIDATE_MAX;
    SESSION_SEARCH_JSON_EXPAND_MAX_BYTES: typeof SESSION_SEARCH_JSON_EXPAND_MAX_BYTES;
    SESSION_SEARCH_LIMIT_DEFAULT: typeof SESSION_SEARCH_LIMIT_DEFAULT;
    SESSION_SEARCH_LIMIT_MAX: typeof SESSION_SEARCH_LIMIT_MAX;
    toLastMessagePreview: typeof toLastMessagePreview;
    planAppendServerAuthored: typeof planAppendServerAuthored;
    planAppendServerAuthoredBatch: typeof planAppendServerAuthoredBatch;
    planReplaceServerAuthoredKeepingOrderSlots: typeof planReplaceServerAuthoredKeepingOrderSlots;
    planCostPatch: typeof planCostPatch;
    planDelegateCostMerge: typeof planDelegateCostMerge;
    planSpillOverflow: typeof planSpillOverflow;
    selectEngineContextSuffix: typeof selectEngineContextSuffix;
    _stripClientPutMessages: typeof _stripClientPutMessages;
    WechatAccountAlreadyBoundError: typeof WechatAccountAlreadyBoundError;
  };
  lossless: {
    canonicalPublishedAgentGroupRecordFingerprint: typeof canonicalPublishedAgentGroupRecordFingerprint;
    computeGoalTokensUsed: typeof computeGoalTokensUsed;
    isLosslessRuntimeBatchingEnabled: typeof isLosslessRuntimeBatchingEnabled;
    materializeLosslessTurn: typeof materializeLosslessTurn;
    materializeRootDomainAgentGroupRecord: typeof materializeRootDomainAgentGroupRecord;
    parseLosslessTurnPayload: typeof parseLosslessTurnPayload;
  };
  goal: {
    bumpGoalUsageSnapshotForTape: typeof bumpGoalUsageSnapshotForTape;
  };
  billing: {
    ensurePendingTurnWaiverInTransaction: typeof ensurePendingTurnWaiverInTransaction;
    lockTurnBillingKeys: typeof lockTurnBillingKeys;
    lockTurnPersistenceKeys: typeof lockTurnPersistenceKeys;
    numericCommercialUserId: typeof numericCommercialUserId;
  };
  dispatch: {
    recoverAdmissionAfterRestart: RecoverAdmissionAfterRestartFn;
    reconcileAdmissionRestarts: ReconcileAdmissionRestartsFn;
    admitDispatch: typeof admitDispatch;
    casToManualReconcile: typeof casToManualReconcile;
    casToTerminal: typeof casToTerminal;
    getDispatch: typeof getDispatch;
    bindRecoveryJobDispatch: typeof bindRecoveryJobDispatch;
    enqueueAutomaticRecoveryJob: typeof enqueueAutomaticRecoveryJob;
    fenceCrashedDockerContainerForTurn: typeof fenceCrashedDockerContainerForTurn;
    lockRecoveryRoot: typeof lockRecoveryRoot;
    pauseSilentRecoveryLineage: typeof pauseSilentRecoveryLineage;
    settleRecoveryJobForTape: typeof settleRecoveryJobForTape;
    cancelPendingPermissionPromptsForTurn: typeof cancelPendingPermissionPromptsForTurn;
    readPermissionPromptSnapshot: typeof readPermissionPromptSnapshot;
    readPermissionPromptsByRequestIds: typeof readPermissionPromptsByRequestIds;
    serializePermissionPromptEntry: typeof serializePermissionPromptEntry;
    settleStopControlsForTurn: typeof settleStopControlsForTurn;
  };
  usesNativeFiniteContextEngine: (engine: string | undefined) => boolean;
  continuationOwnerSqlCol: string;
  headerContinuationExtras: (
    header: { continuationOfTurnKey: string | null },
  ) => { continuationOfTurnKey: string | null };
}

export type PgSessionsGoalDeps = PgSessionsDeps["goal"];
export type PgSessionsBillingDeps = PgSessionsDeps["billing"];
export type PgSessionsDispatchDeps = PgSessionsDeps["dispatch"];

export interface PgSessionsRuntimeDeps {
  goal: PgSessionsGoalDeps;
  billing: PgSessionsBillingDeps;
  dispatch: PgSessionsDispatchDeps;
}

const runtimeRegistry: {
  goal: Partial<PgSessionsGoalDeps>;
  billing: Partial<PgSessionsBillingDeps>;
  dispatch: Partial<PgSessionsDispatchDeps>;
} = {
  goal: {},
  billing: {},
  dispatch: {},
};

/**
 * Registers L3 runtime dependencies (`goal`, `billing`, `dispatch`) injected by L6
 * `bootstrap/modules/storageAndBillingModule.ts` (or test setup) so L2 `db/pgSessionsBackend.ts`
 * has zero upward value imports (OCV5-1152).
 */
export function configurePgSessionsRuntimeDeps(deps: {
  goal?: Partial<PgSessionsGoalDeps>;
  billing?: Partial<PgSessionsBillingDeps>;
  dispatch?: Partial<PgSessionsDispatchDeps>;
}): void {
  if (deps.goal) Object.assign(runtimeRegistry.goal, deps.goal);
  if (deps.billing) Object.assign(runtimeRegistry.billing, deps.billing);
  if (deps.dispatch) Object.assign(runtimeRegistry.dispatch, deps.dispatch);
}

export function resetPgSessionsRuntimeDepsForTest(): void {
  runtimeRegistry.goal = {};
  runtimeRegistry.billing = {};
  runtimeRegistry.dispatch = {};
}

function requireDep<T extends (...args: never[]) => unknown>(
  domain: "goal" | "billing" | "dispatch",
  name: string,
  fn: T | undefined,
): T {
  if (!fn) {
    throw new Error(
      `[pgSessionsBackend] ${domain}.${name} is not configured; call installPgSessionsRuntimeDeps() / configurePgSessionsRuntimeDeps() during bootstrap or test setup`,
    );
  }
  return fn;
}

export function createRuntimePgSessionsGoalDeps(): PgSessionsGoalDeps {
  return {
    bumpGoalUsageSnapshotForTape: (...args) =>
      requireDep("goal", "bumpGoalUsageSnapshotForTape", runtimeRegistry.goal.bumpGoalUsageSnapshotForTape)(...args),
  };
}

export function createRuntimePgSessionsBillingDeps(): PgSessionsBillingDeps {
  return {
    ensurePendingTurnWaiverInTransaction: (...args) =>
      requireDep("billing", "ensurePendingTurnWaiverInTransaction", runtimeRegistry.billing.ensurePendingTurnWaiverInTransaction)(...args),
    lockTurnBillingKeys: (...args) =>
      requireDep("billing", "lockTurnBillingKeys", runtimeRegistry.billing.lockTurnBillingKeys)(...args),
    lockTurnPersistenceKeys: (...args) =>
      requireDep("billing", "lockTurnPersistenceKeys", runtimeRegistry.billing.lockTurnPersistenceKeys)(...args),
    numericCommercialUserId: (...args) =>
      requireDep("billing", "numericCommercialUserId", runtimeRegistry.billing.numericCommercialUserId)(...args),
  };
}

export function createRuntimePgSessionsDispatchDeps(): PgSessionsDispatchDeps {
  return {
    recoverAdmissionAfterRestart: (...args) =>
      requireDep("dispatch", "recoverAdmissionAfterRestart", runtimeRegistry.dispatch.recoverAdmissionAfterRestart)(...args),
    reconcileAdmissionRestarts: (...args) =>
      requireDep("dispatch", "reconcileAdmissionRestarts", runtimeRegistry.dispatch.reconcileAdmissionRestarts)(...args),
    admitDispatch: (...args) =>
      requireDep("dispatch", "admitDispatch", runtimeRegistry.dispatch.admitDispatch)(...args),
    casToManualReconcile: (...args) =>
      requireDep("dispatch", "casToManualReconcile", runtimeRegistry.dispatch.casToManualReconcile)(...args),
    casToTerminal: (...args) =>
      requireDep("dispatch", "casToTerminal", runtimeRegistry.dispatch.casToTerminal)(...args),
    getDispatch: (...args) =>
      requireDep("dispatch", "getDispatch", runtimeRegistry.dispatch.getDispatch)(...args),
    bindRecoveryJobDispatch: (...args) =>
      requireDep("dispatch", "bindRecoveryJobDispatch", runtimeRegistry.dispatch.bindRecoveryJobDispatch)(...args),
    enqueueAutomaticRecoveryJob: (...args) =>
      requireDep("dispatch", "enqueueAutomaticRecoveryJob", runtimeRegistry.dispatch.enqueueAutomaticRecoveryJob)(...args),
    fenceCrashedDockerContainerForTurn: (...args) =>
      requireDep("dispatch", "fenceCrashedDockerContainerForTurn", runtimeRegistry.dispatch.fenceCrashedDockerContainerForTurn)(...args),
    lockRecoveryRoot: (...args) =>
      requireDep("dispatch", "lockRecoveryRoot", runtimeRegistry.dispatch.lockRecoveryRoot)(...args),
    pauseSilentRecoveryLineage: (...args) =>
      requireDep("dispatch", "pauseSilentRecoveryLineage", runtimeRegistry.dispatch.pauseSilentRecoveryLineage)(...args),
    settleRecoveryJobForTape: (...args) =>
      requireDep("dispatch", "settleRecoveryJobForTape", runtimeRegistry.dispatch.settleRecoveryJobForTape)(...args),
    cancelPendingPermissionPromptsForTurn: (...args) =>
      requireDep("dispatch", "cancelPendingPermissionPromptsForTurn", runtimeRegistry.dispatch.cancelPendingPermissionPromptsForTurn)(...args),
    readPermissionPromptSnapshot: (...args) =>
      requireDep("dispatch", "readPermissionPromptSnapshot", runtimeRegistry.dispatch.readPermissionPromptSnapshot)(...args),
    readPermissionPromptsByRequestIds: (...args) =>
      requireDep("dispatch", "readPermissionPromptsByRequestIds", runtimeRegistry.dispatch.readPermissionPromptsByRequestIds)(...args),
    serializePermissionPromptEntry: (...args) =>
      requireDep("dispatch", "serializePermissionPromptEntry", runtimeRegistry.dispatch.serializePermissionPromptEntry)(...args),
    settleStopControlsForTurn: (...args) =>
      requireDep("dispatch", "settleStopControlsForTurn", runtimeRegistry.dispatch.settleStopControlsForTurn)(...args),
  };
}

export interface PgSessionsCtx {
  pool: Pool;
  options: PgSessionsBackendOptions;
  expectedGeneration: number;
  finalizeSingleflight: (
    key: string,
    run: () => Promise<LosslessTurnTapeFinalizeResult>,
  ) => { promise: Promise<LosslessTurnTapeFinalizeResult>; shared: boolean };
  deps: PgSessionsDeps;
}

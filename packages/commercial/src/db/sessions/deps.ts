import type { Pool } from "pg";
import type { sessionPlans } from "@openclaude/storage/session-plans";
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

// Session algorithms have no database or process dependencies. The master
// installs the remaining service capabilities through the runtime ports below.
export interface PgSessionsDeps {
  storage: typeof sessionPlans;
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

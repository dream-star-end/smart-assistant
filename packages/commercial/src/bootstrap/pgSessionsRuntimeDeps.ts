/**
 * L6 `commercial-bootstrap` wiring for `PgSessionsDeps` (`goal`, `billing`, `dispatch`).
 *
 * Keeps L2 `db/pgSessionsBackend.ts` free of upward value imports into L3 domain modules
 * (`R2-upward` = 0) while preserving a single reusable installer for both production bootstrap
 * (`storageAndBillingModule.ts`) and integration tests (OCV5-1152).
 */

import { installDispatchJournal } from "../billing/finalizeJournalReconciler.js";
import { ensurePendingTurnWaiverInTransaction } from "../billing/refund.js";
import {
  lockTurnBillingKeys,
  lockTurnPersistenceKeys,
  numericCommercialUserId,
} from "../billing/turnLock.js";
import { configurePgSessionsRuntimeDeps } from "../db/sessions/deps.js";
import {
  reconcileAdmissionRestarts,
  recoverAdmissionAfterRestart,
} from "../dispatch/admissionRestartRecovery.js";
import {
  cancelPendingPermissionPromptsForTurn,
  readPermissionPromptSnapshot,
  readPermissionPromptsByRequestIds,
  serializePermissionPromptEntry,
  settleStopControlsForTurn,
} from "../dispatch/turnControlStore.js";
import {
  admitDispatch,
  casToManualReconcile,
  casToTerminal,
  getDispatch,
} from "../dispatch/turnDispatchStore.js";
import {
  bindRecoveryJobDispatch,
  enqueueAutomaticRecoveryJob,
  fenceCrashedDockerContainerForTurn,
  lockRecoveryRoot,
  pauseSilentRecoveryLineage,
  settleRecoveryJobForTape,
} from "../dispatch/turnRecoveryStore.js";
import { bumpGoalUsageSnapshotForTape } from "../goal/goalStateService.js";

export function installPgSessionsRuntimeDeps(): void {
  installDispatchJournal();
  configurePgSessionsRuntimeDeps({
    goal: {
      bumpGoalUsageSnapshotForTape,
    },
    billing: {
      ensurePendingTurnWaiverInTransaction,
      lockTurnBillingKeys,
      lockTurnPersistenceKeys,
      numericCommercialUserId,
    },
    dispatch: {
      recoverAdmissionAfterRestart,
      reconcileAdmissionRestarts,
      admitDispatch,
      casToManualReconcile,
      casToTerminal,
      getDispatch,
      bindRecoveryJobDispatch,
      enqueueAutomaticRecoveryJob,
      fenceCrashedDockerContainerForTurn,
      lockRecoveryRoot,
      pauseSilentRecoveryLineage,
      settleRecoveryJobForTape,
      cancelPendingPermissionPromptsForTurn,
      readPermissionPromptSnapshot,
      readPermissionPromptsByRequestIds,
      serializePermissionPromptEntry,
      settleStopControlsForTurn,
    },
  });
}

installPgSessionsRuntimeDeps();

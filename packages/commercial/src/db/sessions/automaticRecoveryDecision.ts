/** Deterministic recovery plan over an already captured evidence snapshot.
 * Never call storage, dispatch, or tools from this module. */
import {
  AUTOMATIC_TURN_RETRY_LIMIT,
  SETTLED_TOOLS_CHECKPOINT_RETRY_MAX,
  allowUnsafeAutomaticCheckpoint,
  unsafeRemoteLeaseCheckpoint,
  emptyRecoveryRepeatsModelPlaneFailure,
  hasMeaningfulAutomaticRecoveryProgress,
  isClientMessageId,
  maxAutomaticTurnRetryAttempt,
  modelPlaneFailureAfterSettledTools,
  normalizeTurnErrorCode,
  shouldDeclineLiveServiceRestartRecovery,
  shouldReplayOriginalAfterEmptyExecution,
  type assessTurnRecoveryTape,
} from "@openclaude/protocol";
import type { MessageLike } from "@openclaude/storage";
import type { AutomaticRecoveryDecision } from "./types.js";

const PRE_EXECUTION_RECOVERY_CODES = new Set([
  "model_authority_unavailable",
  "model_catalog_unavailable",
  "codex_pool_busy",
  "codex_route_unavailable",
  "codex_container_recycled",
  "admission_restart_unexecuted",
]);

export function recoveryWithoutCheckpointIsProven(code: string): boolean {
  return PRE_EXECUTION_RECOVERY_CODES.has(normalizeTurnErrorCode(code));
}

export type DeclineReason = Extract<AutomaticRecoveryDecision, { scheduled: false }>["reason"];

export type RecoveryEligibility = {
  mode: "checkpoint" | "replay";
  assessment: ReturnType<typeof assessTurnRecoveryTape> & { leftoverBacked: boolean };
  recoveryRecords: MessageLike[];
  combinedRecords: unknown[];
};

export type RecoveryAssessmentResult =
  | { ok: true; eligibility: RecoveryEligibility }
  | { ok: false; reason: DeclineReason };

export function resolveConfirmedRebuildRecoveryMode(params: {
  assessmentMode: "checkpoint" | "replay";
  hasSuccessfulUpstreamUsage: boolean;
  combinedRecords: readonly unknown[];
}): "checkpoint" | "replay" {
  return params.assessmentMode === "checkpoint" ||
    params.hasSuccessfulUpstreamUsage ||
    hasMeaningfulAutomaticRecoveryProgress(params.combinedRecords)
    ? "checkpoint"
    : "replay";
}

type RecoveryModeFacts = {
  status: string;
  errorCode: string;
  recoveryRecords: readonly unknown[];
  leftoverRecords: readonly unknown[];
  assessment: RecoveryEligibility["assessment"];
  sourceIsAutomaticRecovery: boolean;
  hasSuccessfulUpstreamUsage: boolean;
  confirmedContainerRebuildServiceRestart: boolean;
  leftoverTruncated: boolean;
};

type ModeDecision =
  | { ok: true; mode: RecoveryEligibility["mode"]; combinedRecords: unknown[] }
  | { ok: false; reason: "checkpoint_unsafe" | "completed_without_checkpoint" | "replay_not_proven" };
type RequestedMode = { automatic: boolean; mode: RecoveryEligibility["mode"] };
type AdmissionModeDecision = ModeDecision | { ok: false; reason: "recovery_mode_mismatch" };

/** OCV5-1624: use the same mode and safety rules on two independently read snapshots.
 * Scheduling chooses a mode. Admission checks the queued mode without rewriting
 * the original prompt, and must keep explicit manual continuation distinct. */
export function decideFinalizedRecoveryMode(facts: RecoveryModeFacts): ModeDecision;
export function decideFinalizedRecoveryMode(
  facts: RecoveryModeFacts,
  requested: RequestedMode,
): AdmissionModeDecision;
export function decideFinalizedRecoveryMode(
  facts: RecoveryModeFacts,
  requested?: RequestedMode,
): AdmissionModeDecision {
  const {
    status, errorCode, recoveryRecords, leftoverRecords, assessment, sourceIsAutomaticRecovery,
    hasSuccessfulUpstreamUsage, leftoverTruncated,
  } = facts;
  const automatic = requested === undefined || requested.automatic;
  const rebuild = automatic && facts.confirmedContainerRebuildServiceRestart;
  const combinedRecords = [...recoveryRecords, ...leftoverRecords];
  if (automatic && unsafeRemoteLeaseCheckpoint(errorCode, combinedRecords)) {
    return { ok: false, reason: "checkpoint_unsafe" };
  }
  if (status === "completed" && assessment.mode !== "checkpoint") {
    return { ok: false, reason: "completed_without_checkpoint" };
  }
  // A synthetic checkpoint may allow an automatic replay. This exception
  // must not make an unsafe *checkpoint request* eligible for admission.
  const emptyOriginalReplay =
    automatic &&
    (!requested || requested.mode === "replay") &&
    shouldReplayOriginalAfterEmptyExecution({
      errorCode,
      records: combinedRecords,
      sourceIsAutomaticRecovery,
      hasSuccessfulUpstreamUsage,
    });
  const replayOverSyntheticCheckpoint = emptyOriginalReplay && assessment.mode === "checkpoint";
  const mode = rebuild
    ? resolveConfirmedRebuildRecoveryMode({
        assessmentMode: assessment.mode,
        hasSuccessfulUpstreamUsage,
        combinedRecords,
      })
    : replayOverSyntheticCheckpoint
      ? "replay"
      : assessment.mode;
  if (requested && requested.mode !== mode) {
    return { ok: false, reason: "recovery_mode_mismatch" };
  }

  if (
    automatic &&
    !rebuild &&
    shouldDeclineLiveServiceRestartRecovery({
      errorCode,
      records: recoveryRecords,
      leftoverRecords,
      hasSuccessfulUpstreamUsage,
    })
  ) {
    return { ok: false, reason: "checkpoint_unsafe" };
  }
  const checkpointUnsafe =
    automatic &&
    !rebuild &&
    assessment.mode === "checkpoint" &&
    !assessment.checkpointSafe &&
    !replayOverSyntheticCheckpoint &&
    (leftoverTruncated ||
      !allowUnsafeAutomaticCheckpoint({
        status,
        errorCode,
        leftoverBacked: assessment.leftoverBacked,
        records: combinedRecords,
      }));
  if (checkpointUnsafe) return { ok: false, reason: "checkpoint_unsafe" };

  // Manual replay still needs proof; manual continuation is not a replay.
  const replayUnproven =
    !rebuild &&
    assessment.mode === "replay" &&
    !emptyOriginalReplay &&
    (!assessment.checkpointSafe || !recoveryWithoutCheckpointIsProven(errorCode));
  if (replayUnproven) return { ok: false, reason: "replay_not_proven" };
  return { ok: true, mode, combinedRecords };
}

export function decideRecoveryEligibility(facts: RecoveryModeFacts & {
  status: "completed" | "crashed" | "interrupted";
  recoveryRecords: MessageLike[];
}): RecoveryAssessmentResult {
  const decision = decideFinalizedRecoveryMode(facts);
  if (!decision.ok) return decision;
  return {
    ok: true,
    eligibility: {
      mode: decision.mode,
      assessment: facts.assessment,
      recoveryRecords: facts.recoveryRecords,
      combinedRecords: decision.combinedRecords,
    },
  };
}

export function resolveLineageAndBudget(
  source: MessageLike,
  clientMessageId: string,
  errorCode: string,
  eligibility: RecoveryEligibility,
): { rootClientMessageId: string; currentAttempt: number; retryLimit: number } {
  const rootClientMessageId = isClientMessageId(source._automaticRecoveryRootClientMessageId)
    ? source._automaticRecoveryRootClientMessageId
    : source._automaticRecovery === true && isClientMessageId(source._recoveryOfClientMessageId)
      ? source._recoveryOfClientMessageId
      : clientMessageId;
  const sourceAttempt =
    typeof source._automaticRecoveryAttempt === "number" &&
    Number.isSafeInteger(source._automaticRecoveryAttempt) &&
    source._automaticRecoveryAttempt >= 1
      ? source._automaticRecoveryAttempt
      : source._automaticRecovery === true
        ? 1
        : 0;
  const currentAttempt = Math.max(
    sourceAttempt,
    maxAutomaticTurnRetryAttempt(eligibility.recoveryRecords, rootClientMessageId),
  );
  const shortBudget =
    (eligibility.assessment.mode === "checkpoint" &&
      !eligibility.assessment.checkpointSafe &&
      modelPlaneFailureAfterSettledTools(errorCode, eligibility.combinedRecords)) ||
    // An upstream refusal (429, capacity, network...) normally has no output.
    // Keep the shorter guard for opaque deterministic engine failures (OCV5-322).
    (normalizeTurnErrorCode(errorCode) === "engine_error" &&
      emptyRecoveryRepeatsModelPlaneFailure({
        errorCode,
        currentAttempt,
        records: eligibility.combinedRecords,
      }));
  return {
    rootClientMessageId,
    currentAttempt,
    retryLimit: shortBudget ? SETTLED_TOOLS_CHECKPOINT_RETRY_MAX : AUTOMATIC_TURN_RETRY_LIMIT,
  };
}

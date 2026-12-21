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

export function decideRecoveryEligibility(facts: {
  status: "completed" | "crashed" | "interrupted";
  errorCode: string;
  recoveryRecords: MessageLike[];
  leftoverRecords: unknown[];
  assessment: RecoveryEligibility["assessment"];
  sourceIsAutomaticRecovery: boolean;
  hasSuccessfulUpstreamUsage: boolean;
  confirmedContainerRebuildServiceRestart: boolean;
  leftoverTruncated: boolean;
}): RecoveryAssessmentResult {
  const {
    status, errorCode, recoveryRecords, leftoverRecords, assessment, sourceIsAutomaticRecovery,
    hasSuccessfulUpstreamUsage, confirmedContainerRebuildServiceRestart, leftoverTruncated,
  } = facts;
  const combinedRecords = [...recoveryRecords, ...leftoverRecords];
  if (unsafeRemoteLeaseCheckpoint(errorCode, combinedRecords)) {
    return { ok: false, reason: "checkpoint_unsafe" };
  }
  const emptyOriginalReplay = shouldReplayOriginalAfterEmptyExecution({
    errorCode,
    records: combinedRecords,
    sourceIsAutomaticRecovery,
    hasSuccessfulUpstreamUsage,
  });
  if (status === "completed" && assessment.mode !== "checkpoint") {
    return { ok: false, reason: "completed_without_checkpoint" };
  }
  if (
    !confirmedContainerRebuildServiceRestart &&
    shouldDeclineLiveServiceRestartRecovery({
      errorCode,
      records: recoveryRecords,
      leftoverRecords,
      hasSuccessfulUpstreamUsage,
    })
  ) {
    return { ok: false, reason: "checkpoint_unsafe" };
  }
  const replayOverSyntheticCheckpoint = emptyOriginalReplay && assessment.mode === "checkpoint";
  const checkpointUnsafe =
    !confirmedContainerRebuildServiceRestart &&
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

  const replayUnproven =
    !confirmedContainerRebuildServiceRestart &&
    assessment.mode === "replay" &&
    !emptyOriginalReplay &&
    (!assessment.checkpointSafe || !recoveryWithoutCheckpointIsProven(errorCode));
  if (replayUnproven) return { ok: false, reason: "replay_not_proven" };

  const resolvedMode: "checkpoint" | "replay" = confirmedContainerRebuildServiceRestart
    ? resolveConfirmedRebuildRecoveryMode({
        assessmentMode: assessment.mode,
        hasSuccessfulUpstreamUsage,
        combinedRecords,
      })
    : replayOverSyntheticCheckpoint
      ? "replay"
      : assessment.mode;

  return {
    ok: true,
    eligibility: {
      mode: resolvedMode,
      assessment,
      recoveryRecords,
      combinedRecords,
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

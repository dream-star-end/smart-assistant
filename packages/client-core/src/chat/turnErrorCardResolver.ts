import { normalizeTurnErrorCode } from "@openclaude/protocol/turnErrorTaxonomy";
import type { ChatMessage } from "./model";
import { isSilentTurnErrorCode, problemCardPresentation } from "./pure";
import {
  type ErrorPresentation,
  errorPresentation,
  isErrorCardHeld,
  isLegacyRequestTooLargeDiagnostic,
  isSealedDispatchFailure,
  isStaleSoftBoxReplaySnapshot,
} from "./render";
import { readUserError, type UserError } from "../userErrorView";

const EMPTY_NO_REPLY_TITLE = "这轮没有回复";
const EMPTY_NO_REPLY_MESSAGE =
  "模型没有生成新回复。可以在当前会话继续，已完成的调用按实际用量计费。";

export type TurnErrorCardTone = "attention" | "failed";

export type ResolveTurnErrorCardOptions = {
  legacySize?: boolean;
  insufficientCreditsCopy?: { title: string; message: string };
  live?: boolean;
  recoveredStep?: boolean;
};

export type TurnErrorCardSource =
  | "frozen_snapshot"
  | "turn_status"
  | "presented_error"
  | "recovery_skipped_silent"
  | "standalone_user_error";

export type FrozenErrorCardSnapshot = Extract<
  NonNullable<ChatMessage["_errorCardSnapshot"]>,
  { disposition: "card" }
>;

export type ResolvedTurnErrorCardModel = {
  role: "alert" | "status";
  tone: TurnErrorCardTone;
  title?: string;
  message?: string;
  userError?: UserError;
  code?: string;
  fixedBody?: string;
  recoverySkippedNote?: string;
  detail?: string;
  waived: boolean;
  source: TurnErrorCardSource;
};

export type ResolvedTurnErrorCard = {
  kind: "none" | "held" | "stopped" | "silent" | "card";
  hasError: boolean;
  errorCardHeld: boolean;
  suppressErrorAlert: boolean;
  isUserCancelled: boolean;
  isEmptyNoReply: boolean;
  isInsufficientCredits: boolean;
  normalizedCode: string;
  effectiveCode?: string;
  presented: ErrorPresentation | null;
  standaloneError?: UserError;
  bodyText?: string;
  frozenCard?: FrozenErrorCardSnapshot;
  card: ResolvedTurnErrorCardModel | null;
};

function mapProblemTone(color: "red" | "yellow"): TurnErrorCardTone {
  return color === "yellow" ? "attention" : "failed";
}

function resolveStandaloneTone(
  msg: ChatMessage,
  standaloneError: UserError,
  waiverApplied: boolean,
): TurnErrorCardTone {
  const preResolved = msg._mergedFailureCause?.resolvedTone;
  if (preResolved === "failed" || preResolved === "attention") {
    return preResolved;
  }
  const effectiveWaived = waiverApplied || msg._mergedFailureCause?.waived === true;
  const causeCode = msg._mergedFailureCause?.errorCode;
  if (typeof causeCode === "string" && causeCode.trim().length > 0) {
    const causePresented = errorPresentation(
      causeCode,
      "",
      msg._mergedFailureCause?.detail,
      effectiveWaived,
    );
    return mapProblemTone(
      problemCardPresentation(causePresented.code, causePresented.waived),
    );
  }
  if (
    standaloneError.code === "automatic_retry_exhausted" ||
    standaloneError.code === "automatic_retry_paused"
  ) {
    return "attention";
  }
  return mapProblemTone(
    problemCardPresentation(normalizeTurnErrorCode(standaloneError.code), effectiveWaived),
  );
}

/**
 * Single zero-DOM selector for turn error card projection (OCV5-1181).
 *
 * Guarantees:
 * 1. Monotonic snapshot lock: once a valid frozen card snapshot exists, its
 *    tone, title, and body source are locked unconditionally (never overwritten
 *    by `no_response`/`phantom_turn` fallback copy or later field mutations).
 * 2. Real waiver & tone calculation: both `_turnStatusRecord` and assistant
 *    error rows use `msg.usage?.waived === true` and `problemCardPresentation`,
 *    eliminating hardcoded `waiverApplied = true` / `tone = "attention"`.
 * 3. Tone conservation on standalone give-up cards (`m-recovery-giveup-*`):
 *    when `_mergedFailureCause.errorCode` is present, tone follows the root
 *    failure cause so red crashes never downgrade to yellow cards.
 */
export function resolveTurnErrorCard(
  msg: ChatMessage,
  options?: ResolveTurnErrorCardOptions,
): ResolvedTurnErrorCard {
  const isTurnStatus = msg._turnStatusRecord === true;
  const legacySize =
    options?.legacySize ?? isLegacyRequestTooLargeDiagnostic(msg._errorCode, msg.text);
  const effectiveCode = legacySize ? "request_too_large" : msg._errorCode;
  const hasError = typeof effectiveCode === "string" && effectiveCode.length > 0;
  const effectiveDetail = legacySize
    ? [
        msg._errorDetail,
        msg._errorCardSnapshot?.disposition === "card"
          ? msg._errorCardSnapshot.detail
          : undefined,
      ]
        .filter((value): value is string => typeof value === "string" && value.length > 0)
        .join("\n")
    : msg._errorDetail;
  const waiverApplied = msg.usage?.waived === true;
  const textForPresentation = isTurnStatus ? "" : msg.text;
  const presented = hasError
    ? errorPresentation(
        effectiveCode,
        textForPresentation,
        effectiveDetail,
        waiverApplied,
        {
          turnTapeComplete: msg._turnTapeComplete,
          dispatchOutcome: msg._dispatchOutcome,
        },
      )
    : null;
  const errorCardHeld = isErrorCardHeld(msg);
  const standaloneError = hasError ? undefined : readUserError(msg._userError);
  const normalizedCode = normalizeTurnErrorCode(effectiveCode);
  const isEmptyNoReply =
    normalizedCode === "no_response" || normalizedCode === "phantom_turn";
  const isUserCancelled =
    normalizedCode === "stopped" || normalizedCode === "user_cancelled";
  const isInsufficientCredits = normalizedCode === "insufficient_credits";
  const ignoreStaleSoftSnapshot =
    isSealedDispatchFailure(msg) &&
    isStaleSoftBoxReplaySnapshot(msg._errorCardSnapshot);
  const frozenCard: FrozenErrorCardSnapshot | undefined =
    !legacySize &&
    !ignoreStaleSoftSnapshot &&
    msg._errorCardSnapshot?.disposition === "card"
      ? msg._errorCardSnapshot
      : undefined;
  const suppressErrorAlert =
    !isTurnStatus &&
    !isUserCancelled &&
    ((!legacySize && msg._errorCardSnapshot?.disposition === "silent") ||
      (!frozenCard && isSilentTurnErrorCode(normalizedCode)));
  const recoverySkippedNotice =
    typeof msg._recoverySkippedNotice === "string" &&
    msg._recoverySkippedNotice.length > 0
      ? msg._recoverySkippedNotice
      : undefined;

  const base = {
    hasError,
    errorCardHeld,
    suppressErrorAlert,
    isUserCancelled,
    isEmptyNoReply,
    isInsufficientCredits,
    normalizedCode,
    effectiveCode,
    presented,
    standaloneError,
    bodyText: presented?.bodyText,
    frozenCard,
  };

  if (errorCardHeld) {
    return { ...base, kind: "held", card: null };
  }
  if (isUserCancelled) {
    return { ...base, kind: "stopped", card: null };
  }
  if (options?.recoveredStep === true) {
    return { ...base, kind: "none", card: null };
  }
  if (suppressErrorAlert) {
    if (recoverySkippedNotice) {
      return {
        ...base,
        kind: "card",
        card: {
          role: "alert",
          tone: "attention",
          title: "这句没有发出去",
          message: recoverySkippedNotice,
          fixedBody: recoverySkippedNotice,
          detail: presented?.detail,
          waived: presented?.waived === true,
          source: "recovery_skipped_silent",
        },
      };
    }
    return { ...base, kind: "silent", card: null };
  }
  if (frozenCard) {
    const fixedBody =
      frozenCard.userError || frozenCard.catalogCode
        ? undefined
        : frozenCard.message;
    const recoverySkippedNote =
      recoverySkippedNotice && recoverySkippedNotice !== frozenCard.message
        ? recoverySkippedNotice
        : undefined;
    return {
      ...base,
      kind: "card",
      card: {
        role: isTurnStatus ? "status" : "alert",
        tone: mapProblemTone(frozenCard.tone),
        title: frozenCard.title,
        message: frozenCard.message,
        userError: frozenCard.userError,
        code: frozenCard.catalogCode ?? presented?.code,
        fixedBody,
        recoverySkippedNote,
        detail: frozenCard.detail,
        waived: presented?.waived === true || waiverApplied,
        source: "frozen_snapshot",
      },
    };
  }
  if (presented) {
    const tone = mapProblemTone(
      problemCardPresentation(presented.code, presented.waived),
    );
    const creditsCopy = isInsufficientCredits
      ? options?.insufficientCreditsCopy
      : undefined;
    if (isTurnStatus) {
      const title = creditsCopy?.title ?? presented.title;
      const message = creditsCopy?.message ?? presented.message;
      const fixedBody = creditsCopy
        ? creditsCopy.message
        : presented.fixedMessage
          ? presented.message
          : undefined;
      return {
        ...base,
        kind: "card",
        card: {
          role: "status",
          tone,
          title,
          message,
          userError: readUserError(msg._userError),
          code: presented.code,
          fixedBody,
          recoverySkippedNote: recoverySkippedNotice,
          detail: presented.detail,
          waived: presented.waived,
          source: "turn_status",
        },
      };
    }
    const title = isEmptyNoReply
      ? EMPTY_NO_REPLY_TITLE
      : (creditsCopy?.title ?? presented.title);
    const message = isEmptyNoReply
      ? EMPTY_NO_REPLY_MESSAGE
      : (creditsCopy?.message ?? presented.message);
    const fixedBody =
      recoverySkippedNotice ??
      (creditsCopy
        ? creditsCopy.message
        : isEmptyNoReply || presented.fixedMessage
          ? message
          : undefined);
    return {
      ...base,
      kind: "card",
      card: {
        role: "alert",
        tone,
        title,
        message,
        userError: readUserError(msg._userError),
        code: presented.code,
        fixedBody,
        detail: presented.detail,
        waived: presented.waived,
        source: "presented_error",
      },
    };
  }
  if (standaloneError && !options?.live) {
    return {
      ...base,
      kind: "card",
      card: {
        role: isTurnStatus ? "status" : "alert",
        tone: resolveStandaloneTone(msg, standaloneError, waiverApplied),
        message: standaloneError.message,
        userError: standaloneError,
        code: standaloneError.code,
        waived: waiverApplied || msg._mergedFailureCause?.waived === true,
        source: "standalone_user_error",
      },
    };
  }
  return { ...base, kind: "none", card: null };
}

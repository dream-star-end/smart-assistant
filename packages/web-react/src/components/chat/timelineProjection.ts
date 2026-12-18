import { normalizeTurnErrorCode } from "@openclaude/protocol/turnErrorTaxonomy";
import { hasVisibleAssistantContent } from "../../lib/assistantVisibleContent";
import type { ChatMessage } from "../../lib/chat/model";
import { collectRecoveredTurnStatusRecordIds } from "../../lib/chat/manualTaskContinuation";
import { returnStrayRowsToOwnerTurn } from "../../lib/chat/order";
import { isRecoveryControlUserTurn, isSilentTurnErrorCode } from "../../lib/chat/pure";
import {
  collectAutomaticRecoveredSourceIds,
  collectUnpresentedRecoveryOwners,
} from "../../lib/chat/recoveryFailureOutlet";
import {
  collectResolvedDispatchTurnIds,
  collectTurnStatusRecordTurnIds,
  isErrorCardHeld,
  isErrorCardHeldWithAnswer,
  isErrorCardSupersededByTurnStatus,
  isRedundantRuntimeEnvelope,
  isTurnStatusSuppressedByTape,
  messageKind,
} from "../../lib/chat/render";
import {
  isSyntheticEmptyTurnNotice,
  sanitizeChatMessages,
} from "../../lib/chat/sanitizeChatMessages";
import { readUserError } from "../../lib/userErrorView";
import {
  collectSuppressedContextRebuiltIds,
  deduplicateAdjacentContextRebuiltDividers,
  reconcileRecoveryGiveUp,
} from "./recoveryTimelineReconcile";
import {
  deduplicateUserStopRows,
  projectVisibleAssistantRows,
  splitStoppedNarration,
  turnLineageRoot,
  turnRecoveryParents,
} from "../../lib/chat/turnSegment";

function isNonEmptyId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function quickTextStamp(text: string | null | undefined): string {
  if (!text) return "0";
  const len = text.length;
  return `${len}:${text.charCodeAt(0)}:${text.charCodeAt(len >> 1)}:${text.charCodeAt(len - 1)}`;
}

/**
 * Fast single-pass fingerprint over a ChatMessage[] that detects both array
 * replacements and in-place reducer mutations without cloning or running regexes.
 * Lets MessageList memoize its sanitize/filter/disclosure/find pipelines across
 * unrelated re-renders (scroll paint window, find cursor steps, disclosure toggles,
 * turn-activity timer ticks).
 */
function fingerprintFlagsPart(m: ChatMessage): string {
  return [
    m.status ?? "",
    m.toolUseId ?? "",
    m._completed ? 1 : 0,
    m._errorCode ?? "",
    m._userError?.code ?? "",
    m._emptyTurn ? 1 : 0,
    m._errorHeldForRecovery ? 1 : 0,
    m._hideUnpublishedFallback ? 1 : 0,
    m._errorCardSnapshot?.disposition ?? "",
    quickTextStamp(m._recoverySkippedNotice),
    m._recoverySkippedReason ?? "",
    m._resolved ? 1 : 0,
    m._behavior ?? "",
    m._turnStatusRecord ? 1 : 0,
  ].join("|");
}

function fingerprintTailPart(m: ChatMessage): string {
  return [
    m._recoveryOfClientMessageId ?? "",
    m._automaticRecovery ? 1 : 0,
    m._clientMessageId ?? "",
    m._timelineUnitKey ?? "",
    m._payloadDeferred ? 1 : 0,
    m._timelineAuxiliary ?? "",
    m._turnTapeProcess ? 1 : 0,
    m.entries?.length ?? 0,
    m.childBlocks?.length ?? 0,
    m.completedAt ?? 0,
    m.ts ?? 0,
    m.usage?.costCredits ?? "",
    m.usage?.waived ? 1 : 0,
    m.usage?.traceId ?? "",
    m._callUsage?.usage?.totalTokens ?? "",
  ].join("|");
}

function fingerprintSingleMessage(m: ChatMessage): string {
  return `${m.id}|${m.role}|${quickTextStamp(m.text)}|${quickTextStamp(m.output)}|${quickTextStamp(m.partialJson)}|${quickTextStamp(m.summary)}|${fingerprintFlagsPart(m)}|${fingerprintTailPart(m)}`;
}

export function timelineMessagesFingerprint(messages: readonly ChatMessage[]): string {
  const len = messages.length;
  if (len === 0) return "0";
  const parts: string[] = [String(len)];
  for (let i = 0; i < len; i += 1) {
    const m = messages[i];
    parts.push(m ? fingerprintSingleMessage(m) : "null");
  }
  return parts.join("\u0002");
}

export type TimelineProjection = {
  safeMessages: ChatMessage[];
  renderableMessages: ChatMessage[];
  turnLineageParents: Map<string, string>;
  failureIsPresentedBelow: (message: ChatMessage) => boolean;
};

function isDisplayedAssistantErrorRow(message: ChatMessage): boolean {
  if (typeof message._errorCode !== "string" || message._errorCode.length === 0) return false;
  if (isErrorCardHeld(message)) return false;
  const normalized = normalizeTurnErrorCode(message._errorCode);
  if (normalized === "stopped" || normalized === "user_cancelled") return true;
  const disposition = message._errorCardSnapshot?.disposition;
  const isSilent =
    disposition === "silent" || (disposition !== "card" && isSilentTurnErrorCode(normalized));
  if (!isSilent) return true;
  return Boolean(message._recoverySkippedNotice || (message.text ?? "").trim());
}

function isSubstantiveTurnOutcomeRow(message: ChatMessage): boolean {
  if (message._hideUnpublishedFallback === true) return false;
  if (message._turnStatusRecord === true) return true;
  if (message.role !== "assistant" || isSyntheticEmptyTurnNotice(message)) return false;
  if (typeof message._errorCode === "string" && message._errorCode.length > 0) {
    return isDisplayedAssistantErrorRow(message);
  }
  if (readUserError(message._userError) !== undefined) return true;
  if (message._payloadDeferred === true || Boolean(message._truncated)) return true;
  return typeof message.text === "string" && hasVisibleAssistantContent(message.text);
}

function suppressRedundantEmptyTurnNotices(
  messages: ChatMessage[],
  parents: ReadonlyMap<string, string>,
): ChatMessage[] {
  if (!messages.some(isSyntheticEmptyTurnNotice)) return messages;
  const rootOf = turnLineageRoot(messages, parents);
  let segment = "head";
  const ownerKeys = messages.map((message) => {
    if (message.role === "user") {
      segment = rootOf(message.id);
      return segment;
    }
    const explicit =
      (typeof message._turnOwnerId === "string" && message._turnOwnerId) ||
      (typeof message._clientMessageId === "string" && message._clientMessageId) ||
      (typeof message._emptyTurnTargetMsgId === "string" && message._emptyTurnTargetMsgId) ||
      undefined;
    return explicit ? rootOf(explicit) : segment;
  });
  const turnsWithSubstantiveOutcome = new Set<string>();
  for (let i = 0; i < messages.length; i += 1) {
    if (isSubstantiveTurnOutcomeRow(messages[i]!)) {
      turnsWithSubstantiveOutcome.add(ownerKeys[i]!);
    }
  }
  if (turnsWithSubstantiveOutcome.size === 0) return messages;
  const filtered = messages.filter(
    (message, index) =>
      !(isSyntheticEmptyTurnNotice(message) && turnsWithSubstantiveOutcome.has(ownerKeys[index]!)),
  );
  return filtered.length === messages.length ? messages : filtered;
}

function isSuppressedRecoveredErrorRow(
  m: ChatMessage,
  recoveredSourceIds: ReadonlySet<string>,
  manuallyContinuedSourceIds: ReadonlySet<string>,
): boolean {
  if (m.role !== "assistant" || !m._errorCode || typeof m._clientMessageId !== "string") {
    return false;
  }
  if (!recoveredSourceIds.has(m._clientMessageId) || isErrorCardHeldWithAnswer(m)) return false;
  return (
    m._errorCardSnapshot?.disposition !== "card" ||
    manuallyContinuedSourceIds.has(m._clientMessageId)
  );
}

function isInvisibleSilentAssistantErrorRow(m: ChatMessage): boolean {
  if (m.role !== "assistant" || !m._errorCode || m._payloadDeferred === true) return false;
  if (isDisplayedAssistantErrorRow(m) || isErrorCardHeldWithAnswer(m)) return false;
  if (m.cronPush || m._emptyTurn || m._truncated) return false;
  const speakerId = (m.agentId || m._delegateAgentId || "").trim();
  if (speakerId && speakerId !== "main") return false;
  const positiveCharge =
    m.usage?.waived !== true &&
    Boolean(m.usage?.costCredits) &&
    /^\d+$/.test(m.usage?.costCredits ?? "") &&
    m.usage?.costCredits !== "0";
  return !positiveCharge;
}

/**
 * System rows that `SystemCard` suppresses (empty text or silent automatic
 * context compaction receipts) must not mount zero-height virtual shells.
 */
export function isSilentSystemMessage(m: ChatMessage): boolean {
  if (m._genPlaceholder || m._payloadDeferred || m._turnStatusRecord) return false;
  if (messageKind(m) !== "system") return false;
  if (!m.text) return true;
  if (m._contextCompaction) {
    const isManual =
      (typeof m.id === "string" && m.id.includes("-rcompact:")) ||
      !m.text.includes("已自动整理");
    if (!isManual) return true;
  }
  return false;
}

function isRenderableProjectedRow(
  m: ChatMessage,
  opts: {
    recoveredSourceIds: ReadonlySet<string>;
    manuallyContinuedSourceIds: ReadonlySet<string>;
    recoveredStatusRecordIds: ReadonlySet<string>;
    suppressedByGiveUpIds: ReadonlySet<string>;
    suppressedContextRebuiltIds: ReadonlySet<string>;
    resolvedDispatchTurnIds: Set<string>;
    statusRecordTurnIds: Set<string>;
  },
): boolean {
  if ((m as ChatMessage & { _historyProjection?: unknown })._historyProjection) return false;
  if (m._hideUnpublishedFallback === true) return false;
  if (typeof m.id !== "string" || m.id.startsWith("projection-") || m.id.startsWith("oc-dispatch-err:")) {
    return false;
  }
  if (m._turnTapeProcess === true || m._timelineAuxiliary !== undefined || m.role === "runtime-event") {
    return false;
  }
  if (isRecoveryControlUserTurn(m)) return false;
  if (opts.suppressedByGiveUpIds.has(m.id) || opts.suppressedContextRebuiltIds.has(m.id)) {
    return false;
  }
  if (isSuppressedRecoveredErrorRow(m, opts.recoveredSourceIds, opts.manuallyContinuedSourceIds)) {
    return false;
  }
  if (isErrorCardHeld(m) && !isErrorCardHeldWithAnswer(m)) return false;
  if (isInvisibleSilentAssistantErrorRow(m)) return false;
  if (isSilentSystemMessage(m)) return false;
  return (
    !isRedundantRuntimeEnvelope(m) &&
    !opts.recoveredStatusRecordIds.has(m.id) &&
    !isTurnStatusSuppressedByTape(m, opts.resolvedDispatchTurnIds) &&
    !isErrorCardSupersededByTurnStatus(m, opts.statusRecordTurnIds)
  );
}

/**
 * Pure sanitization, recovery-lineage resolution, and renderable-row projection
 * for MessageList. Extracted from MessageRenderer.tsx so it can be cleanly
 * memoized and keep MessageRenderer within its file-size ceiling.
 */
export function projectTimelineMessages(
  messages: ChatMessage[],
  sessionId: string | undefined,
): TimelineProjection {
  const safeMessages = sanitizeChatMessages(messages, sessionId);
  const resolvedDispatchTurnIds = collectResolvedDispatchTurnIds(safeMessages);
  const statusRecordTurnIds = collectTurnStatusRecordTurnIds(safeMessages, resolvedDispatchTurnIds);
  const recoveredStatusRecordIds = collectRecoveredTurnStatusRecordIds(safeMessages);
  const recoveredSourceIds = new Set(
    safeMessages
      .filter(isRecoveryControlUserTurn)
      .map((message) => message._recoveryOfClientMessageId)
      .filter(isNonEmptyId),
  );
  const automaticRecoveredSourceIds = collectAutomaticRecoveredSourceIds(safeMessages);
  const childErrorIds = new Set(
    safeMessages
      .filter((message) => message.role === "assistant" && !!message._errorCode)
      .map((message) => message._clientMessageId)
      .filter(isNonEmptyId),
  );
  const manuallyContinuedSourceIds = new Set(
    safeMessages
      .filter(
        (message) =>
          isRecoveryControlUserTurn(message) &&
          message._automaticRecovery !== true &&
          (message.status !== "error" || childErrorIds.has(message.id)),
      )
      .map((message) => message._recoveryOfClientMessageId)
      .filter(isNonEmptyId),
  );
  const turnLineageParents = turnRecoveryParents(safeMessages);
  const rootOf = turnLineageRoot(safeMessages, turnLineageParents);
  const giveUpRec = reconcileRecoveryGiveUp(safeMessages, rootOf);
  const suppressedContextRebuiltIds = collectSuppressedContextRebuiltIds(safeMessages, rootOf);
  const continuationViewMessages = safeMessages.map((message): ChatMessage => {
    const mergedCause = giveUpRec.mergedCauseByGiveUpId.get(message.id);
    if (mergedCause) {
      return {
        ...message,
        ...(mergedCause.requestId && !message.usage?.traceId
          ? { usage: { ...message.usage, traceId: mergedCause.requestId } }
          : {}),
        _mergedFailureCause: mergedCause,
      };
    }
    if (
      giveUpRec.heldWithAnswerIds.has(message.id) ||
      (message.role === "assistant" &&
        !!message._errorCode &&
        typeof message._clientMessageId === "string" &&
        manuallyContinuedSourceIds.has(message._clientMessageId))
    ) {
      return { ...message, _errorHeldForRecovery: true, _errorCardSnapshot: { disposition: "silent" } };
    }
    return message;
  });
  const filterOpts = {
    recoveredSourceIds,
    manuallyContinuedSourceIds,
    recoveredStatusRecordIds,
    suppressedByGiveUpIds: giveUpRec.suppressedRowIds,
    suppressedContextRebuiltIds,
    resolvedDispatchTurnIds,
    statusRecordTurnIds,
  };
  const renderableMessages = deduplicateAdjacentContextRebuiltDividers(
    projectVisibleAssistantRows(
      deduplicateUserStopRows(
        splitStoppedNarration(
          returnStrayRowsToOwnerTurn(
            suppressRedundantEmptyTurnNotices(
              continuationViewMessages.filter((m) => isRenderableProjectedRow(m, filterOpts)),
              turnLineageParents,
            ),
          ),
        ),
      ),
      turnLineageParents,
    ),
  );
  const visibleUserIds = new Set(
    renderableMessages.filter((message) => message.role === "user").map((message) => message.id),
  );
  const visibleErrorTurnId = (clientMessageId: string) => {
    let current = clientMessageId;
    const visited = new Set<string>();
    while (!visibleUserIds.has(current) && !visited.has(current)) {
      visited.add(current);
      const parent = turnLineageParents.get(current);
      if (!parent) break;
      current = parent;
    }
    return current;
  };
  const presentedErrorTurnIds = new Set(
    renderableMessages
      .filter(
        (message) =>
          typeof message._clientMessageId === "string" &&
          message._clientMessageId.length > 0 &&
          (message._turnStatusRecord === true ||
            (message.role === "assistant" &&
              ((!!message._errorCode && !isErrorCardHeld(message)) ||
                readUserError(message._userError) !== undefined))),
      )
      .map((message) => visibleErrorTurnId(message._clientMessageId as string)),
  );
  for (const sourceId of manuallyContinuedSourceIds) {
    presentedErrorTurnIds.add(visibleErrorTurnId(sourceId));
  }
  // Project ownership once per publication, not for every row signature and
  // every paint-window movement. Rebuild even for in-place terminal updates.
  const unpresented = collectUnpresentedRecoveryOwners({
    automaticRecoveredSourceIds, safeMessages, renderableMessages, visibleErrorTurnId,
  });
  const failureIsPresentedBelow = (message: ChatMessage): boolean =>
    message.role === "user" &&
    (presentedErrorTurnIds.has(message.id) ||
      (automaticRecoveredSourceIds.has(message.id) && !unpresented.has(message.id)));

  return {
    safeMessages,
    renderableMessages,
    turnLineageParents,
    failureIsPresentedBelow,
  };
}

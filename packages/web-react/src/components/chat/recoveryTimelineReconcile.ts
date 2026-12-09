import { resolveTurnErrorCard } from "@openclaude/client-core/chat/turnErrorCardResolver";
import { normalizeTurnErrorCode } from "@openclaude/protocol/turnErrorTaxonomy";
import { hasVisibleAssistantContent } from "../../lib/assistantVisibleContent";
import {
  contextRebuiltDividerLabel,
  contextRebuiltMessageCount,
  isContextRebuiltMessage,
} from "../../lib/chat/contextRebuilt";
import type { ChatMessage } from "../../lib/chat/model";
import {
  isRecoveryControlUserTurn,
  isRecoveryTurnClientMessageId,
  isSilentTurnErrorCode,
} from "../../lib/chat/pure";
import {
  isRemoteCapacityExhaustedCode,
} from "../../lib/chat/remoteCapacityErrors";
import { errorLabel, errorPresentation, requestReference } from "../../lib/chat/render";
import { isSyntheticEmptyTurnNotice } from "../../lib/chat/sanitizeChatMessages";
import { readUserError } from "../../lib/userErrorView";

export type MergedFailureCause = NonNullable<ChatMessage["_mergedFailureCause"]>;

function isNonEmptyId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function isRecoveryGiveUpCard(message: ChatMessage): boolean {
  if (message.role !== "assistant") return false;
  if (typeof message.id === "string" && message.id.startsWith("m-recovery-giveup-")) {
    return true;
  }
  const userError = readUserError(message._userError);
  return Boolean(userError && userError.code.startsWith("automatic_retry_"));
}

function recoveryGiveUpRoot(
  message: ChatMessage,
  rootOf: (id: string) => string,
): string | undefined {
  if (isNonEmptyId(message._clientMessageId)) return rootOf(message._clientMessageId);
  if (typeof message.id === "string" && message.id.startsWith("m-recovery-giveup-")) {
    const raw = message.id.slice("m-recovery-giveup-".length);
    if (raw.length > 0) return rootOf(raw);
  }
  return undefined;
}

export type GiveUpReconciliation = {
  suppressedRowIds: Set<string>;
  heldWithAnswerIds: Set<string>;
  mergedCauseByGiveUpId: Map<string, MergedFailureCause>;
};

/**
 * When root turn `R` has a terminal `m-recovery-giveup-<R>` card, collapse
 * overlapping failed automatic-recovery attempts in `R`'s lineage:
 * - Textless failed assistant rows and empty `_turnStatusRecord` rows are
 *   suppressed so only the single terminal give-up card renders.
 * - Failed assistant rows that produced a partial model answer keep their
 *   answer prose while suppressing their duplicate error card.
 * - Underlying diagnostic info (errorCode / requestId / attempt id / sanitized
 *   detail) from the latest failed attempt is merged onto the give-up card.
 * - Tool / thinking / non-error assistant rows and subsequent manual
 *   continuations are preserved untouched.
 */
export function reconcileRecoveryGiveUp(
  safeMessages: readonly ChatMessage[],
  rootOf: (id: string) => string,
): GiveUpReconciliation {
  const suppressedRowIds = new Set<string>();
  const heldWithAnswerIds = new Set<string>();
  const mergedCauseByGiveUpId = new Map<string, MergedFailureCause>();

  const giveUpByRoot = new Map<string, ChatMessage>();
  const manualRecoveryUserIds = new Set<string>();
  for (const m of safeMessages) {
    if (isRecoveryControlUserTurn(m) && m._automaticRecovery !== true && isNonEmptyId(m.id)) {
      manualRecoveryUserIds.add(m.id);
    }
    if (isRecoveryGiveUpCard(m)) {
      const root = recoveryGiveUpRoot(m, rootOf);
      if (root) giveUpByRoot.set(root, m);
    }
  }
  if (giveUpByRoot.size === 0) {
    return { suppressedRowIds, heldWithAnswerIds, mergedCauseByGiveUpId };
  }

  const causeByRoot = new Map<string, MergedFailureCause>();
  for (const m of safeMessages) {
    if (isRecoveryGiveUpCard(m)) continue;
    const isFailedAssistant = m.role === "assistant" && isNonEmptyId(m._errorCode);
    const isFailedStatus = m._turnStatusRecord === true && isNonEmptyId(m._errorCode);
    if (!isFailedAssistant && !isFailedStatus) continue;
    const normalized = normalizeTurnErrorCode(m._errorCode);
    if (normalized === "stopped" || normalized === "user_cancelled") continue;

    const cmid = isNonEmptyId(m._clientMessageId) ? m._clientMessageId : undefined;
    if (!cmid || manualRecoveryUserIds.has(cmid)) continue;
    const root = rootOf(cmid);
    if (!giveUpByRoot.has(root)) continue;

    const presented = errorPresentation(
      m._errorCode,
      m.text,
      m._errorDetail,
      m.usage?.waived === true,
      {
        turnTapeComplete: m._turnTapeComplete,
        dispatchOutcome: m._dispatchOutcome,
      },
    );
    const replacedCard = resolveTurnErrorCard(m).card;
    const requestId =
      (typeof m.usage?.traceId === "string" && m.usage.traceId.trim()) ||
      requestReference(m._errorDetail, m.text);
    const previous = causeByRoot.get(root);
    causeByRoot.set(root, {
      errorCode: m._errorCode,
      requestId: requestId ?? previous?.requestId,
      attemptClientMessageId: cmid,
      detail: presented.detail ?? previous?.detail,
      ...(replacedCard?.waived || presented.waived ? { waived: true } : {}),
      ...(replacedCard?.tone ? { resolvedTone: replacedCard.tone } : {}),
    });

    if (isFailedAssistant && Boolean(presented.bodyText)) {
      heldWithAnswerIds.add(m.id);
    } else {
      suppressedRowIds.add(m.id);
    }
  }

  for (const [root, giveUp] of giveUpByRoot) {
    const cause = causeByRoot.get(root);
    if (cause) mergedCauseByGiveUpId.set(giveUp.id, cause);
  }
  return { suppressedRowIds, heldWithAnswerIds, mergedCauseByGiveUpId };
}

function extractContextRebuiltClientMessageId(
  id: string,
  userIds: ReadonlySet<string>,
): string | undefined {
  const recoverMatch = /-n(m-recover-[A-Za-z0-9_-]+)(?::|$)/.exec(id);
  if (recoverMatch) return recoverMatch[1];
  for (const userId of userIds) {
    if (id.endsWith(`-n${userId}`) || id.includes(`-n${userId}:`)) {
      return userId;
    }
  }
  return undefined;
}

function isSubstantiveNonErrorOutput(m: ChatMessage): boolean {
  if (
    m._hideUnpublishedFallback === true ||
    m._turnTapeProcess === true ||
    m._timelineAuxiliary !== undefined ||
    m._turnStatusRecord === true ||
    m.role === "runtime-event"
  ) {
    return false;
  }
  if (isRecoveryGiveUpCard(m) || isSyntheticEmptyTurnNotice(m)) return false;
  if (m.role === "assistant") {
    if (isNonEmptyId(m._errorCode)) {
      return Boolean(
        errorPresentation(m._errorCode, m.text, m._errorDetail, m.usage?.waived === true).bodyText,
      );
    }
    if (readUserError(m._userError) !== undefined) return false;
    return (
      m._payloadDeferred === true ||
      Boolean(m._truncated) ||
      (typeof m.text === "string" && hasVisibleAssistantContent(m.text))
    );
  }
  return (
    m.role === "tool" ||
    m.role === "thinking" ||
    m.role === "plan" ||
    m.role === "agent-group" ||
    m.role === "delegate-progress"
  );
}

/**
 * Identify context-rebuilt dividers that should be hidden:
 * 1. Belonging to an automatic-recovery child turn that produced no visible
 *    non-error output;
 * 2. Belonging to a turn lineage that only failed/retried with no visible
 *    non-error output;
 * 3. On the very first turn with no prior visible conversation when:
 *    - the divider belongs to a recovery attempt or failed/retried first turn
 *      (rebuilding only from the same first turn's tool/error records, even
 *      when `messageCount > 1`), OR
 *    - the notice does not represent prior multi-message history (`count <= 1`).
 */
export function collectSuppressedContextRebuiltIds(
  safeMessages: readonly ChatMessage[],
  rootOf: (id: string) => string,
): Set<string> {
  const suppressed = new Set<string>();
  if (!safeMessages.some(isContextRebuiltMessage)) return suppressed;

  const userIds = new Set<string>();
  const automaticRecoveryUserIds = new Set<string>();
  const recoveryControlUserIds = new Set<string>();
  const productiveAttemptIds = new Set<string>();
  const productiveRootIds = new Set<string>();
  const failedOrRetriedRootIds = new Set<string>();
  const rootHasPriorConversation = new Map<string, boolean>();

  for (const m of safeMessages) {
    if (m.role === "user" && isNonEmptyId(m.id)) {
      userIds.add(m.id);
      if (isRecoveryControlUserTurn(m)) {
        recoveryControlUserIds.add(m.id);
        if (m._automaticRecovery === true) {
          automaticRecoveryUserIds.add(m.id);
        }
      }
    }
  }

  let currentUserId: string | undefined;
  let lastNonRecoveryRootId: string | undefined;
  let seenVisibleConversation = false;
  const ctxRows: Array<{
    msg: ChatMessage;
    attemptId?: string;
    rootId?: string;
    fallbackRootId?: string;
    hadPriorAtRow: boolean;
  }> = [];

  for (const m of safeMessages) {
    if (m.role === "user" && isNonEmptyId(m.id)) {
      currentUserId = m.id;
      const root = rootOf(m.id);
      if (!isRecoveryControlUserTurn(m)) {
        lastNonRecoveryRootId = root;
        if (!rootHasPriorConversation.has(root)) {
          rootHasPriorConversation.set(root, seenVisibleConversation);
        }
        seenVisibleConversation = true;
      } else if (m._automaticRecovery === true) {
        failedOrRetriedRootIds.add(root);
      }
      continue;
    }

    if (isContextRebuiltMessage(m)) {
      const explicitCmid = isNonEmptyId(m._clientMessageId)
        ? m._clientMessageId
        : extractContextRebuiltClientMessageId(m.id, userIds);
      const attemptId = explicitCmid ?? currentUserId;
      const rootId = attemptId ? rootOf(attemptId) : undefined;
      ctxRows.push({
        msg: m,
        attemptId,
        rootId,
        fallbackRootId: lastNonRecoveryRootId,
        hadPriorAtRow: seenVisibleConversation,
      });
      continue;
    }

    const rowAttemptId = isNonEmptyId(m._clientMessageId)
      ? m._clientMessageId
      : isNonEmptyId(m._turnOwnerId)
        ? m._turnOwnerId
        : currentUserId;
    const rowRootId = rowAttemptId ? rootOf(rowAttemptId) : undefined;

    if (isSubstantiveNonErrorOutput(m)) {
      if (rowAttemptId) productiveAttemptIds.add(rowAttemptId);
      if (rowRootId) productiveRootIds.add(rowRootId);
      seenVisibleConversation = true;
    } else if (isRecoveryGiveUpCard(m)) {
      const giveUpRoot = recoveryGiveUpRoot(m, rootOf) ?? rowRootId;
      if (giveUpRoot) failedOrRetriedRootIds.add(giveUpRoot);
    } else if (
      (m.role === "assistant" && isNonEmptyId(m._errorCode) && !isSilentTurnErrorCode(m._errorCode)) ||
      (m._turnStatusRecord === true && isNonEmptyId(m._errorCode))
    ) {
      if (rowRootId) failedOrRetriedRootIds.add(rowRootId);
    }
  }

  for (const { msg, attemptId, rootId, fallbackRootId, hadPriorAtRow } of ctxRows) {
    const isAutoRecoveryAttempt = Boolean(
      attemptId &&
        (automaticRecoveryUserIds.has(attemptId) || isRecoveryTurnClientMessageId(attemptId)),
    );
    const isRecoveryAttempt = Boolean(
      isAutoRecoveryAttempt || (attemptId && recoveryControlUserIds.has(attemptId)),
    );
    if (isAutoRecoveryAttempt && attemptId && !productiveAttemptIds.has(attemptId)) {
      suppressed.add(msg.id);
      continue;
    }
    const effectiveRootId =
      rootId && rootHasPriorConversation.has(rootId)
        ? rootId
        : isRecoveryAttempt && fallbackRootId
          ? fallbackRootId
          : rootId;
    if (
      (rootId && failedOrRetriedRootIds.has(rootId) && !productiveRootIds.has(rootId)) ||
      (effectiveRootId &&
        failedOrRetriedRootIds.has(effectiveRootId) &&
        !productiveRootIds.has(effectiveRootId))
    ) {
      suppressed.add(msg.id);
      continue;
    }
    const hasPrior = effectiveRootId
      ? (rootHasPriorConversation.get(effectiveRootId) ?? hadPriorAtRow)
      : hadPriorAtRow;
    if (!hasPrior) {
      if (
        isRecoveryAttempt ||
        (effectiveRootId !== undefined && failedOrRetriedRootIds.has(effectiveRootId))
      ) {
        suppressed.add(msg.id);
        continue;
      }
      const count = contextRebuiltMessageCount(msg);
      if (count === undefined || count <= 1) {
        suppressed.add(msg.id);
      }
    }
  }

  return suppressed;
}

/** Collapse adjacent context-rebuilt dividers with no visible content between them to at most 1. */
export function deduplicateAdjacentContextRebuiltDividers(
  messages: ChatMessage[],
): ChatMessage[] {
  if (messages.length < 2) return messages;
  const out: ChatMessage[] = [];
  let changed = false;
  let i = 0;
  while (i < messages.length) {
    const current = messages[i]!;
    if (!isContextRebuiltMessage(current)) {
      out.push(current);
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < messages.length && isContextRebuiltMessage(messages[j]!)) {
      j += 1;
    }
    if (j - i === 1) {
      out.push(current);
    } else {
      changed = true;
      let winner = messages[j - 1]!;
      for (let k = j - 1; k >= i; k -= 1) {
        if (contextRebuiltDividerLabel(messages[k]!) === "已切换模型，保留近期对话") {
          winner = messages[k]!;
          break;
        }
      }
      out.push(winner);
    }
    i = j;
  }
  return changed ? out : messages;
}

/** Build extra technical detail lines & gentle human-readable note for a merged give-up failure cause. */
export function mergedFailureTechnicalDetail(
  merged: MergedFailureCause | undefined,
  primaryCode: string | undefined,
  primaryClientMessageId: string | undefined,
  existingDetail: string | undefined,
): string | undefined {
  if (!merged) return existingDetail;
  const lines: string[] = [];
  if (existingDetail) {
    for (const line of existingDetail.split("\n")) {
      const trimmed = line.trim();
      if (trimmed && !lines.includes(trimmed)) lines.push(trimmed);
    }
  }
  const code = merged.errorCode?.trim();
  if (code && code !== primaryCode?.trim()) {
    const line = `底层错误码：${code}`;
    if (!lines.includes(line)) lines.push(line);
  }
  const attemptId = merged.attemptClientMessageId?.trim();
  if (attemptId && attemptId !== primaryClientMessageId?.trim()) {
    const line = `末次重试消息 ID：${attemptId}`;
    if (!lines.includes(line)) lines.push(line);
  }
  if (merged.detail) {
    for (const line of merged.detail.split("\n")) {
      const trimmed = line.trim();
      if (trimmed && !lines.includes(trimmed)) lines.push(trimmed);
    }
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

/** Gentle human-readable summary line for the terminal give-up card when an underlying failure cause was merged. */
export function mergedFailureCauseNote(
  merged: MergedFailureCause | undefined,
): string | undefined {
  const rawCode = merged?.errorCode?.trim();
  if (!rawCode) return undefined;
  const label = errorLabel(rawCode);
  if (label === "出错了") return undefined;
  if (isRemoteCapacityExhaustedCode(rawCode)) {
    return `最近一次失败原因：${label}，可稍后重试或切换其他模型。`;
  }
  return `最近一次失败原因：${label}。`;
}

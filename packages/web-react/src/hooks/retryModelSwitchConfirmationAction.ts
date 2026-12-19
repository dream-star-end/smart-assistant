import { replayEffort } from "../lib/persistentTurn";
import { manualTaskContinuationSource, taskContinuationPrompt } from "../lib/chat/manualTaskContinuation";
import type { ChatMessage } from "../lib/chat/model";
import { isRecoveryControlUserTurn } from "../lib/chat/pure";
import {
  isModelSwitchConfirmationNotice,
  isModelSwitchConfirmationReason,
} from "../lib/chat/recoveryNotices";
import { exactUserReplayPayload, preciseRetryEligible } from "../lib/chat/socket";
import type { ChatCardActionsInput } from "./useChatCardActions";

export type RetryModelSwitchConfirmationTarget = {
  sourceClientMessageId?: string;
  message?: ChatMessage;
};

type RetryModelSwitchActionInput = Pick<
  ChatCardActionsInput,
  "activeId" | "demo" | "sockRef" | "send"
> & {
  agentId: string;
  target?: RetryModelSwitchConfirmationTarget;
  retrySend: (msg: ChatMessage) => Promise<void>;
  continueInterrupted: (error: ChatMessage) => Promise<void>;
  loadExactOrToast: ChatCardActionsInput["loadExactUserMessage"];
};

function isErrorRow(row: ChatMessage): boolean {
  return (
    (row.role === "assistant" || (row.role === "system" && row._turnStatusRecord === true)) &&
    Boolean(row._errorCode)
  );
}

function resolveRootUserRow(
  rows: readonly ChatMessage[],
  clientMessageId: string | undefined,
): ChatMessage | undefined {
  if (!clientMessageId) return undefined;
  let current = rows.find((row) => row.role === "user" && row.id === clientMessageId);
  const visited = new Set<string>();
  while (current?._recoveryOfClientMessageId && !visited.has(current.id)) {
    visited.add(current.id);
    const parent = rows.find(
      (row) => row.role === "user" && row.id === current!._recoveryOfClientMessageId,
    );
    if (!parent) break;
    current = parent;
  }
  return current;
}

function findLatestMatch(
  rows: readonly ChatMessage[],
  predicate: (row: ChatMessage) => boolean,
): ChatMessage | undefined {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (row && predicate(row)) return row;
  }
  return undefined;
}

function resolveRetryTargets(
  rows: readonly ChatMessage[],
  target: RetryModelSwitchConfirmationTarget | undefined,
): { userRow?: ChatMessage; errorRow?: ChatMessage } {
  if (target?.message) {
    if (target.message.role === "user") {
      const userRow = resolveRootUserRow(rows, target.message.id) ?? target.message;
      const errorRow = findLatestMatch(
        rows,
        (row) => isErrorRow(row) && row._clientMessageId === userRow.id,
      );
      return { userRow, errorRow };
    }
    const sourceId = target.sourceClientMessageId ?? target.message._clientMessageId;
    return {
      userRow: resolveRootUserRow(rows, sourceId),
      errorRow: target.message,
    };
  }

  if (target?.sourceClientMessageId) {
    const sourceId = target.sourceClientMessageId;
    const userRow = resolveRootUserRow(rows, sourceId);
    const errorRow = findLatestMatch(
      rows,
      (row) =>
        isErrorRow(row) &&
        (row._clientMessageId === sourceId || (Boolean(userRow) && row._clientMessageId === userRow!.id)),
    );
    return { userRow, errorRow };
  }

  const switchFailedUser = findLatestMatch(
    rows,
    (row) =>
      row.role === "user" &&
      row.status === "error" &&
      isModelSwitchConfirmationReason(row._errorCode),
  );
  if (switchFailedUser) {
    const userRow = resolveRootUserRow(rows, switchFailedUser.id) ?? switchFailedUser;
    return { userRow };
  }

  const switchErrorRow = findLatestMatch(
    rows,
    (row) =>
      isErrorRow(row) &&
      (isModelSwitchConfirmationReason(row._recoverySkippedReason) ||
        isModelSwitchConfirmationReason(row._errorCode) ||
        isModelSwitchConfirmationNotice({
          text: row._recoverySkippedNotice,
          reason: row._recoverySkippedReason,
        })),
  );
  if (switchErrorRow) {
    return {
      userRow: resolveRootUserRow(rows, switchErrorRow._clientMessageId),
      errorRow: switchErrorRow,
    };
  }

  const failedUser = findLatestMatch(rows, (row) => row.role === "user" && row.status === "error");
  if (failedUser) {
    return { userRow: resolveRootUserRow(rows, failedUser.id) ?? failedUser };
  }

  const lastError = findLatestMatch(rows, isErrorRow);
  if (lastError) {
    return {
      userRow: resolveRootUserRow(rows, lastError._clientMessageId),
      errorRow: lastError,
    };
  }

  const lastUser = findLatestMatch(
    rows,
    (row) => row.role === "user" && !isRecoveryControlUserTurn(row),
  );
  return { userRow: lastUser };
}

/**
 * Unified interactive retry/continue entry for MODEL_SWITCH_CONFIRMATION_REQUIRED
 * (and MODEL_SWITCH_QUOTE_CHANGED / MODEL_SWITCH_REQUEST_ID_REQUIRED).
 * Every branch routes through an interactive `authorizeSwitch` path so the
 * fee confirmation modal always opens before dispatch.
 */
export async function retryModelSwitchConfirmationAction(
  input: RetryModelSwitchActionInput,
): Promise<void> {
  const { activeId, demo, sockRef, send, agentId, target, retrySend, continueInterrupted, loadExactOrToast } =
    input;
  if (demo || !activeId) return;
  const sock = sockRef.current;
  if (!sock) return;
  const rows = sock.getMessages(activeId);
  const { userRow, errorRow } = resolveRetryTargets(rows, target);

  const isDirectUserRefusal =
    Boolean(userRow && userRow.status === "error") &&
    (isModelSwitchConfirmationReason(userRow?._errorCode) ||
      !errorRow ||
      isModelSwitchConfirmationReason(errorRow._errorCode));

  if (isDirectUserRefusal && userRow) {
    if (preciseRetryEligible(userRow)) {
      await retrySend(userRow);
      return;
    }
    const exact = await loadExactOrToast(userRow);
    if (!exact) return;
    if (exact._routing?.effortLevel === "persistent") {
      // One-turn persistent effort lives on the deferred routing snapshot. Only
      // exact retry preserves it; generic composer send uses saved preferences.
      await retrySend(userRow);
      return;
    }
    const replay = exactUserReplayPayload(exact);
    await send(replay.text, replay.media, replay.imageEdit, replay.displayText, replay.replyTo, {
      sessionId: activeId,
    });
    return;
  }

  if (errorRow && manualTaskContinuationSource(rows, errorRow)) {
    await continueInterrupted(errorRow);
    return;
  }

  if (!userRow) return;
  if (userRow.status === "error" && preciseRetryEligible(userRow)) {
    await retrySend(userRow);
    return;
  }

  const exact = await loadExactOrToast(userRow);
  if (!exact) return;
  const replay = exactUserReplayPayload(exact);
  const text = taskContinuationPrompt(replay.text);
  const routing = exact._routing;
  const selectedModel = sock.getSession?.(activeId)?._selectedModelId;
  if (routing) {
    await sock.send({
      sessId: activeId,
      agentId,
      text,
      media: replay.media,
      displayText: "继续",
      model: selectedModel || routing.model,
      teamMode: routing.teamMode,
      ...(routing.swarmMode ? { swarmMode: true } : {}),
      ...(routing.swarmAllowCrossFamily === true ? { swarmAllowCrossFamily: true } : {}),
      ...replayEffort(routing),
      collabMode: routing.collabMode,
      advisorModel: routing.advisorModel,
      collabConfigVersion: routing.collabConfigVersion,
      contextTier: routing.contextTier,
      serviceTier: routing.serviceTier,
    });
    return;
  }
  await send(text, replay.media, undefined, "继续", undefined, { sessionId: activeId });
}

export function retryQuickAskModelSwitchConfirmation(input: {
  rows: readonly ChatMessage[];
  target?: RetryModelSwitchConfirmationTarget;
  onRetryMessage: (msgId: string) => void;
  onFallbackContinue: () => void;
}): void {
  const { rows, target, onRetryMessage, onFallbackContinue } = input;
  const targetId =
    target?.message?.role === "user"
      ? target.message.id
      : (target?.sourceClientMessageId ?? target?.message?._clientMessageId);
  const failedUser =
    (targetId
      ? rows.find((x) => x.role === "user" && x.id === targetId && x.status === "error")
      : undefined) ??
    [...rows].reverse().find((x) => x.role === "user" && x.status === "error");
  if (failedUser) {
    onRetryMessage(failedUser.id);
    return;
  }
  onFallbackContinue();
}

import type { ResolvedTurnErrorCard } from "@openclaude/client-core/chat/turnErrorCardResolver";
import { parseIdleRecoveryPending } from "@openclaude/protocol/idleRecoveryError";
import type { ChatMessage } from "../../lib/chat/model";
import { isUnstartedSystemCallback } from "../../lib/chat/pure";
import { Button } from "../ui/Button";

/** Live assistant errors and hydrated dispatch records describe the same refusal.
 * Keep the original record, but don't offer the user a retry for a background job. */
export function renderDeferredTurnStatus(
  msg: ChatMessage,
  resolved: ResolvedTurnErrorCard,
  currentTurn: boolean,
  onContinue?: () => void,
) {
  if (resolved.kind !== "card" || resolved.bodyText) return null;
  if (isUnstartedSystemCallback(msg)) {
    return <p role="status" className="py-1.5 text-center text-meta text-muted">后台跟进未完成</p>;
  }
  if (msg._dispatchOutcome && msg._dispatchOutcome !== "not_accepted") return null;
  const idle = parseIdleRecoveryPending(msg._errorCode);
  if (!resolved.presented || (!idle && resolved.presented.code !== "session_compact_in_progress")) return null;
  // A past refusal is not evidence that the conversation is still being
  // prepared. An idle recovery with an unconfirmed stop must not retry now.
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-2 py-1.5 text-body text-muted">
      <span>{currentTurn ? resolved.presented.message : "当时对话正在整理，这条消息未处理。"}</span>
      {currentTurn && !idle && onContinue && (
        <Button variant="link" size="sm" onClick={onContinue}>继续</Button>
      )}
    </div>
  );
}

import type { ChatMessage } from "../../lib/chat/model";
import { isSilentTurnErrorCode } from "../../lib/chat/pure";

function reconcilePair(
  result: ChatMessage[],
  index: number,
  tail: ChatMessage,
  show: boolean,
): ChatMessage {
  const segment = result[index]!;
  if (
    (segment._turnTapeId && segment._turnTapeId !== tail._turnTapeId) ||
    (segment._turnKey && segment._turnKey !== tail._turnKey)
  ) return tail;

  // Even a held/superseded terminal must not leak a stale card through the
  // text. Leave the settlement in place if the actual terminal is hidden.
  const snapshot = segment._errorCardSnapshot;
  if (snapshot?.disposition === "card") {
    result[index] = { ...segment, _errorCardSnapshot: undefined };
    if (show && !tail._errorCardSnapshot) tail = { ...tail, _errorCardSnapshot: snapshot };
  }
  if (!show || tail._errorCardSnapshot?.disposition === "silent") return tail;

  // Both rows receive waiver evidence for correct tone. Only the error row
  // needs to display it. Move the waived amount with the badge in the view,
  // never exposing it as a charge. Paid credits and per-call data stay put.
  const sharedWaiver = segment.usage?.waived && tail.usage?.waived;
  if (!sharedWaiver && snapshot?.disposition !== "card") return tail;
  const { traceId, waived, costCredits, ...rest } = segment.usage ?? {};
  const settlement = sharedWaiver ? { waived, costCredits } : {};
  result[index] = {
    ...result[index]!,
    usage: sharedWaiver ? rest : { ...rest, waived, costCredits },
  };
  return { ...tail, usage: { traceId, ...settlement, ...tail.usage } };
}

/**
 * Phase A fallback uses the last segment id. After trailing work Phase B
 * emits a separate error: a frozen card can follow both the segment id and
 * the terminal's client id. Match the exact attempt, not the recovery root.
 */
export function projectDetachedTerminals(
  messages: readonly ChatMessage[],
  visible: (message: ChatMessage) => boolean,
): ChatMessage[] {
  const result: ChatMessage[] = [];
  const segments = new Map<string, number>();
  for (let row of messages) {
    const show = visible(row);
    const owner = row._clientMessageId;
    if (row.role === "user") segments.clear();
    if (row.role === "assistant" && owner && !row._turnStatusRecord && !row._payloadDeferred) {
      if (
        show && !row._errorCode && !row._userError &&
        (row._errorCardSnapshot?.disposition === "card" || row.usage?.waived)
      ) {
        segments.set(owner, result.length);
      } else if (row._errorCode && !row.text && row._turnTapeComplete && !isSilentTurnErrorCode(row._errorCode)) {
        const index = segments.get(owner);
        if (index !== undefined) row = reconcilePair(result, index, row, show);
        segments.delete(owner);
      }
    }
    if (show) result.push(row);
  }
  return result;
}

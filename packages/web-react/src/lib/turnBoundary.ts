/**
 * 当前活跃段的起始下标（最后一条 user 消息的下一条；无 user 消息 → 0）。
 *
 * 下沉至 F1（web-lib）供 `lib/implicitFeedback.ts`（F1）与 `lib/chat/turnSegment.ts`（F2）
 * 共用，避免 F1 → F2/F4 向上依赖，并保持「user 消息开启新轮」的单一权威判定。
 */
export function currentTurnStartIndex(messages: readonly { role?: string }[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") return i + 1;
  }
  return 0;
}

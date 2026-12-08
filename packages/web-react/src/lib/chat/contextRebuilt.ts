import type { ContextRebuiltWire } from "./frames";
import type { ChatMessage, ChatSession } from "./model";
import { contextRebuiltNotice } from "./pure";

const CONTEXT_REBUILT_TEXT_RE =
  /^(?:换了模型引擎，已用最近|原会话没能直接续上，已用最近|已重新加载会话上下文)/;

/** Single source of truth for identifying `sys.context_rebuilt` timeline divider rows. */
export function contextRebuiltDividerLabel(
  msg: Pick<ChatMessage, "id" | "role" | "text"> | null | undefined,
): string | null {
  if (!msg || msg.role !== "system") return null;
  const text = msg.text ?? "";
  const isRebuilt =
    (typeof msg.id === "string" && msg.id.startsWith("sys-ctxrebuild-")) ||
    CONTEXT_REBUILT_TEXT_RE.test(text);
  if (!isRebuilt) return null;
  return text.includes("换了模型引擎") ? "已切换模型，保留近期对话" : "已衔接近期对话，可继续交流";
}

export function isContextRebuiltMessage(
  msg: Pick<ChatMessage, "id" | "role" | "text"> | null | undefined,
): boolean {
  return contextRebuiltDividerLabel(msg) !== null;
}

/** Extract the reconstructed message count from a context-rebuilt notice text, if present. */
export function contextRebuiltMessageCount(
  msg: Pick<ChatMessage, "text"> | null | undefined,
): number | undefined {
  const match = /最近\s*(\d+)\s*条/.exec(msg?.text ?? "");
  if (!match) return undefined;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * `sys.context_rebuilt` → 时间线上的一条系统提示(W3)。
 *
 * 去重按 `noticeId`:同一段重建(同一次换引擎、同一次原生续接失败)不管重连重放几次、同一回合里
 * 发几帧,只提示一次。旧服务没有 noticeId,退回原来的 frameSeq / ts。已经提示过返回 null。
 * 行 id 前缀不变(`sys-ctxrebuild-`),持久化和 server-wins 合并仍按 client-owned system 行保留。
 */
export function contextRebuiltRow(
  sess: Pick<ChatSession, "id" | "messages">,
  frame: ContextRebuiltWire,
  now: () => number = Date.now,
): { id: string; text: string } | null {
  const identity =
    typeof frame.noticeId === "string" && frame.noticeId
      ? `n${frame.noticeId}`
      : typeof frame.frameSeq === "number" && Number.isFinite(frame.frameSeq)
        ? `f${frame.frameSeq}`
        : typeof frame.ts === "number" && Number.isFinite(frame.ts)
          ? `t${frame.ts}`
          : `x${now()}`;
  const id = `sys-ctxrebuild-${sess.id}-${identity}`;
  if (sess.messages.some((m) => m.id === id)) return null;
  const count =
    typeof frame.messageCount === "number" && Number.isFinite(frame.messageCount) && frame.messageCount > 0
      ? Math.floor(frame.messageCount)
      : sess.messages.length;
  return { id, text: contextRebuiltNotice(count, frame.reason) };
}

import type { ChatMessage } from "./chat/model";

/** 允许进入前端消息流与教程快照的合法 ChatMessage 角色白名单（F1 共享校验）。 */
export const VALID_CHAT_MESSAGE_ROLES: ReadonlySet<ChatMessage["role"]> = new Set([
  "user",
  "assistant",
  "thinking",
  "tool",
  "agent-group",
  "plan",
  "goal",
  "permission",
  "delegate-progress",
  "runtime-event",
  "system",
]);

/** 判断未知 JSON 行是否具备最小可渲染 ChatMessage 结构（id / role / 有限 ts）。 */
export function isRenderableChatMessage(value: unknown): value is ChatMessage {
  if (!value || typeof value !== "object") return false;
  const message = value as Partial<ChatMessage>;
  return (
    typeof message.id === "string" &&
    message.id.length > 0 &&
    typeof message.role === "string" &&
    VALID_CHAT_MESSAGE_ROLES.has(message.role) &&
    typeof message.ts === "number" &&
    Number.isFinite(message.ts)
  );
}

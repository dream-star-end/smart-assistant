import type { ChatMessage } from "./model";

export const EMPTY_COMPLETED_TURN_NOTICE = "本轮未能产出可见回复，已结束，可重试或继续";

export function isLegacyVisibleFallbackPlaceholder(
  message: Pick<ChatMessage, "id" | "role" | "text"> | null | undefined,
): boolean {
  if (
    !message ||
    message.role !== "assistant" ||
    typeof message.id !== "string" ||
    !message.id.startsWith("visible-fallback:")
  ) {
    return false;
  }
  const trimmed = (message.text ?? "").trim();
  return (
    trimmed === "turn interrupted (visible fallback)" ||
    trimmed === "turn completed (visible fallback)"
  );
}

export function isSyntheticEmptyTurnNotice(
  message:
    | Pick<ChatMessage, "role" | "text" | "_errorCode" | "_emptyTurn" | "_turnStatusRecord" | "_userError">
    | null
    | undefined,
): boolean {
  if (
    !message ||
    message.role !== "assistant" ||
    !!message._errorCode ||
    message._turnStatusRecord === true ||
    !!message._userError
  ) {
    return false;
  }
  return message._emptyTurn === true || (message.text ?? "").trim() === EMPTY_COMPLETED_TURN_NOTICE;
}

export function canRenderPrimaryAssistantMarkdown(
  msg: Pick<ChatMessage, "text" | "_emptyTurn">,
  hasError: boolean,
  isSyntheticEmptyNotice: boolean,
  hasStandaloneError: boolean,
): msg is Pick<ChatMessage, "text" | "_emptyTurn"> & { text: string } {
  return Boolean(
    msg.text && !hasError && !isSyntheticEmptyNotice && !hasStandaloneError && !msg._emptyTurn,
  );
}

export function normalizeLegacyVisibleFallback(message: ChatMessage): ChatMessage {
  if (
    message.role !== "assistant" ||
    typeof message.id !== "string" ||
    !message.id.startsWith("visible-fallback:")
  ) {
    return message;
  }
  const trimmed = (message.text ?? "").trim();
  if (trimmed === "turn interrupted (visible fallback)") {
    return { ...message, text: "", _errorCode: message._errorCode || "TURN_LIMIT" };
  }
  if (trimmed === "turn completed (visible fallback)") {
    return { ...message, text: EMPTY_COMPLETED_TURN_NOTICE };
  }
  return message;
}

const VALID_ROLES: ReadonlySet<ChatMessage["role"]> = new Set([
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

function stableCorruptId(sessionId: string | undefined, index: number, raw: unknown): string {
  const candidate = raw && typeof raw === "object" && typeof (raw as { id?: unknown }).id === "string"
    ? (raw as { id: string }).id
    : "";
  const ts = raw && typeof raw === "object" && typeof (raw as { ts?: unknown }).ts === "number"
    ? String((raw as { ts: number }).ts)
    : "0";
  const basis = candidate.length > 0 ? candidate : `idx:${index}:ts:${ts}`;
  return `corrupt:${sessionId ?? "unknown"}:${basis}`;
}

function asCorruptPlaceholder(
  sessionId: string | undefined,
  index: number,
  raw: unknown,
  reason: "missing-id" | "malformed",
): ChatMessage {
  const ts = raw && typeof raw === "object" && typeof (raw as { ts?: unknown }).ts === "number"
    && Number.isFinite((raw as { ts: number }).ts)
    ? (raw as { ts: number }).ts
    : 0;
  return {
    id: stableCorruptId(sessionId, index, raw),
    role: "system",
    text: "该条内容暂时无法显示",
    ts,
    _source: "server",
    _corruptPlaceholder: true,
    _corruptReason: reason,
  } as ChatMessage;
}

export function isRenderableChatMessage(value: unknown): value is ChatMessage {
  if (!value || typeof value !== "object") return false;
  const message = value as Partial<ChatMessage>;
  return typeof message.id === "string"
    && message.id.length > 0
    && typeof message.role === "string"
    && VALID_ROLES.has(message.role)
    && typeof message.ts === "number"
    && Number.isFinite(message.ts);
}

function isPlanStep(value: unknown): value is { step: string; status: string } {
  return !!value
    && typeof value === "object"
    && !Array.isArray(value)
    && typeof (value as { step?: unknown }).step === "string"
    && typeof (value as { status?: unknown }).status === "string";
}

function nestedFieldsRenderable(message: ChatMessage): boolean {
  switch (message.role) {
    case "plan":
      return message.steps === undefined || (Array.isArray(message.steps) && message.steps.every(isPlanStep));
    case "delegate-progress":
      return message.entries === undefined
        || (Array.isArray(message.entries) && message.entries.every((entry) => !!entry && typeof entry === "object"));
    case "agent-group":
      return message.childBlocks === undefined
        || (Array.isArray(message.childBlocks)
          && message.childBlocks.every((block) => !!block && typeof block === "object"));
    default:
      return true;
  }
}

/** Normalize one history/socket batch before filter/aggregate/signature work.
 * Bad items become stable-id error placeholders so neighbors still render. */
export function sanitizeChatMessages(
  messages: unknown,
  sessionId?: string,
): ChatMessage[] {
  if (!Array.isArray(messages)) return [];
  return messages.map((raw, index) => {
    if (isRenderableChatMessage(raw)) {
      if (!nestedFieldsRenderable(raw)) {
        return asCorruptPlaceholder(sessionId, index, raw, "malformed");
      }
      return normalizeLegacyVisibleFallback(raw);
    }
    if (raw && typeof raw === "object" && typeof (raw as { id?: unknown }).id === "string"
      && ((raw as { id: string }).id.length > 0)) {
      const message = raw as ChatMessage;
      if (typeof message.role !== "string" || !VALID_ROLES.has(message.role)) {
        return asCorruptPlaceholder(sessionId, index, raw, "malformed");
      }
      if (typeof message.ts !== "number" || !Number.isFinite(message.ts)) {
        const normalized = { ...message, ts: 0 };
        if (!nestedFieldsRenderable(normalized)) {
          return asCorruptPlaceholder(sessionId, index, raw, "malformed");
        }
        return normalizeLegacyVisibleFallback(normalized);
      }
      if (!nestedFieldsRenderable(message)) {
        return asCorruptPlaceholder(sessionId, index, raw, "malformed");
      }
      return normalizeLegacyVisibleFallback(message);
    }
    const reason = raw && typeof raw === "object" && (typeof (raw as { id?: unknown }).id !== "string"
      || (raw as { id: string }).id.length === 0)
      ? "missing-id"
      : "malformed";
    return asCorruptPlaceholder(sessionId, index, raw, reason);
  });
}

import { isPersistedClientMessageId } from "@openclaude/protocol";
import { HttpError } from "../util.js";

// session id 在 client_sessions 表是 TEXT PRIMARY KEY,
// 实际格式有 UUID / web-... / nanoid 等,统一收口为字母数字 + '-_',
// 1..128 字符。bigint extractTailId 不适用。
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TAPE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

export type AdminSessionRoute =
  | { sessionId: string; kind: "detail" | "archive" | "timeline" | "turns" | "media-sign" }
  | { sessionId: string; kind: "tape-records"; tapeId: string }
  | { sessionId: string; kind: "tape-payload"; tapeId: string; recordOrdinal: number }
  | { sessionId: string; kind: "tape-recovery"; tapeId: string }
  | { sessionId: string; kind: "user-payload"; messageId: string };

export function parseAdminSessionRoute(url: URL): AdminSessionRoute {
  const tail = url.pathname.slice("/api/admin/sessions/".length);
  const parts = tail.split("/");
  const sessionId = parts[0] ?? "";
  const invalid = (): never => {
    throw new HttpError(400, "VALIDATION", "invalid session id in URL", {
      issues: [{ path: "id", message: tail }],
    });
  };
  if (!SESSION_ID_RE.test(sessionId)) invalid();
  if (parts.length === 1) return { sessionId, kind: "detail" };
  if (parts.length === 2 && parts[1] === "turns") return { sessionId, kind: "turns" };
  if (parts.length === 2 && parts[1] === "archive") return { sessionId, kind: "archive" };
  if (parts.length === 2 && parts[1] === "timeline") return { sessionId, kind: "timeline" };
  if (parts.length === 2 && parts[1] === "media-sign") return { sessionId, kind: "media-sign" };
  if (parts.length === 4 && parts[1] === "tape" && parts[3] === "records") {
    const tapeId = parts[2] ?? "";
    if (!TAPE_ID_RE.test(tapeId)) invalid();
    return { sessionId, kind: "tape-records", tapeId };
  }
  if (parts.length === 4 && parts[1] === "tape" && parts[3] === "recovery") {
    const tapeId = parts[2] ?? "";
    if (!TAPE_ID_RE.test(tapeId)) invalid();
    return { sessionId, kind: "tape-recovery", tapeId };
  }
  if (
    parts.length === 6 && parts[1] === "tape" && parts[3] === "records" &&
    parts[5] === "payload"
  ) {
    const tapeId = parts[2] ?? "";
    const ordinalRaw = parts[4] ?? "";
    const recordOrdinal = Number(ordinalRaw);
    if (
      !TAPE_ID_RE.test(tapeId) || !/^(0|[1-9][0-9]*)$/.test(ordinalRaw) ||
      !Number.isSafeInteger(recordOrdinal)
    ) invalid();
    return { sessionId, kind: "tape-payload", tapeId, recordOrdinal };
  }
  if (parts.length === 4 && parts[1] === "messages" && parts[3] === "payload") {
    let messageId = "";
    try {
      messageId = decodeURIComponent(parts[2] ?? "");
    } catch {
      invalid();
    }
    if (!isPersistedClientMessageId(messageId)) invalid();
    return { sessionId, kind: "user-payload", messageId };
  }
  return invalid();
}

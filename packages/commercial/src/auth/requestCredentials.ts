import type { IncomingMessage } from "node:http";

/**
 * 从 `Authorization: Bearer <token>` 头抽 token。
 *
 * 形态 mismatch / 空 token / 无 header → 返 "" (不 throw)。
 * 上游按"非空字符串"做有效性判定。trim 处理尾空白(curl `-H "Authorization: Bearer xxx "`)。
 */
export function getBearerToken(req: IncomingMessage): string {
  const raw = req.headers.authorization ?? "";
  const m = raw.match(/^Bearer\s+(.+)$/);
  if (!m) return "";
  return m[1]!.trim();
}

/**
 * 从 `Cookie:` 头抽 `oc_session` 的值。
 *
 * 未找到 / 空值 → 返 ""。
 * 仅做字面量提取,不验签。
 */
export function getSessionCookieToken(req: IncomingMessage): string {
  const raw = req.headers.cookie ?? "";
  if (!raw) return "";
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    if (k === "oc_session") {
      return part.slice(eq + 1);
    }
  }
  return "";
}

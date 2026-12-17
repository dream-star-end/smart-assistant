// 凭证解析 low-level helpers —— 把 "从 req 拿 token" 这件事拆成两个语义清晰
// 的函数,让上游策略层可以自由组合(bearer-first / cookie-first / 双 verify)。
//
// 不做 JWT 验签;仅字符串解析。验签由调用方走 verifyCommercialJwtSync*。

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

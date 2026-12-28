import { knownUserError } from "@openclaude/client-core/userErrorView";

export * from "@openclaude/client-core/userErrorView";

/** 仅用于错误的展示副本；原始 message/code 仍用于状态判断、诊断和恢复。 */
export function isTechnicalErrorText(value: string): boolean {
  return (
    // 只要混入诊断片段，整句回退；不截取前半句（可能是“已成功，但……”）。
    /\b(?:[a-z][a-z0-9]*_[a-z0-9_]+|[a-z]*(?:Error|Exception)|ECONN\w+|ETIMEDOUT|ENOTFOUND|EACCES|EPIPE|ENOENT|EAI_AGAIN|ERRNO|ENOSPC|OOM|CUDA|cuDNN|SQLSTATE|gpu-[a-z0-9-]+|SIG(?:TERM|KILL|ABRT|SEGV)|traceback|stack trace|unexpected token|failed to fetch|fetch failed|load failed|network request failed|internal server error|bad gateway|too many requests|service unavailable|request failed|fail-closed|stack|exit=\d+|sha=[a-f0-9]{7,})\b/i.test(value) ||
    /\b(?:invalid (?:credentials|token|api key)|sync failed|permission denied|not found|unauthorized|forbidden|connection refused|quota exceeded|out of memory|unable to|upstream|unhandled rejection|Cannot read properties|fatal:|sql syntax|internal failure)\b/i.test(value) ||
    /(?:\bHTTP(?:\/[\d.]+)?\s*[:：]?\s*|(?:请求失败|状态码|返回|status)\s*[:：=(（]?\s*)[45]\d\d\b/i.test(value) ||
    /(?:https?|wss?|file):\/\/\S|(?:^|[^a-z0-9])(?:\/(?:api|home|opt|var|usr|run|tmp|etc|root|workspace|mnt|srv|app|data|proc)\/|[a-z]:\\)|\b(?:localhost|127\.0\.0\.1):\d+|\b\w+\.[cm]?[jt]sx?:\d+:\d+\b/i.test(value) ||
    /<(!doctype|\/?[a-z][a-z0-9]*[\s>])|\{\s*"|"\s*:\s*"|\[object Object\]|\b(?:request|trace|session|dispatch|clientMessage)Id\b|[跟追]踪号|(?:错误码|请求编号|请求\s*ID)\s*[:：]/i.test(value) ||
    /\b(?:bearer\s+\S|sk-[a-z0-9_-]{8,}|eyJ[\w-]+\.[\w-]+\.|(?:token|authorization|cookie|secret|password|api[ -]?key)\s*[:=])|(?:令牌|密钥|密码)\s*[:：=]\s*\S/i.test(value)
  );
}

function displayCopy(value: unknown): string {
  if (typeof value !== "string" || value.length > 512) return "";
  const text = value.replace(/[(（][跟追]踪号\s+[^）)]+[）)]\s*$/, "").trim();
  return /[一-鿿]/.test(text) && !isTechnicalErrorText(text) ? text : "";
}

/**
 * 只接收错误字段，不过滤用户输入、回答和日志。保留有业务含义的中文校验提示；
 * 旧服务原文不可展示时，优先用随包下发的目录文案，再用操作本身的兜底。
 * 不在首屏引入整个错误目录，也不从任意异常对象拼字符串。
 */
export function userFacingError(value: unknown, fallback: string): string {
  if (typeof value === "string") return displayCopy(value) || fallback;
  if (!value || typeof value !== "object") return fallback;
  const error = value as { message?: unknown; body?: { userError?: unknown }; userError?: unknown };
  const catalog = knownUserError(error.body?.userError ?? error.userError);
  return displayCopy(error.message) || displayCopy(catalog?.message) || fallback;
}

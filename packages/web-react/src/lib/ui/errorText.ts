/** 仅用于错误的展示副本；原始 message/code 仍用于状态判断、诊断和恢复。 */
export function isTechnicalErrorText(value: string): boolean {
  return (
    // 只要混入诊断片段，整句回退；不截取前半句（可能是“已成功，但……”）。
    /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/.test(value) ||
    /\b(?:Error|Exception)\s*:|\b(?:[a-z]+(?:Error|Exception)|ECONN\w+|ETIMEDOUT|ENOTFOUND|EACCES|EPIPE|ENOENT|EAI_AGAIN|ERRNO|ENOSPC|OOM|CUDA|cuDNN|SQLSTATE|gpu-[a-z0-9-]+|SIG(?:TERM|KILL|ABRT|SEGV)|traceback|stack trace|unexpected token|failed to fetch|fetch failed|load failed|network request failed|internal server error|bad gateway|too many requests|service unavailable|request failed|fail-closed|exit=\d+|sha=[a-f0-9]{7,})\b/i.test(value) ||
    /\b(?:connection refused|connection reset|broken pipe|out of memory|upstream|unhandled rejection|Cannot (?:read|set) propert(?:y|ies)|(?:undefined|null) is not|fatal:|sql syntax|internal failure)\b/i.test(value) ||
    /(?:\bHTTP(?:\/[\d.]+)?\s*[:：]?\s*|(?:请求失败|状态码|返回|status)\s*[:：=(（]?\s*)[45]\d\d\b(?!\d|\s*(?:条|字|词|个|次|项|行|列|页|篇|张|份|件|位|名|人|天|小时|分钟|秒|毫秒|点|积分|元|块|折|倍|层|级|步|轮|批|组|套|款|种|类|[kmgt]?i?b\b|%|％))/i.test(value) ||
    /(?:wss?|file):\/\/\S|https?:\/\/(?:[^/\s@]+@|(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|[^/\s:/]+\.(?:local|internal|lan)\b))|(?:^|[^a-z0-9])(?:\/(?:home|opt|var|usr|run|tmp|etc|root|mnt|srv|proc)\/|[a-z]:\\)|\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d+|\b\w+\.[cm]?[jt]sx?:\d+:\d+\b|(?:^|[\r\n])\s*at\s+\S+\s*\(/i.test(value) ||
    /<(?:!doctype|\/?(?:html|head|body|script|style|iframe|div|span|p|pre|code|table|tr|td|th|ul|ol|li|h[1-6]|meta|link|title|form|input|br|hr|img|a)\b)|\{\s*"|"\s*:\s*"|\[object Object\]|\b(?:request|trace|session|dispatch|clientMessage)Id\b|[跟追]踪号|(?:错误码|请求编号|请求\s*ID)\s*[:：]/i.test(value) ||
    /\b(?:bearer\s+\S|sk-[a-z0-9_-]{8,}|eyJ[\w-]+\.[\w-]+\.|(?:token|authorization|cookie|secret|password|api[ -]?key)\s*[:=])|(?:令牌|密钥|密码)\s*[:：=]\s*\S/i.test(value)
  );
}

export function displayErrorText(value: unknown, fallback = ""): string {
  if (typeof value !== "string" || value.length > 512) return fallback;
  const text = value.replace(/[(（][跟追]踪号\s+[^）)]+[）)]\s*$/, "").trim();
  if (!text || /[\r\n]/.test(text)) return fallback;
  return /[\u4e00-\u9fff]/.test(text) && !isTechnicalErrorText(text) ? text : fallback;
}

/**
 * 面向开发者面板或折叠“技术详情”区的错误清洗：
 * 保留真实接口错误、状态码与可读英文诊断，仅剥离凭证、原始 HTML 页面、堆栈尾部与内部宿主机路径/节点名。
 */
export function diagnosticErrorText(value: unknown, fallback = ""): string {
  const raw =
    typeof value === "string"
      ? value
      : value && typeof value === "object" && typeof (value as { message?: unknown }).message === "string"
        ? (value as { message: string }).message
        : "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "[object Object]" || /<(!doctype|html|head|body|script)\b/i.test(trimmed)) {
    return fallback;
  }
  const withoutStack = trimmed.replace(
    /\r?\n\s*(?:at\s+\S+\s*\(|Traceback \(most recent call last\):)[\s\S]*$/i,
    "",
  );
  const redacted = withoutStack
    .replace(/\bBearer\s+\S+/gi, "Bearer [已脱敏]")
    .replace(/\bsk-[a-z0-9_-]{8,}\b/gi, "[已脱敏]")
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, "[已脱敏]")
    .replace(/\b(token|authorization|cookie|secret|password|api[ -]?key)\s*([:=])\s*\S+/gi, "$1$2[已脱敏]")
    .replace(/(令牌|密钥|密码)\s*([:：=])\s*\S+/g, "$1$2[已脱敏]")
    .replace(/\s*[(（]\s*(?:worker\s+)?gpu-[a-z0-9-]+\s*[)）]/gi, "")
    .replace(/\b(?:on\s+)?(?:worker\s+)?gpu-[a-z0-9-]+\b/gi, "")
    .replace(/(^|[\s(（:])(?:\/(?:home|opt|var|usr|run|tmp|etc|root|srv|proc)\/\S+|[a-z]:\\\S+)/gi, "$1[内部路径]")
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!redacted) return fallback;
  return redacted.length > 400 ? `${redacted.slice(0, 400)}…` : redacted;
}

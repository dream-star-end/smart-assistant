const ERROR_CODE_REASONS: Record<string, string> = {
  INSUFFICIENT_BALANCE: '账户余额不足，请充值后重试。',
  BILLING_INSUFFICIENT_BALANCE: '账户余额不足，请充值后重试。',
  ORG_WALLET_INSUFFICIENT: '账户余额不足，请充值后重试。',
  RATE_LIMITED: '当前请求过于频繁，请稍后重试。',
  UPSTREAM_RATE_LIMITED: '当前模型频率受限，请稍后重试或切换模型。',
  QUOTA_EXCEEDED: '当前模型配额已用尽，请稍后重试或切换模型。',
  MODEL_QUOTA_EXHAUSTED: '当前模型配额已用尽，请稍后重试或切换模型。',
  MODEL_UNAVAILABLE: '当前所选模型暂不可用，请切换模型后重试。',
  MODEL_NOT_ALLOWED: '当前账号暂不可使用所选模型，请切换模型后重试。',
  MODEL_DISABLED: '当前所选模型已停用，请切换模型后重试。',
  ENGINE_UNAVAILABLE: '模型服务暂时不可用，请稍后重试。',
  CONTEXT_OVERFLOW: '当前会话上下文过长，请开启新会话或精简内容后重试。',
  CONTEXT_LENGTH_EXCEEDED: '当前会话上下文过长，请开启新会话或精简内容后重试。',
  UPSTREAM_TIMEOUT: '模型响应超时，请稍后重试。',
  TIMEOUT: '任务执行超时，请稍后重试。',
  TURN_TIMEOUT: '任务执行超时，请稍后重试。',
  SERVICE_RESTART: '服务刚完成重启，请重新发送消息。',
  CONTAINER_RESTART: '工作区刚完成重启，请重新发送消息。',
  USER_CANCELLED: '任务已取消。',
  PERMISSION_DENIED: '该操作需要更高权限或已在策略中拦截。',
  POLICY_BLOCKED: '该操作被安全策略拦截。',
}

const UNSAFE_MESSAGE_RE =
  /\/(?:home|opt|var|etc|usr|tmp)\/|https?:\/\/|127\.0\.0\.1|localhost|SELECT\s|INSERT\s|UPDATE\s|DELETE\s|\b(?:Bearer|sk-|token=|secret|password|apikey|api_key)\b|^\s*at\s+\S+|\bError:/iu

function cleanUserMessage(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return
  const stripped = raw
    .replace(/^\s*\[error\]\s*/i, '')
    .replace(/\p{Cf}/gu, '')
    .trim()
  if (!stripped || stripped.length > 120 || /[\r\n]/.test(stripped)) return
  if (!/[\u4e00-\u9fff]/.test(stripped)) return
  if (UNSAFE_MESSAGE_RE.test(stripped)) return
  return stripped
}

export function formatChatErrorReason(code?: unknown, message?: unknown): string | undefined {
  if (typeof code === 'string') {
    const mapped = ERROR_CODE_REASONS[code.trim().toUpperCase()]
    if (mapped) return mapped
  }
  return cleanUserMessage(message)
}

import type { ClassifiedErrorCode } from '../execEnv/errorClassify.js'

/** Shared ordered request-boundary rules. A payload-size or observation
 * failure always takes precedence over a catalog-change marker inside it. */
export const REQUEST_FAILURE_RULES = [
  {
    re: /\bANTIGRAVITY_START_OBSERVATION_FAILED\b|\btimeout waiting for cascade to start running\b/i,
    code: 'antigravity_start_observation_failed',
    message: '执行进度同步失败，本轮可能已有操作完成，已停止自动重试。请先核对执行结果，再决定是否继续。',
  },
  {
    re: /BODY_FIELD_TOO_LARGE|PAYLOAD_TOO_LARGE|BOX_CONTEXT_TOO_LARGE|\bRequest too large\b|本轮资料未能完整处理|这轮资料暂时无法完整处理/i,
    code: 'request_too_large',
    message: '本轮资料未能完整处理，文件和对话均已保留。',
  },
  {
    // Match both structured JSON `"code":"MODEL_CONFIG_CHANGED_RETRY_TURN"` and
    // CCB-unwrapped plain-text 409 diagnostics (e.g.
    // `API Error: 409 model configuration changed, please retry in a new turn`).
    re: /(?:"code"\s*:\s*"MODEL_CONFIG_CHANGED_RETRY_TURN")|(?:\\"code\\"\s*:\s*\\"MODEL_CONFIG_CHANGED_RETRY_TURN\\")|(?:\b409\b[^\n]{0,120}(?:\bMODEL_CONFIG_CHANGED_RETRY_TURN\b|model configuration changed,\s*please (?:retry in a new turn|resend)\b))/i,
    code: 'model_config_changed_retry_turn',
    message: '模型配置已更新，请重发',
  },
] as const satisfies readonly {
  readonly re: RegExp
  readonly code: Exclude<ClassifiedErrorCode, 'unknown'>
  readonly message: string
}[]

export function requestFailureCode(text: string) {
  return REQUEST_FAILURE_RULES.find(rule => rule.re.test(text))?.code
}

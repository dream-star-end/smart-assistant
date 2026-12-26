/**
 * 只有 Web 对话会话(`agent:<aid>:webchat:...`)注入 Intelligent UI 协议:
 * 微信 / QQ / cron / 委派 / 子 agent / webhook / openai 兼容通道的输出不经 web 渲染器,
 * 注入后用户会在那些通道里收到原始 JSON。
 */
export function isWebchatSessionKey(sessionKey: string | undefined): boolean {
  if (!sessionKey) return false
  const parts = sessionKey.split(':')
  return parts[0] === 'agent' && parts[2] === 'webchat'
}

/** Only these session outputs are rendered by the web IUI renderer. Routing stays unchanged. */
export function isWebRenderedIuiSessionKey(sessionKey: string | undefined): boolean {
  return isWebchatSessionKey(sessionKey) || /^agent:[^:]+:taskboard:[^:]+:[^:]+:[^:]+$/.test(sessionKey ?? '')
}

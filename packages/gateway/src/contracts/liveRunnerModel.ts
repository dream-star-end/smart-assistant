import type { LiveRunnerSessionView } from '../gatewayTypes.js'

/** 无票 inbound 沿用会话模型失败:session 正在 getOrCreate 替换/关闭。 */
export const TICKETLESS_LIVE_SESSION_REPLACING_REASON = 'session_replacing'

/**
 * 从内存中的存活 runner 读当前实际在跑的 model。
 * 优先 runner.model(进程正在用的),其次 session.model。
 * **不读** client_sessions.model_id(那只是 UI 恢复提示,不是执行权威)。
 * 命中正在替换/关闭 → undefined(等价冷启动,走原阶梯)。
 */
export function readLiveRunnerModel(
  session: LiveRunnerSessionView | undefined | null,
): string | undefined {
  if (!session) return undefined
  if (liveSessionReuseSkipReason(session) !== undefined) return undefined
  return peekLiveRunnerModel(session)
}

export function peekLiveRunnerModel(session: LiveRunnerSessionView): string | undefined {
  const runnerModel = session.runner?.model
  if (typeof runnerModel === 'string' && runnerModel !== '') return runnerModel
  const sessionModel = session.model
  if (typeof sessionModel === 'string' && sessionModel !== '') return sessionModel
  return undefined
}

/** session 正在替换/关闭 → 不得沿用其 model。 */
export function liveSessionReuseSkipReason(
  session: LiveRunnerSessionView | undefined | null,
): string | undefined {
  if (session?._replacing === true) return TICKETLESS_LIVE_SESSION_REPLACING_REASON
  return undefined
}

// Main process only. No WebContents, chat history, owner token or native handle enters the prompt.
import { validateProfileOrigin } from '../security-policy.mjs'
const path = '/api/desktop/pilot/decision'
export const pilotModel = 'gpt-6.3-astra'
export const problem = message => Object.assign(new Error('PILOT_ACTION'), { userMessage: message })
const errors = {
  401: '请重新登录从简', 402: '当前额度不足，已暂停', 403: '当前账号无 Astra 使用权限',
  404: '当前服务器未开放通用代理，可关闭通用模式使用本机指令',
  409: '重复请求已拦截，请先核对界面', 413: '观察范围太大，请缩小窗口后重试',
  429: '已达本次操作或服务额度，先检查已完成的步骤',
  503: 'Astra Low 暂不可用，未切换其他模型', 504: '本次规划超时，已暂停',
}
export function createDecisionClient({ getAuth, fetchImpl = globalThis.fetch }) {
  let current = null
  return async (frame, signal) => {
    signal.throwIfAborted()
    const auth = await getAuth()
    signal.throwIfAborted()
    const origin = validateProfileOrigin(auth?.origin)
    if (!origin || !auth?.accessToken) throw problem(errors[401])
    const request = async payload => {
      let response
      try {
        response = await fetchImpl(origin + path, {
          method: payload ? 'POST' : 'GET', redirect: 'error', cache: 'no-store',
          signal: AbortSignal.any([signal, AbortSignal.timeout(32000)]),
          headers: { authorization: 'Bearer ' + auth.accessToken, 'content-type': 'application/json' },
          ...(payload ? { body: JSON.stringify(payload) } : {}),
        })
      } catch { signal.throwIfAborted(); throw problem('决策连接中断，没有重放操作') }
      if (!response.ok) throw problem(errors[response.status] ?? '无法取得有效的操作建议，已暂停')
      const data = await response.json().catch(() => null)
      signal.throwIfAborted()
      if (data?.v !== 1 || data.model !== pilotModel || data.effort !== 'low') throw problem('桌面协议或模型不匹配')
      return data
    }
    if (current !== frame.task) {
      const caps = await request(null)
      if (caps.vision !== true || !Number.isInteger(caps.maxDecisions) || caps.maxDecisions < frame.seq) throw problem('服务端能力不完整')
      signal.throwIfAborted()
      current = frame.task
    }
    const result = await request(frame)
    if (['task', 'rev', 'seq', 'frame'].some(k => result[k] !== frame[k])) throw problem('已忽略过期的操作建议')
    const u = result.usage
    if (!u || ['input','output','reasoning','cached'].some(k => !Number.isSafeInteger(u[k]) || u[k] < 0)
      || u.cached > u.input || u.reasoning > u.output) throw problem('服务未返回准确用量，已停止')
    return result
  }
}

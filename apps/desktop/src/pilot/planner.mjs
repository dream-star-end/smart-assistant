// Main-process V5 quick-ask transport. Uses the user's normal metered model
// routing, never developer credentials. A plan is NOT a permission response.
// No workspaces, live screenshots, control handles or model keys cross IPC.
import { createHash, randomUUID } from 'node:crypto'
import { pilotLimit } from './limits.mjs'
import { validateProfileOrigin } from '../security-policy.mjs'
import { PilotPlannerError, preparePilotQuestion } from './plannerProtocol.mjs'

const LOGIN = '请先登录从简再使用智能规划'
const UNAVAILABLE = '桌面助手暂时无法连接，请稍后再试'
const TURN_FAILED = '桌面助手操作建议未完成，请稍后再试'
// limit-registered: desktop.pilot.planner.answer_chars
const MAX_ANSWER = pilotLimit('desktop.pilot.planner.answer_chars')
const BEFORE_SEND = Symbol('not-sent')
const aborted = () => new DOMException('已停止', 'AbortError')

async function request(fetchImpl, origin, accessToken, signal, path, body) {
  signal.throwIfAborted()
  const response = await fetchImpl(origin + path, {
    method: body ? 'PUT' : 'GET', signal, redirect: 'error',
    headers: { authorization: 'Bearer ' + accessToken, accept: 'application/json', 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  if (!response.ok) throw new PilotPlannerError(response.status === 401 ? LOGIN : UNAVAILABLE)
  return response.json()
}

function ask({ WebSocketImpl, origin, accessToken, frame, signal }) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    let answer = ''
    let settled = false
    let submitted = false
    const url = new URL('/ws/user-chat-bridge', origin)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocketImpl(url.href, ['bearer', accessToken])
    const cancel = () => finish(signal.reason)
    function finish(error, stop = true) {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', cancel)
      if (error && stop && submitted && socket.readyState === 1) {
        const { channel, agentId, peer, clientMessageId } = frame
        try {
          socket.send(JSON.stringify({
            type: 'inbound.control.stop', controlId: randomUUID(), channel, agentId, peer, clientMessageId,
          }))
        } catch { /* A disconnected turn is not replayed. */ }
      }
      try { socket.close() } catch { /* Transport already closed. */ }
      if (error) reject(error)
      else resolve(answer)
    }
    const closed = () => finish(submitted ? new PilotPlannerError(TURN_FAILED) : BEFORE_SEND, false)
    socket.onclose = closed
    socket.onerror = closed
    signal.addEventListener('abort', cancel, { once: true })
    socket.onopen = () => {
      if (settled || submitted) return
      submitted = true
      try { socket.send(JSON.stringify(frame)) } catch { closed() }
    }
    socket.onmessage = event => {
      if (settled || typeof event.data !== 'string') return
      let data
      try { data = JSON.parse(event.data) } catch { return }
      if (!data || (data.peer && data.peer.id !== frame.peer.id) ||
          (data.clientMessageId && data.clientMessageId !== frame.clientMessageId)) return
      if (['error', 'outbound.error', 'outbound.turn_error'].includes(data.type)) {
        const reason = data.code === 'UNAUTHORIZED' ? LOGIN : data.code === 'UNAUTHORIZED_MODEL'
          ? '当前模型不可用，请在从简设置中检查默认模型' : TURN_FAILED
        return finish(new PilotPlannerError(reason), false)
      }
      if (data.peer?.id !== frame.peer.id) return
      if (data.type === 'outbound.permission_request') {
        return finish(new PilotPlannerError('此任务需要额外工具，请在从简会话中继续'))
      }
      if (data.type !== 'outbound.message' || data.clientMessageId !== frame.clientMessageId) return
      if (data.error || data.meta?.interrupted || data.meta?.errorCode) return finish(new PilotPlannerError(TURN_FAILED))
      if (data.meta?.reconcile === 'turn_completed' && data.meta?.reconcileSource === 'tape_commit') return
      if (data.meta?.reconcile) return finish(new PilotPlannerError(TURN_FAILED))
      const blocks = Array.isArray(data.blocks) ? data.blocks : []
      if (blocks.some(b => b?.kind === 'tool_use' || b?.kind === 'tool_result')) {
        return finish(new PilotPlannerError('未获取到有效的界面操作建议，请换种说法重试'))
      }
      if (blocks.length) {
        for (const b of blocks) {
          if (b?.kind === 'text' && !b.parentToolUseId && typeof b.text === 'string') answer += b.text
        }
      } else if (typeof data.text === 'string') answer += data.text
      if (answer.length > MAX_ANSWER) return finish(new PilotPlannerError(TURN_FAILED))
      if (data.isFinal === true) finish()
    }
  })
}

export function createPilotPlanner({
  getAuth, WebSocketImpl = globalThis.WebSocket, fetchImpl = globalThis.fetch, timeoutMs = 45_000,
}) {
  // One hidden lane per live Pilot, credential scope and selected model. On
  // interruption retire it instead of attaching a new question to a busy turn.
  let lane
  let active
  return async function plan(input) {
    const question = preparePilotQuestion(input)
    input.signal?.throwIfAborted()
    if (active) {
      lane = undefined
      active.abort(aborted())
    }
    const run = new AbortController()
    active = run
    const signal = run.signal
    const abort = () => run.abort(aborted())
    input.signal?.addEventListener('abort', abort, { once: true })
    const timeout = setTimeout(() => run.abort(new PilotPlannerError('智能规划超时，请再试一次')), timeoutMs)
    const interrupted = new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    const execute = async () => {
      const auth = await getAuth()
      signal.throwIfAborted()
      const origin = validateProfileOrigin(auth?.origin)
      const accessToken = auth?.accessToken
      if (!origin || typeof accessToken !== 'string' || !accessToken.trim()) throw new PilotPlannerError(LOGIN)
      let model = auth.model
      if (!model) {
        const prefs = await request(fetchImpl, origin, accessToken, signal, '/api/me/preferences')
        model = (prefs?.prefs ?? prefs)?.default_model
      }
      signal.throwIfAborted()
      if (model && (typeof model !== 'string' || !/^[A-Za-z0-9._:-]{1,120}$/.test(model))) {
        throw new PilotPlannerError('默认模型设置无效，请在从简设置中重新选择')
      }
      const scope = createHash('sha256').update(JSON.stringify([origin, accessToken, model])).digest('hex')
      if (lane?.scope !== scope) {
        const id = 'webqa_pilot_' + randomUUID().replaceAll('-', '')
        const result = await request(fetchImpl, origin, accessToken, signal, '/api/sessions/' + id, {
          title: '[快问] 从简桌面助手',
          agentId: 'main',
          hidden: true,
          ephemeral: true,
          ...(model ? { modelId: model } : {}),
        })
        signal.throwIfAborted()
        if (result?.ok !== true || result.applied === false) throw new PilotPlannerError(UNAVAILABLE)
        lane = { id, scope }
      }
      const clientMessageId = 'm-pilot-' + randomUUID()
      const frame = {
        type: 'inbound.message', channel: 'webchat', peer: { id: lane.id, kind: 'dm' },
        agentId: 'main', ...(model ? { model } : {}), ts: Date.now(), clientMessageId,
        idempotencyKey: 'web:' + clientMessageId,
        content: { text: question.prompt, displayText: question.displayText },
      }
      const send = () => ask({ WebSocketImpl, origin, accessToken, frame, signal })
      const answer = await send().catch(error => {
        // Only an unsuccessful handshake is safe to retry: resending a
        // delivered turn could bill twice and apply a stale proposal.
        if (error !== BEFORE_SEND) throw error
        return send()
      })
      signal.throwIfAborted()
      return question.parse(answer)
    }
    try {
      return await Promise.race([execute(), interrupted])
    } catch (error) {
      if (active === run) lane = undefined
      if (signal.aborted) throw signal.reason
      if (error instanceof PilotPlannerError) throw error
      throw new PilotPlannerError(UNAVAILABLE)
    } finally {
      clearTimeout(timeout)
      input.signal?.removeEventListener('abort', abort)
      if (active === run) active = undefined
    }
  }
}

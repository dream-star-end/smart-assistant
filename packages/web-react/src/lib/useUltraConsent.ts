import { parseUltraConsentResult, type UltraConsentRequest } from '@openclaude/protocol/browser'
import { createContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { bearerHeaders, callWithRefresh, fetchWithExecutionGuard } from './api/http'
import type { AuthSession } from './types'
import { supportsUltraContext, useCodexUltraTurn, type UltraOffer } from './codexUltraTurn'

type Input = {
  session: string; agentId: string; model: string; mode: string; engine: string
  pickerOpen: boolean; standardSpeed: boolean; enabled: boolean; auth: AuthSession | null; effort: string | null
}
type Availability = { model: string; detail: string }
export const UltraAvailabilityContext = createContext<Availability | undefined>(undefined)
const reasons = {
  container: '当前容器暂不支持 Ultra。',
  session: '当前会话、模型或协作模式不支持 Ultra。',
  worker: 'Ultra 暂不可用：本轮没有通过准入的独立执行进程。',
  expired: '本次 Ultra 已过期或已使用。',
  mismatch: '草稿与本轮任务不一致。',
}

async function exchange(auth: AuthSession, session: string, request: UltraConsentRequest, signal: AbortSignal) {
  const post = (token: string) => fetchWithExecutionGuard('/api/sessions/' + encodeURIComponent(session) + '/codex-ultra', {
    method: 'POST', headers: bearerHeaders(token, true), body: JSON.stringify(request),
    credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
  })
  // Checking can refresh credentials. Never replay a user decision.
  const res = request.action === 'prepare' ? await callWithRefresh(auth, post) : await post(auth.snapshot().token)
  if (res.status !== 200) throw new Error('consent unavailable')
  const result = parseUltraConsentResult(await res.json(), request)
  if (!result) throw new Error('invalid consent response')
  return result
}

export function useUltraConsent(input: Input) {
  const { auth, session, agentId, mode, model, effort } = input
  const eligible = input.enabled && auth && session && supportsUltraContext(input) &&
    (mode === 'team' || mode === 'swarm')
  const epoch = eligible ? auth.snapshot().epoch : undefined
  const key = eligible ? JSON.stringify([epoch, session, agentId, model, mode, effort]) : ''
  const [offer, setOffer] = useState<UltraOffer>()
  const [detail, setDetail] = useState('')
  const [hold, setHold] = useState('')
  const lock = useRef(false)
  const controller = useRef<AbortController | null>(null)
  const turn = useCodexUltraTurn(input, eligible ? offer : undefined)
  useLayoutEffect(() => {
    setOffer(undefined)
    setDetail('')
    return () => { controller.current?.abort(); controller.current = null }
  }, [key, auth])

  function current(ac: AbortController) {
    return controller.current === ac && !ac.signal.aborted && auth?.snapshot().epoch === epoch
  }

  // Inspect only an open picker. Never start a turn, wake a container, or
  // renew a selected decision implicitly when the picker is reopened.
  const selected = !!turn.picker?.active
  const stale = turn.stale
  useEffect(() => {
    if (!input.pickerOpen || !eligible || !auth || selected || stale || hold || lock.current) return
    const ac = new AbortController()
    let disposed = false
    setDetail('')
    const timeout = setTimeout(() => ac.abort(), 10_000)
    void exchange(auth, session, { action: 'prepare', agentId, mode, model }, ac.signal).then(result => {
      if (disposed || ac.signal.aborted || auth.snapshot().epoch !== epoch) return
      if (result.state === 'offered') {
        setOffer({ id: result.id, expiresAt: result.expiresAt, session, model, mode })
        setDetail('本次 Ultra 已失效，重新打开模型菜单可查看可用状态。')
      } else if (result.state === 'blocked') {
        setOffer(undefined)
        setDetail(reasons[result.reason])
      }
    }).catch(() => {
      if (!disposed) {
        setOffer(undefined)
        setDetail('暂时无法获取 Ultra 可用状态。')
      }
    }).finally(() => clearTimeout(timeout))
    return () => {
      disposed = true
      clearTimeout(timeout)
      ac.abort()
    }
  }, [input.pickerOpen, eligible, auth, epoch, session, agentId, mode, model, effort, selected, stale, hold])

  async function sendUltra(id: string, text: string, plain: boolean) {
    lock.current = true
    if (!auth || !eligible || !plain || !text.trim() || controller.current) {
      setHold('Ultra 目前只支持本轮纯文本任务，未发送。')
      return false
    }
    const ac = new AbortController()
    controller.current = ac
    const timeout = setTimeout(() => ac.abort(), 10_000)
    try {
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
      const digest = Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('')
      if (!current(ac) || !offer || Date.now() >= offer.expiresAt) {
        setHold('本轮 Ultra 条件已改变，未发送。')
        return false
      }
      const result = await exchange(auth, session, { action: 'authorize', id, digest, agentId, mode, model }, ac.signal)
      if (current(ac) && result.state === 'accepted') {
        turn.clear()
        lock.current = false
        setOffer(undefined)
        return true
      }
      setHold(current(ac) && result.state === 'blocked' ? reasons[result.reason] + '未发送。' : 'Ultra 发送结果未知，请先核对任务状态，勿重复发送。')
    } catch {
      setHold('Ultra 发送结果未知，请先核对任务状态，勿重复发送。')
    } finally {
      clearTimeout(timeout)
      if (controller.current === ac) controller.current = null
    }
    return false
  }

  function send(text: string, plain: boolean, ordinary: () => unknown) {
    if (lock.current) return false
    const selection = turn.take()
    if (selection.kind === 'ordinary') return ordinary()
    if (selection.kind === 'once') return sendUltra(selection.id, text, plain)
    setHold('本次 Ultra 已失效，未发送。')
    return false
  }
  function reset() {
    if (controller.current) return
    lock.current = false
    turn.clear()
    setHold('')
    setOffer(undefined)
  }
  const notice = hold || (turn.stale ? '本次 Ultra 已失效，未发送。' : '')
  const availability: Availability | undefined = eligible && !turn.picker && !notice && !lock.current
    ? { model, detail } : undefined
  return { picker: turn.picker, availability, notice, reset, send }
}

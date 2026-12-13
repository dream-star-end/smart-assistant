import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { WebSocket } from 'ws'
import { parseClientTelemetryFromUserAgent } from '../turnPerformance.js'
import { attachAuthenticatedPeer } from './upgradeHandshake.js'
import type { BridgeSharedState } from './types.js'

export interface PairedTurn {
  uid: bigint
  peer: string
  agent: string
  model: string
  message: string
  text: string
  signal: AbortSignal
  current: () => Promise<boolean>
}

// A single-turn, in-process user transport. It can emit only one predetermined
// inbound.message, never approvals or control frames. No bearer or socket URL.
export class ChatPeer extends EventEmitter {
  readyState: number = WebSocket.OPEN
  bufferedAmount = 0
  constructor(readonly onFrame: (frame: any) => void) {
    super()
  }
  ping() {
    this.emit('pong')
  }
  send(raw: unknown, opts?: unknown, cb?: () => void) {
    try {
      this.onFrame(JSON.parse(String(raw)))
    } catch {
      /* not a JSON message */
    }
    if (typeof opts === 'function') opts()
    else cb?.()
  }
  terminate() {
    this.close()
  }
  close(code = 1000, reason = '') {
    if (this.readyState === WebSocket.CLOSED) return
    this.readyState = WebSocket.CLOSED
    this.emit('close', code, Buffer.from(reason))
  }
}

export function collectAnswer(turn: PairedTurn, submit: () => void, done: (text: string) => void) {
  let sent = false,
    answer = ''
  return (frame: any) => {
    if (frame.type === 'sys.relay_ready' && !sent) {
      sent = true
      submit()
      return
    }
    const id = frame.clientMessageId ?? frame.meta?.clientMessageId
    if (frame.type === 'error' && (!id || id === turn.message)) {
      done('消息未能送达，请在从简检查模型和账户状态。')
      return
    }
    if (!sent || frame.peer?.id !== turn.peer || id !== turn.message) return
    if (frame.type === 'outbound.permission_request') {
      done('这一步需要你在从简网页中确认。')
      return
    }
    if (frame.type === 'outbound.error') {
      done('本次任务未完成，请在从简查看详情。')
      return
    }
    if (frame.type !== 'outbound.message') return
    for (const block of frame.blocks ?? []) {
      if (block.parentToolUseId) continue
      if (block.kind === 'tool_use') answer = ''
      if (block.kind === 'text' && typeof block.text === 'string')
        answer = (answer + block.text).slice(-64000)
    }
    if (frame.isFinal) {
      if (frame.meta?.errorCode || frame.meta?.interrupted || answer.startsWith('[error]'))
        return done('任务中断，请在从简查看详情。')
      done(
        answer.replace(/\x60{3}ui\s*[\s\S]*?\x60{3}/g, '').trim() ||
          '请打开从简查看本次任务的结果。',
      )
    }
  }
}

export function pairedTurn(shared: BridgeSharedState, turn: PairedTurn): Promise<string> {
  if (turn.signal.aborted) return Promise.reject(new Error('cancelled'))
  return new Promise((resolve) => {
    const early: { closed: { code: number; reason: Buffer } | null } = { closed: null }
    let ended = false
    const socket = new ChatPeer(
      collectAnswer(
        turn,
        () => {
          void turn
            .current()
            .then((ok) => {
              if (ended || !ok || turn.signal.aborted) return finish('')
              const send = (data: object) =>
                socket.emit('message', Buffer.from(JSON.stringify(data)), false)
              // Not a browser reconnect: don't request snapshot, permission or tape replay.
              send({
                type: 'inbound.message',
                channel: 'webchat',
                peer: { id: turn.peer, kind: 'dm' },
                agentId: turn.agent,
                content: { text: turn.text },
                model: turn.model,
                clientMessageId: turn.message,
                idempotencyKey: 'web:' + turn.message + ':0',
                ts: Date.now(),
              })
            })
            .catch(() => finish('连接异常，请稍后重试。'))
        },
        finish,
      ),
    )
    function abort() {
      finish('')
    }
    function finish(text: string) {
      if (ended) return
      ended = true
      clearTimeout(timer)
      turn.signal.removeEventListener('abort', abort)
      early.closed = { code: 1000, reason: Buffer.alloc(0) }
      resolve(text)
      setImmediate(() => socket.close())
    }
    const timer = setTimeout(() => finish('任务耗时较长，请在从简中查看进度。'), 240000)
    turn.signal.addEventListener('abort', abort, { once: true })
    socket.once('close', () => finish('连接中断，请到从简查看本次消息。'))
    void attachAuthenticatedPeer(
      socket as unknown as WebSocket,
      shared,
      turn.uid,
      { role: 'user' },
      [],
      early,
      () => {},
      randomUUID(),
      parseClientTelemetryFromUserAgent('Clarvy-ChatApps'),
    ).catch(() => finish('暂时无法连接助手，请稍后重试。'))
  })
}

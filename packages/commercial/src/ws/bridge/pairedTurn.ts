import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { WebSocket } from 'ws'
import type { MediaRef } from '@openclaude/protocol'
import type { Platform } from '../../chatApps/protocol.js'
import { parseClientTelemetryFromUserAgent } from '../turnPerformance.js'
import type { BridgeSharedState } from './types.js'
import { attachAuthenticatedPeer } from './upgradeHandshake.js'

export interface PairedTurn {
  uid: bigint
  peer: string
  agent: string
  model: string
  message: string
  text: string
  media?: MediaRef[]
  onFiles?: (paths: string[]) => void
  signal: AbortSignal
  current: () => Promise<boolean>
  source?: { platform: Platform; group: boolean }
  onPreview?: (text: string) => void
}

// A single-turn, in-process user transport. It can emit only one predetermined
// inbound.message, never approvals or control frames. No bearer or socket URL.
export class ChatPeer extends EventEmitter {
  readyState: number = WebSocket.OPEN
  bufferedAmount = 0
  constructor(
    readonly onFrame: (frame: any) => void,
    readonly source?: PairedTurn['source'],
  ) {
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

// The web client renders UI fences (including next-input predictions). A channel
// must never receive their raw payload, even when the opening fence, tag or
// closing fence is split over multiple deltas. Keep ordinary code fences intact.
function visibleText(raw: string, final: boolean): string {
  const text = raw
    .replace(/\x60{3}[ \t]*(?:open)?ui\b[\s\S]*?(?:\x60{3}|$)/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (final) return text
  if ('[error]'.startsWith(text) || text.startsWith('[error]')) return ''
  return text.replace(/(?:\x60{1,2}|\x60{3}[ \t]*(?:o|op|ope|open|openu|u)?)$/i, '').trimEnd()
}

// Only the final, successful assistant frame may publish deliverables.
// Never forward a UI payload, suggested input, external URL or tool result.
function cardFiles(raw: string) {
  const paths: string[] = []
  for (const match of raw.matchAll(
    /^\s*\x60{3}[ \t]*ui[ \t]*\r?\n([\s\S]*?)^\s*\x60{3}[ \t]*$/gim,
  )) {
    try {
      const card = JSON.parse(match[1]!)
      if (card?.type !== 'deliverables' || !Array.isArray(card.items)) continue
      for (const item of card.items) {
        if (
          typeof item?.path === 'string' &&
          /^\/home\/agent\/\.openclaude\/generated\/[^/\\\p{Cc}]+$/u.test(item.path)
        )
          paths.push(item.path)
        if (paths.length === 6) return paths
      }
    } catch {
      /* incomplete UI is not a delivery request */
    }
  }
  return paths
}

export function collectAnswer(turn: PairedTurn, submit: () => void, done: (text: string) => void) {
  let sent = false
  let finished = false
  let answer = ''
  let lastSeq = -1
  function end(text: string) {
    finished = true
    done(text)
  }
  return (frame: any) => {
    if (finished || turn.signal.aborted) return
    if (frame.type === 'sys.relay_ready' && !sent) {
      sent = true
      submit()
      return
    }
    const id = frame.clientMessageId ?? frame.meta?.clientMessageId
    if (frame.type === 'error' && (!id || id === turn.message))
      return end('消息未能送达，请在从简检查模型和账户状态。')
    if (!sent || frame.peer?.id !== turn.peer || id !== turn.message) return
    if (frame.type === 'outbound.permission_request') return end('这一步需要你在从简网页中确认。')
    if (frame.type === 'outbound.error') return end('本次任务未完成，请在从简查看详情。')
    if (frame.type !== 'outbound.message') return
    if (Number.isSafeInteger(frame.frameSeq)) {
      if (frame.frameSeq <= lastSeq) return
      lastSeq = frame.frameSeq
    }
    let changed = false
    for (const block of frame.blocks ?? []) {
      if (block.parentToolUseId) continue
      if (block.kind === 'tool_use' && answer) {
        answer = ''
        changed = true
      }
      if (block.kind === 'text' && typeof block.text === 'string' && answer.length < 64000) {
        // Keep the beginning, not a sliding tail that could lose the opening UI fence.
        answer += block.text.slice(0, 64000 - answer.length)
        changed = true
      }
    }
    if (!frame.isFinal) {
      if (changed) turn.onPreview?.(visibleText(answer, false))
      return
    }
    const text = visibleText(answer, true)
    if (frame.meta?.errorCode || frame.meta?.interrupted || text.startsWith('[error]'))
      return end('任务中断，请在从简查看详情。')
    const files = turn.onFiles && cardFiles(answer)
    if (files?.length) turn.onFiles?.(files)
    end(text || (files?.length ? '' : '请打开从简查看本次任务的结果。'))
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
                content: { text: turn.text, ...(turn.media?.length ? { media: turn.media } : {}) },
                model: turn.model,
                clientMessageId: turn.message,
                idempotencyKey: `web:${turn.message}:0`,
                ts: Date.now(),
              })
            })
            .catch(() => finish('连接异常，请稍后重试。'))
        },
        finish,
      ),
      turn.source,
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

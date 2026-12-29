import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { WebSocket } from 'ws'
import type { MediaRef } from '@openclaude/protocol'
import { formatChatErrorReason } from '../../chatApps/chatErrorReason.js'
import type { ChatPendingReason } from '../../chatApps/chatTaskTypes.js'
import {
  answerLimit,
  channelAnswer,
  pairedStopFrame,
  previewLimit,
  visibleText,
} from './pairedAnswer.js'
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
  /** Distinct from disconnection, pause and revocation. Only an explicit Stop triggers it. */
  stopSignal?: AbortSignal
  onSubmitted?: () => void
  onPending?: (reason: ChatPendingReason) => void
  current: () => Promise<boolean>
  source?: { platform: Platform; group: boolean }
  onPreview?: (text: string) => void
}

// A single-turn, in-process user transport. It can emit only one predetermined
// inbound.message and an explicit Stop for that exact identity. There is no
// path to approve an action or originate arbitrary browser frames.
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
    if (frame.type === 'error' && (!id || id === turn.message)) {
      const reason = formatChatErrorReason(
        frame.errorCode ?? frame.code,
        frame.errorMessage ?? frame.message,
      )
      return end(reason ? `消息未能送达：${reason}` : '消息未能送达，请在从简检查模型和账户状态。')
    }
    if (!sent || frame.peer?.id !== turn.peer || id !== turn.message) return
    if (frame.type === 'outbound.permission_request') {
      turn.onPending?.('approval')
      return end('这一步需要你在从简网页中确认。')
    }
    if (frame.type === 'outbound.error') {
      const reason = formatChatErrorReason(
        frame.errorCode ?? frame.code,
        frame.errorMessage ?? frame.message,
      )
      return end(reason ? `本次任务未完成：${reason}` : '本次任务未完成，请在从简查看详情。')
    }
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
      if (block.kind === 'text' && typeof block.text === 'string' && answer.length <= answerLimit) {
        // Keep the beginning, not a sliding tail that could lose the opening UI fence.
        if (answer.length < previewLimit) changed = true
        answer += block.text.slice(0, answerLimit + 1 - answer.length)
      }
    }
    if (!frame.isFinal) {
      if (changed) turn.onPreview?.(visibleText(answer, false))
      return
    }
    const { text, files, errorReason } = channelAnswer(
      answer,
      turn.source?.platform === 'qq' && !!turn.onPreview,
      { redactPrivatePaths: Boolean(turn.source?.group) },
    )
    if (frame.meta?.errorCode || frame.meta?.interrupted || text.startsWith('[error]')) {
      const reason =
        formatChatErrorReason(frame.meta?.errorCode, frame.meta?.errorMessage) ?? errorReason
      return end(reason ? `任务中断：${reason}` : '任务中断，请在从简查看详情。')
    }
    if (files.length) turn.onFiles?.(files)
    end(text || (turn.onFiles && files.length ? '' : '请打开从简查看本次任务的结果。'))
  }
}

export function pairedTurn(shared: BridgeSharedState, turn: PairedTurn): Promise<string> {
  if (turn.signal.aborted) return Promise.reject(new Error('cancelled'))
  if (turn.stopSignal?.aborted) return Promise.resolve('')
  return new Promise((resolve) => {
    const early: { closed: { code: number; reason: Buffer } | null } = { closed: null }
    let ended = false
    let submitted = false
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
              submitted = true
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
              turn.onSubmitted?.()
            })
            .catch(() => finish('连接异常，请稍后重试。'))
        },
        finish,
      ),
      turn.source,
    )
    function userStop() {
      if (!submitted) return finish('')
      const control = pairedStopFrame(turn.uid.toString(), turn.peer, turn.message)
      if (!control || ended || turn.signal.aborted) return
      void turn
        .current()
        .then((ok) => {
          if (ok && !ended && !turn.signal.aborted)
            socket.emit('message', Buffer.from(JSON.stringify(control)), false)
        })
        .catch(() => {
          // Leave the original turn running if the binding cannot be verified.
        })
    }
    function waitElsewhere(reason: 'timeout' | 'disconnected', text: string) {
      if (!ended && submitted && !turn.signal.aborted) turn.onPending?.(reason)
      finish(text)
    }
    function abort() {
      finish('')
    }
    function finish(text: string) {
      if (ended) return
      ended = true
      clearTimeout(timer)
      turn.signal.removeEventListener('abort', abort)
      turn.stopSignal?.removeEventListener('abort', userStop)
      early.closed = { code: 1000, reason: Buffer.alloc(0) }
      resolve(text)
      setImmediate(() => socket.close())
    }
    const timer = setTimeout(
      () => waitElsewhere('timeout', '任务耗时较长，请在从简中查看进度。'),
      240000,
    )
    turn.signal.addEventListener('abort', abort, { once: true })
    turn.stopSignal?.addEventListener('abort', userStop, { once: true })
    socket.once('close', () => waitElsewhere('disconnected', '连接中断，请到从简查看本次消息。'))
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

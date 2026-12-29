import { randomUUID } from 'node:crypto'
import { sendWecomMedia, wecomInbound } from './wecomMedia.js'
import { WebSocket, type RawData } from 'ws'
import { InvalidBot, post, type Channel } from './protocol.js'
import { ReplyDisconnected, ReplyOutcomeUnknown } from './replyOutcome.js'
import { dingCards } from './dingCard.js'
import { dingClient } from '../transport/dingMedia.js'
import { dingMedia } from './dingMedia.js'

type Stream = {
  open?: (ws: WebSocket) => void
  message: (ws: WebSocket, frame: RawData) => void
  beat?: (ws: WebSocket) => void
  cleanup?: () => void
}
export async function stream(
  c: Channel,
  url: URL,
  domain: string,
  make: (online: () => void) => Stream,
) {
  if (c.signal.aborted) return
  if (
    url.protocol !== 'wss:' ||
    !url.hostname.endsWith(`.${domain}`) ||
    url.username ||
    url.password
  )
    throw new InvalidBot()
  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(url, {
      handshakeTimeout: 12000,
      maxPayload: 1024 * 1024,
      perMessageDeflate: false,
    })
    let alive = true
    let ended = false
    const opened = setTimeout(() => finish(), 20000)
    const handler = make(() => {
      if (!ended) {
        clearTimeout(opened)
        c.state('online')
      }
    })
    const timer = setInterval(() => {
      if (!alive || ws.readyState !== WebSocket.OPEN) return finish()
      alive = false
      try {
        ws.ping()
        handler.beat?.(ws)
      } catch {
        finish()
      }
    }, 25000)
    function abort() {
      finish()
    }
    function finish(e?: unknown) {
      if (ended) return
      ended = true
      clearTimeout(opened)
      clearInterval(timer)
      c.signal.removeEventListener('abort', abort)
      handler.cleanup?.()
      ws.terminate()
      if (e instanceof InvalidBot) reject(e)
      else resolve()
    }
    c.signal.addEventListener('abort', abort, { once: true })
    ws.on('pong', () => {
      alive = true
    })
    ws.on('open', () => {
      try {
        handler.open?.(ws)
      } catch (e) {
        finish(e)
      }
    })
    ws.on('message', (data) => {
      if (ended) return
      alive = true
      try {
        handler.message(ws, data)
      } catch (e) {
        finish(e)
      }
    })
    ws.on('close', () => finish())
    ws.on('error', () => finish())
  })
}

// supervise reuses this object only across retries of the *same* binding.
// Keep streams and callback IDs socket-local; only a new ordinary reply can
// use a newer authenticated socket. A new binding gets a new Channel.
type WecomReply = (chat: string, group: boolean, text: string) => Promise<void>
const wecomReplies = new WeakMap<Channel, WecomReply>()

const frame = (cmd: string, body: object, req_id: string = randomUUID()) =>
  JSON.stringify({ cmd, headers: { req_id }, body })

export async function wecom(c: Channel, connect = stream) {
  await connect(c, new URL('wss://openws.work.weixin.qq.com'), 'work.weixin.qq.com', (online) => {
    const auth = randomUUID()
    const botId = c.bot.id
    let reply: WecomReply | undefined
    const pending = new Map<string, (error?: Error, body?: unknown) => void>()
    const seenCallbacks = new Set<string>()
    function acknowledged(ws: WebSocket, key: string, packet: string, stop = c.signal) {
      return new Promise<unknown>((resolve, reject) => {
        if (
          stop.aborted ||
          !reply ||
          wecomReplies.get(c) !== reply ||
          c.bot.id !== botId ||
          ws.readyState !== WebSocket.OPEN
        )
          return reject(new ReplyDisconnected())
        if (pending.has(key)) return reject(new Error('busy'))
        const timer = setTimeout(() => done(new ReplyOutcomeUnknown('timeout')), 5000)
        const abort = () => done(new ReplyOutcomeUnknown('unknown'))
        stop.addEventListener('abort', abort, { once: true })
        function done(error?: Error, body?: unknown) {
          stop.removeEventListener('abort', abort)
          clearTimeout(timer)
          pending.delete(key)
          if (error) reject(error)
          else resolve(body)
        }
        pending.set(key, done)
        try {
          ws.send(packet)
        } catch {
          done(new ReplyOutcomeUnknown('unknown'))
        }
      })
    }
    async function send(ws: WebSocket, chatid: string, group: boolean, text: string) {
      const key = randomUUID()
      const body = {
        chatid,
        chat_type: group ? 2 : 1,
        msgtype: 'markdown',
        markdown: { content: text },
      }
      await acknowledged(ws, key, frame('aibot_send_msg', body, key))
    }
    return {
      open: (ws) =>
        ws.send(frame('aibot_subscribe', { bot_id: c.bot.id, secret: c.bot.secret }, auth)),
      beat: (ws) => ws.send(frame('ping', {})),
      cleanup: () => {
        if (reply && wecomReplies.get(c) === reply) wecomReplies.delete(c)
        for (const done of pending.values()) done(new ReplyOutcomeUnknown('disconnected'))
      },
      message(ws, data) {
        const r = JSON.parse(data.toString())
        const b = r.body
        const id = r.headers?.req_id
        if (typeof id !== 'string' || !id || r.cmd === 'aibot_event_callback') return
        if (id === auth) {
          if (r.cmd === 'aibot_msg_callback' || c.signal.aborted || reply) return
          if ((r.errcode ?? b?.errcode) !== 0) throw new InvalidBot()
          reply = (chat, group, text) => send(ws, chat, group, text)
          wecomReplies.set(c, reply)
          c.notify(async (text) => {
            if (!c.bot.sender) throw new Error('missing DM')
            await send(ws, c.bot.sender, false, text)
          })
          return online()
        }
        if (!reply || wecomReplies.get(c) !== reply || c.signal.aborted) return
        // A redelivered callback is NOT an ACK, even with the same req_id.
        if (pending.has(id)) {
          if (r.cmd === 'aibot_msg_callback') return
          const code = r.errcode ?? b?.errcode
          if (typeof code === 'number')
            pending.get(id)!(code === 0 ? undefined : new Error('send rejected'), b)
          return
        }
        if (r.cmd === 'aibot_msg_callback') {
          if (seenCallbacks.has(id)) return
          if (deliverWecom(c, ws, botId, reply, acknowledged, id, b)) {
            seenCallbacks.add(id)
            if (seenCallbacks.size > 512) seenCallbacks.delete(seenCallbacks.values().next().value!)
          }
        }
      },
    }
  })
}

function deliverWecom(
  c: Channel,
  ws: WebSocket,
  botId: string,
  reply: WecomReply,
  acknowledged: (
    ws: WebSocket,
    key: string,
    packet: string,
    stop?: AbortSignal,
  ) => Promise<unknown>,
  id: string,
  b: any,
) {
  if (
    !b?.from?.userid ||
    typeof b.from.userid !== 'string' ||
    (b.aibotid && b.aibotid !== c.bot.id) ||
    !['single', 'group'].includes(b.chattype)
  )
    return false
  const group = b.chattype === 'group'
  const chatid = group ? b.chatid : b.from.userid
  if (!chatid || typeof chatid !== 'string') return false
  const streamId = randomUUID()
  const sender = b.from.userid
  // Never attribute a late preview ACK to a new frame with the same id.
  let uncertain = false
  async function respond(packet: string, signal = c.signal) {
    if (uncertain) throw new Error('callback acknowledgement pending')
    try {
      return await acknowledged(ws, id, packet, signal)
    } catch (error) {
      if (error instanceof ReplyOutcomeUnknown) uncertain = true
      throw error
    }
  }
  void c.deliver({
    id: b.msgid,
    sender: b.from.userid,
    ...wecomInbound(b, c.signal),
    sendMedia: (file, stop) => {
      const signal = AbortSignal.any([stop, c.signal, AbortSignal.timeout(60_000)])
      return sendWecomMedia(file, signal, (cmd, body) => {
        if (c.bot.sender && c.bot.sender !== sender) return Promise.reject(new ReplyDisconnected())
        const key = randomUUID()
        const payload =
          cmd === 'aibot_send_msg' ? { chatid, chat_type: group ? 2 : 1, ...body } : body
        return acknowledged(ws, key, frame(cmd, payload, key), signal)
      })
    },
    group: group ? chatid : undefined,
    reply: async (text) => {
      const active = wecomReplies.get(c)
      // The first pairing receipt has no verified sender. It can only
      // use the original socket, never be replayed after reconnect.
      if (
        !active ||
        c.signal.aborted ||
        c.bot.id !== botId ||
        ((active !== reply || c.bot.sender) && c.bot.sender !== sender)
      )
        throw new ReplyDisconnected()
      await active(chatid, group, text)
    },
    stream: async (content, finish) => {
      const body = { msgtype: 'stream', stream: { id: streamId, content, finish } }
      await respond(frame('aibot_respond_msg', body, id))
    },
  })
  return true
}

const topic = '/v1.0/im/bot/messages/get'
export function dingDestination(hook: string) {
  const dest = new URL(hook)
  if (
    dest.origin !== 'https://oapi.dingtalk.com' ||
    dest.pathname !== '/robot/sendBySession' ||
    dest.username ||
    dest.password
  )
    throw new Error('bad DM URL')
  return dest.href
}
async function dingSend(hook: string, text: string) {
  const a = await post(dingDestination(hook), { msgtype: 'text', text: { content: text } })
  if (a.errcode !== 0) throw new Error('send failed')
}
export async function dingtalk(c: Channel, connect = stream) {
  const r = await post('https://api.dingtalk.com/v1.0/gateway/connections/open', {
    clientId: c.bot.id,
    clientSecret: c.bot.secret,
    ua: 'Clarvy/1.0',
    subscriptions: [{ type: 'CALLBACK', topic }],
  })
  if (!r.ticket || !r.endpoint) throw new InvalidBot()
  const url = new URL(r.endpoint)
  url.searchParams.set('ticket', r.ticket)
  const client = dingClient(c.bot)
  const card = dingCards(c, client)
  await connect(c, url, 'dingtalk.com', (online) => ({
    open: () =>
      c.notify(async (text) => {
        if (!c.bot.dmToken) throw new Error('missing DM')
        await dingSend(c.bot.dmToken, text)
      }),
    message(ws, data) {
      const m = JSON.parse(data.toString())
      if (m.type === 'SYSTEM' && ['CONNECTED', 'REGISTERED'].includes(m.headers?.topic))
        return online()
      if (m.type === 'SYSTEM' && m.headers?.topic === 'disconnect') return ws.close()
      if (!m.headers?.messageId) return
      ws.send(
        JSON.stringify({
          code: 200,
          headers: m.headers,
          message: 'OK',
          data: m.type === 'SYSTEM' ? m.data : '{}',
        }),
      )
      if (m.type !== 'CALLBACK' || m.headers.topic !== topic) return
      const b = JSON.parse(m.data)
      if (!['1', '2'].includes(b.conversationType) || !b.senderId || !b.sessionWebhook) return
      if (b.robotCode && b.robotCode !== c.bot.id) return
      const group = b.conversationType === '2'
      if (group && (!b.isInAtList || !b.conversationId)) return
      const dest = dingDestination(b.sessionWebhook)
      void c.deliver({
        id: b.msgId,
        sender: b.senderId,
        ...dingMedia(c, b, client),
        group: group ? b.conversationId : undefined,
        dmToken: group ? undefined : dest,
        reply: (text) => dingSend(dest, text),
        stream: card(b),
      })
    },
  }))
}

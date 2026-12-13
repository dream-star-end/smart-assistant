import { QQBot } from '@tencent-connect/qqbot-nodejs'
import {
  extractIlinkText,
  getIlinkUpdates,
  sendIlinkText,
  ILINK_SESSION_EXPIRED,
} from '@openclaude/channel-wechat'
import { InvalidBot, type Adapter, type Channel } from './protocol.js'

export const wechat: Adapter = async (c) => {
  async function send(sender: string, token: string, text: string) {
    const ack = await sendIlinkText(c.bot.secret, sender, token, text)
    if (!ack || ack.ret || ack.errcode) throw new Error('ilink rejected')
  }
  c.notify(async (text) => {
    if (!c.bot.sender || !c.bot.dmToken) throw new Error('missing DM')
    await send(c.bot.sender, c.bot.dmToken, text)
  })
  while (!c.signal.aborted) {
    const r = await getIlinkUpdates(c.bot.secret, c.bot.cursor ?? '')
    if (c.signal.aborted) return
    if ([ILINK_SESSION_EXPIRED, 40001, 40014].some((code) => r.errcode === code || r.ret === code))
      throw new InvalidBot()
    if (r.ret || r.errcode) throw new Error('ilink failed')
    c.state('online')
    for (const m of r.msgs ?? []) {
      if (
        typeof m.from_user_id !== 'string' ||
        !m.context_token ||
        m.group_id ||
        m.room_id ||
        m.from_user_id.endsWith('@im.bot')
      )
        continue
      const sender = m.from_user_id.replace(/@im\.wechat$/, '')
      if (!/^[A-Za-z0-9_-]+$/.test(sender)) continue
      await c.deliver({
        id: String(m.seq ?? m.message_id ?? m.client_id ?? ''),
        sender,
        text: extractIlinkText(m),
        dmToken: m.context_token,
        reply: (text) => send(sender, m.context_token, text),
      })
    }
    if (r.get_updates_buf && r.get_updates_buf !== c.bot.cursor)
      await c.cursor(String(r.get_updates_buf))
  }
}

export async function qq(
  c: Channel,
  bot = new QQBot({
    appId: c.bot.id,
    appSecret: c.bot.secret,
    accountId: c.bot.id,
    tokenPrefetch: 'sync',
    intents: 1 << 25,
    // SDK log messages may carry identifying data. Surface state only via events.
    logger: { info: () => undefined, error: () => undefined },
  }),
) {
  let stop!: () => void
  const aborted = new Promise<void>((done) => {
    stop = done
  })
  c.signal.addEventListener('abort', stop, { once: true })
  let ready = false
  bot.on('ready', () => {
    ready = true
    c.notify(async (text) => {
      if (!c.bot.sender) throw new Error('missing DM')
      await bot.sendText({ scope: 'c2c', targetId: c.bot.sender }, text)
    })
    c.state('online')
  })
  bot.on('error', () => {
    if (!ready) stop()
  })
  bot.on('message', async (_ctx, m) => {
    if (!ready || c.signal.aborted || m.kind !== 'c2c' || m.replyTarget.scope !== 'c2c') return
    await c.deliver({
      id: m.messageId,
      sender: m.senderId,
      text: m.content,
      reply: async (text) => {
        await bot.sendText(m.replyTarget, text)
      },
    })
  })
  const deadline = setTimeout(() => {
    if (!ready) stop()
  }, 30000)
  try {
    await Promise.race([bot.start(), aborted])
    if (!ready && !c.signal.aborted) throw new InvalidBot()
  } finally {
    clearTimeout(deadline)
    c.signal.removeEventListener('abort', stop)
    bot.stop()
  }
}

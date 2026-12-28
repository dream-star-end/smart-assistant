import { QQBot } from '@tencent-connect/qqbot-nodejs'
import {
  createIlinkDirectSession,
  ILINK_CDN_UPLOAD_MAX_BYTES,
} from '@openclaude/channel-wechat/ilink'
import {
  InvalidBot,
  MediaTooLarge,
  type Adapter,
  type Channel,
  type InboundMedia,
} from './protocol.js'
import { qqMedia } from './qqMedia.js'
import { qqReply } from './qqReply.js'

export const wechat: Adapter = async (c) => {
  // The hub alone verifies the pairing and owns the current notification target.
  // Never pass the SDK a Bot, the challenge, the user ID or a chat store.
  const session = createIlinkDirectSession({
    get botToken() {
      return c.bot.secret
    },
    get cursor() {
      return c.bot.cursor
    },
    get notificationTarget() {
      const { sender, dmToken } = c.bot
      return sender && dmToken ? { senderId: sender, contextToken: dmToken } : null
    },
  })
  c.notify(session.notify)
  const status = await session.run({
    signal: c.signal,
    online: () => c.state('online'),
    // Pairing still runs synchronously. Once verified the Hub serializes
    // each conversation, so the next callback can extend an album in time.
    canPipeline: () => !!c.bot.sender,
    receive: (message) =>
      c.deliver({
        id: message.id,
        sender: message.senderId,
        text: message.text,
        media: message.media?.map<InboundMedia>((part) => ({
          ...part,
          async download(signal, maxBytes) {
            try {
              return await part.download(signal, maxBytes)
            } catch (err) {
              if (err instanceof RangeError) throw new MediaTooLarge()
              throw err
            }
          },
        })),
        quote: message.quote,
        sendMedia: async (file, signal) => {
          if (file.content.length > ILINK_CDN_UPLOAD_MAX_BYTES) throw new MediaTooLarge()
          await message.sendMedia(file, signal)
        },
        dmToken: message.contextToken,
        reply: message.reply,
        typing: message.typing,
        progress: async () => {
          if (c.bot.sender === message.senderId && c.bot.dmToken === message.contextToken)
            await message.progress('已收到，正在处理。回复“查进度”可查看进展。')
        },
      }),
    saveCursor: (value) => c.cursor(value),
  })
  if (status === 'expired') throw new InvalidBot()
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
    if (
      m.replyTarget.targetId !== m.senderId ||
      !m.messageId ||
      m.replyTarget.msgId !== m.messageId
    )
      return
    await c.deliver({
      id: m.messageId,
      sender: m.senderId,
      text: typeof m.content === 'string' ? m.content : '',
      ...qqMedia(bot, m, c.signal),
      ...qqReply(bot, m.replyTarget, c.signal),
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

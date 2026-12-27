import { InvalidBot, requestChatJson } from '../transport/chatApi.js'
import type { Channel } from './protocol.js'

const api = 'https://open.feishu.cn/open-apis'
const messages = `${api}/im/v1/messages`

// Per connection: don't request a tenant token for every preview or share it across bindings.
export function feishuSender(c: Pick<Channel, 'bot' | 'signal'>) {
  let cached: { value: string; until: number } | undefined

  async function token(signal = c.signal) {
    const now = Date.now()
    if (cached && now < cached.until) return cached.value
    const auth = await requestChatJson(
      `${api}/auth/v3/tenant_access_token/internal`,
      { app_id: c.bot.id, app_secret: c.bot.secret },
      { signal },
    )
    const value = auth.tenant_access_token
    if (auth.code !== 0 || typeof value !== 'string' || !value) throw new InvalidBot()
    if (Number.isFinite(auth.expire)) cached = { value, until: now + (auth.expire - 60) * 1000 }
    return value
  }

  async function send(url: string, body: object, method: 'POST' | 'PATCH', signal = c.signal) {
    const access = await token(signal)
    try {
      const result = await requestChatJson(url, body, { token: access, method, signal })
      if (result.code !== 0) throw new Error('Feishu send failed')
      return result.data
    } catch (error) {
      // Re-authenticate on fallback, never blindly repeat a POST after an ambiguous response.
      if (cached?.value === access) cached = undefined
      throw error
    }
  }

  async function notify(text: string) {
    if (!c.bot.sender) throw new Error('missing DM')
    await send(
      `${messages}?receive_id_type=open_id`,
      { receive_id: c.bot.sender, msg_type: 'text', content: JSON.stringify({ text }) },
      'POST',
    )
  }

  function replyTo(incoming: string) {
    const url = `${messages}/${encodeURIComponent(incoming)}/reply`
    let cardId: string | undefined

    async function reply(text: string) {
      await send(url, { msg_type: 'text', content: JSON.stringify({ text }) }, 'POST')
    }

    async function stream(text: string, final: boolean) {
      // Keep untrusted output in a plain-text leaf (no mention, image or action markup).
      const content = JSON.stringify({
        config: { update_multi: true, wide_screen_mode: true },
        elements: [
          {
            tag: 'div',
            text: { tag: 'plain_text', content: final || text.endsWith('…') ? text : `${text}…` },
          },
        ],
      })
      const body = cardId ? { content } : { msg_type: 'interactive', content }
      if (Buffer.byteLength(JSON.stringify(body)) > 30_000) throw new Error('Feishu card too large')
      const signal = AbortSignal.any([c.signal, AbortSignal.timeout(final ? 5000 : 3000)])
      if (cardId) {
        await send(`${messages}/${encodeURIComponent(cardId)}`, body, 'PATCH', signal)
        return
      }
      const data = await send(url, body, 'POST', signal)
      if (typeof data?.message_id !== 'string' || !data.message_id)
        throw new Error('missing Feishu reply ID')
      cardId = data.message_id
    }

    return { reply, stream }
  }

  return { token, notify, replyTo }
}

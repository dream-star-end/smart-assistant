import { createHash } from 'node:crypto'
import { InvalidBot, requestChatJson } from '../transport/chatApi.js'
import { feishuMediaApi } from '../transport/feishuMedia.js'
import { type Channel, MediaTooLarge, type OutboundMedia } from './protocol.js'

const api = 'https://open.feishu.cn/open-apis'
const messages = `${api}/im/v1/messages`

// Feishu native messages require OPUS audio or MP4 video. Deliver other
// audio/video as ordinary files without transcoding or changing their bytes.
function uploadSpec(file: OutboundMedia) {
  const ext = file.filename.split('.').pop()?.toLowerCase() ?? ''
  if (file.kind === 'image' && /^(jpe?g|png|webp|gif|bmp|ico|tiff|heic)$/.test(ext))
    return { type: 'image', field: 'image' }
  if (
    file.kind === 'voice' &&
    (ext === 'opus' || (ext === 'ogg' && file.content.subarray(0, 64).includes('OpusHead')))
  )
    return { type: 'audio', field: 'opus' }
  if (file.kind === 'video' && ext === 'mp4') return { type: 'media', field: 'mp4' }
  return { type: 'file', field: /^(pdf|doc|xls|ppt)$/.test(ext) ? ext : 'stream' }
}

function mediaForm(file: OutboundMedia) {
  const { type, field } = uploadSpec(file)
  const image = type === 'image'
  if (file.content.length > (image ? 10 : 30) * 1024 * 1024) throw new MediaTooLarge()
  if (!file.content.length || !file.filename || /[\p{Cc}/\\]/u.test(file.filename))
    throw new Error('Invalid Feishu file')

  const form = new FormData()
  if (image) form.set('image_type', 'message')
  else {
    form.set('file_type', field)
    form.set('file_name', file.filename)
  }
  const blob = new Blob([new Uint8Array(file.content)], { type: file.mimeType })
  form.set(image ? 'image' : 'file', blob, file.filename)
  return { type, image, form }
}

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

    async function sendMedia(file: OutboundMedia, stop: AbortSignal) {
      const signal = AbortSignal.any([stop, c.signal, AbortSignal.timeout(30_000)])
      signal.throwIfAborted()
      const { type, image, form } = mediaForm(file)
      const access = await token(signal)
      try {
        const key = await feishuMediaApi(access, signal).upload(form, image)
        signal.throwIfAborted()
        // Stable across a retry of the same result after an ambiguous ACK.
        const uuid = createHash('sha256')
          .update(JSON.stringify([incoming, file.filename]))
          .update(file.content)
          .digest('hex')
          .slice(0, 48)
        const content = JSON.stringify(image ? { image_key: key } : { file_key: key })
        const result = await send(url, { msg_type: type, content, uuid }, 'POST', signal)
        if (typeof result?.message_id !== 'string' || !result.message_id)
          throw new Error('Missing Feishu media reply ID')
      } catch (err) {
        if (cached?.value === access) cached = undefined
        throw err
      }
    }

    return { reply, stream, sendMedia }
  }

  return { token, notify, replyTo }
}

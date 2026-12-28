import { trimPost } from './mediaLayout.js'
import { isRecord } from '@openclaude/kernel'
import { feishuMediaApi } from '../transport/feishuMedia.js'
import { type Channel, type InboundMedia, MediaTooLarge } from './protocol.js'

type Entry = Record<string, unknown>
type Message = {
  message_id: string
  chat_id: string
  message_type: string
  content: unknown
  parent_id?: string
}

function parse(raw: unknown): Entry {
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch {
      return {}
    }
  }
  return isRecord(raw) ? raw : {}
}

function text(value: unknown) {
  return typeof value === 'string' ? value.replace(/@_user_\d+/g, '') : ''
}

/** Read at most one language and never turn a link in a post into a download. */
function postBody(data: Entry) {
  if (Array.isArray(data.content)) return data
  return (
    [data.zh_cn, data.en_us, ...Object.values(data)].find(
      (part): part is Entry => isRecord(part) && Array.isArray(part.content),
    ) ?? {}
  )
}

// Only visible, ordinary post links are material. Card actions, app deep
// links and credential-bearing targets never become part of a prompt.
function postLink(part: Entry) {
  const label = text(part.text)
  const href = part.href
  if (typeof href !== 'string' || !/^https?:\/\//i.test(href) || /[\s\p{Cc}\p{Cf}\\]/u.test(href))
    return label
  try {
    const url = new URL(href)
    if (url.username || url.password) return label
    return label && label.trim() !== href ? `${label}（${href}）` : href
  } catch {
    return label
  }
}

function richText(
  kind: string,
  data: Entry,
  asset: (type: string, item: Entry, offset?: number) => void,
) {
  let body = ''
  if (kind === 'post' || kind === 'interactive') {
    // A quoted card exposes visible text only, never action payloads.
    const post = kind === 'post' ? postBody(data) : { title: data.title, content: data.elements }
    if (post.title) body = text(post.title)
    if (Array.isArray(post.content)) {
      for (const row of post.content) {
        if (!Array.isArray(row)) continue
        let line = ''
        for (const part of row) {
          if (!isRecord(part)) continue
          if (part.tag === 'text' || part.tag === 'md') line += text(part.text)
          else if (part.tag === 'a') line += kind === 'post' ? postLink(part) : text(part.text)
          else if (kind === 'post' && (part.tag === 'img' || part.tag === 'media'))
            asset(part.tag, part, body.length + (body ? 1 : 0) + line.length)
        }
        if (line.trim()) body += body ? `\n${line}` : line
      }
    }
  } else if (kind === 'text') body = text(data.text)
  else if (['image', 'file', 'media', 'audio'].includes(kind)) asset(kind, data)
  return body
}

export function feishuInbound(
  c: Pick<Channel, 'bot' | 'signal'>,
  token: (signal: AbortSignal) => Promise<string>,
  sender: string,
  message: Message,
) {
  function content(id: string, kind: string, raw: unknown) {
    const data = parse(raw)
    const media: InboundMedia[] = []
    const seen = new Set<string>()
    function asset(type: string, item: Entry, textOffset?: number) {
      // Keep a sixth item to signal overflow to the common 5-item budget.
      if (media.length >= 6) return
      const image = type === 'image' || type === 'img'
      const key = image ? item.image_key : item.file_key
      if (typeof key !== 'string' || !key || seen.has(key)) return
      seen.add(key)
      const kind = image
        ? 'image'
        : type === 'media'
          ? 'video'
          : type === 'audio'
            ? 'voice'
            : 'file'
      const filename =
        typeof item.file_name === 'string'
          ? item.file_name
          : kind === 'voice'
            ? 'voice.opus'
            : kind === 'video'
              ? 'video.mp4'
              : undefined
      const attachment: InboundMedia = {
        kind,
        textOffset,
        filename,
        async download(stop, maxBytes) {
          const signal = AbortSignal.any([stop, c.signal, AbortSignal.timeout(30_000)])
          signal.throwIfAborted()
          if (c.bot.sender !== sender) throw new Error('Feishu attachment unavailable')
          const api = feishuMediaApi(await token(signal), signal)
          try {
            const file = await api.download(id, key, image, maxBytes)
            if (file.mime && file.mime !== 'application/octet-stream')
              attachment.mimeType = file.mime
            return file.bytes
          } catch (err) {
            if (err instanceof RangeError) throw new MediaTooLarge()
            throw err
          }
        },
      }
      media.push(attachment)
    }

    return {
      text: trimPost(richText(kind, data, asset), media),
      ...(media.length ? { media } : {}),
    }
  }

  const parentId = message.parent_id
  // This callback is invoked only after the hub validates this particular
  // sender and binding. Never resolve a chain or quote another group member.
  async function loadQuote(stop: AbortSignal) {
    if (!parentId || c.bot.sender !== sender || parentId === message.message_id) return
    const signal = AbortSignal.any([stop, c.signal, AbortSignal.timeout(5000)])
    signal.throwIfAborted()
    const parent = await feishuMediaApi(await token(signal), signal).parent(parentId)
    const origin = parent.sender
    if (
      parent.deleted ||
      parent.message_id !== parentId ||
      parent.chat_id !== message.chat_id ||
      !isRecord(parent.body) ||
      !isRecord(origin) ||
      typeof parent.msg_type !== 'string' ||
      !(
        (origin.sender_type === 'user' && origin.id_type === 'open_id' && origin.id === sender) ||
        (origin.sender_type === 'app' && origin.id_type === 'app_id' && origin.id === c.bot.id)
      )
    )
      throw new Error('Feishu quote unavailable')
    const result = content(parentId, parent.msg_type, parent.body.content)
    if (!result.text && !result.media?.length) throw new Error('Feishu quote unavailable')
    return result
  }

  return {
    ...content(message.message_id, message.message_type, message.content),
    ...(parentId ? { loadQuote } : {}),
  }
}

import { trimPost } from './mediaLayout.js'
import { DingTooLarge, readDingFile } from './mediaDownload.js'
import type { dingClient } from '../transport/dingMedia.js'
import { type DingCallback, dingTarget } from './dingCard.js'
import { dingTemplate } from './dingFormats.js'
import {
  type Channel,
  type InboundMedia,
  type Incoming,
  type MediaKind,
  MediaTooLarge,
} from './protocol.js'

type Message = DingCallback & {
  msgtype?: string
  text?: unknown
  content?: unknown
  repliedMsg?: unknown
  isReplyMsg?: boolean
  originalMsgId?: unknown
  originalProcessQueryKey?: unknown
}
type Fields = Record<string, unknown>
const str = (v: unknown) => (typeof v === 'string' ? v : '')
function object(value: unknown): Fields {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return {}
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {}
}

function parts(
  type: unknown,
  body: Fields,
  attach: (kind: MediaKind, source: Fields, offset?: number) => void,
) {
  if (type === 'richText' && Array.isArray(body.richText)) {
    let text = ''
    for (const part of body.richText) {
      if (part?.type === 'picture') attach('image', part, text.length)
      else text += str(part?.text)
    }
    return text
  }
  if (type === 'picture') attach('image', body)
  if (type === 'file') attach('file', body)
  if (type === 'video') attach('video', body)
  if (type === 'audio') attach('voice', body)
  return ''
}

export function dingMedia(
  c: Pick<Channel, 'bot' | 'signal'>,
  b: Message,
  client: ReturnType<typeof dingClient>,
  read = readDingFile,
): Pick<Incoming, 'text' | 'media' | 'quote' | 'sendMedia'> {
  const plain = object(b.text)
  const body = object(b.content)
  const text = str(plain.content)
  const { senderId } = b
  const robotCode = c.bot.id
  const paired = () =>
    !!senderId && c.bot.sender === senderId && c.bot.id === robotCode && !c.signal.aborted
  if (b.robotCode && b.robotCode !== robotCode) return { text: '' }
  if (!paired()) {
    // Never turn a caption, a quoted code, or a transcript into a pairing command.
    const pure =
      (!b.msgtype || b.msgtype === 'text') &&
      !b.content &&
      !b.isReplyMsg &&
      !b.repliedMsg &&
      !b.originalMsgId &&
      !b.originalProcessQueryKey &&
      !plain.repliedMsg &&
      !plain.isReplyMsg &&
      !plain.downloadCode &&
      !plain.richText
    return { text: pure ? text : '' }
  }
  const target = dingTarget(b)
  if (b.conversationType === '2' && !target) return { text: '' }
  const media: InboundMedia[] = []
  const seen = new Set<string>()
  function attach(kind: MediaKind, source: Fields, textOffset?: number) {
    const downloadCode = str(source.downloadCode)
    // Leave one overflow descriptor for the hub rather than silently truncating.
    if (media.length >= 6 || (downloadCode && seen.has(downloadCode))) return
    seen.add(downloadCode)
    const size = source.fileSize ?? source.size
    const mp4 = kind === 'video' && source.videoType === 'mp4'
    media.push({
      kind,
      textOffset,
      filename: str(source.fileName) || (mp4 ? 'video.mp4' : undefined),
      mimeType: mp4 ? 'video/mp4' : undefined,
      voiceText:
        kind === 'voice' ? str(source.recognition).trim().slice(0, 4000) || undefined : undefined,
      size: typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? size : undefined,
      async download(signal, maxBytes) {
        if (!paired() || !downloadCode.trim() || downloadCode.length > 16384)
          throw new Error('unavailable DingTalk attachment')
        if (
          !Number.isSafeInteger(maxBytes) ||
          maxBytes <= 0 ||
          (typeof size === 'number' && size > maxBytes)
        )
          throw new MediaTooLarge()
        const stop = AbortSignal.any([c.signal, signal, AbortSignal.timeout(60000)])
        stop.throwIfAborted()
        const { downloadUrl } = await client.request(
          'robot/messageFiles/download',
          { robotCode, downloadCode },
          stop,
        )
        stop.throwIfAborted()
        // Neither callback URLs nor credentials are used for the CDN transfer.
        const data = await read(downloadUrl, stop, maxBytes).catch((error) => {
          if (error instanceof DingTooLarge) throw new MediaTooLarge()
          throw error
        })
        stop.throwIfAborted()
        return data
      },
    })
  }

  const rich = trimPost(parts(b.msgtype, body, attach), media)
  // Only the explicit payload in this event, never a global lookup by message ID.
  const quoted = object(plain.repliedMsg ?? body.repliedMsg ?? b.repliedMsg)
  let quote = ''
  if (!quoted.conversationId || quoted.conversationId === b.conversationId) {
    const content = object(quoted.content)
    const type = quoted.msgType ?? quoted.msgtype
    const directCount = media.length
    const excerpt = trimPost(parts(type, content, attach), media.slice(directCount))
    for (const item of media.slice(directCount)) item.quoted = true
    quote = (
      excerpt ||
      str(quoted.text) ||
      str(object(quoted.text).content) ||
      str(content.text) ||
      str(content.content) ||
      str(content.recognition)
    )
      .trim()
      .slice(0, 2000)
  }

  return {
    text: rich || text,
    ...(media.length ? { media } : {}),
    ...(quote ? { quote } : {}),
    sendMedia: !target
      ? undefined
      : async (file, signal) => {
          if (!paired()) throw new Error('unbound DingTalk target')
          const stop = AbortSignal.any([c.signal, signal, AbortSignal.timeout(60000)])
          const template = await dingTemplate(client, file, stop)
          stop.throwIfAborted()
          if (!paired()) throw new Error('unbound DingTalk target')
          const ack = await client.request(
            target.group ? 'robot/groupMessages/send' : 'robot/oToMessages/batchSend',
            {
              robotCode,
              ...template,
              ...(target.group ? { openConversationId: target.id } : { userIds: [target.id] }),
            },
            stop,
          )
          if (
            !str(ack.processQueryKey).trim() ||
            ack.invalidStaffIdList?.length ||
            ack.flowControlledStaffIdList?.length
          )
            throw new Error('DingTalk media not acknowledged')
        },
  }
}

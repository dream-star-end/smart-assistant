import { extname } from 'node:path'
import {
  type QQBot,
  type QQBotInboundMessage,
  type ReplyTarget,
  getMaxUploadSize,
  sanitizeFileName,
} from '@tencent-connect/qqbot-nodejs'
import { MSG_TYPE_QUOTE } from '@tencent-connect/qqbot-nodejs/protocol'
import {
  QQ_MEDIA_LARGE_DOWNLOAD_TIMEOUT_MS,
  QQ_MEDIA_SMALL_DOWNLOAD_TIMEOUT_MS,
  type QqInboundAttachment,
  QqMediaTooLarge,
  downloadQqMedia,
  normalizeAttachment,
} from '../qqbot/mediaIngest.js'
import { normalizeQqMediaKind, qqMediaFileType } from '../qqbot/outboundMedia.js'
import { type InboundMedia, MediaTooLarge, type OutboundMedia } from './protocol.js'

// Don't expose signed URLs to the model. Only the hub may start a transfer,
// after pairing and the binding's current revision have both been verified.
function inbound(
  a: QqInboundAttachment,
  binding: AbortSignal,
  fetchMedia: typeof downloadQqMedia,
): InboundMedia {
  const source = normalizeAttachment(a)
  const { originalName, extension, mimeType, voiceText } = source
  // The SDK classifies ordinary audio/* file uploads as voice too.
  // Do not send them to speech recognition solely on the strength of a MIME.
  const kind =
    source.kind === 'voice' && a.content_type !== 'voice' && !a.voice_wav_url && !voiceText
      ? 'file'
      : source.kind
  const ext = extname(originalName)
  const filename =
    ext.toLowerCase() === `.${extension}`
      ? originalName
      : `${originalName.slice(0, originalName.length - ext.length)}.${extension}`
  const size = a.size
  return {
    kind,
    filename,
    mimeType,
    voiceText,
    size,
    async download(signal, maxBytes) {
      const limit = Math.min(maxBytes, source.maxBytes)
      if (
        !Number.isSafeInteger(limit) ||
        limit <= 0 ||
        (size !== undefined && (!Number.isSafeInteger(size) || size < 0 || size > limit))
      )
        throw new MediaTooLarge('QQ attachment exceeds size limit')
      const stop = AbortSignal.any([binding, signal])
      stop.throwIfAborted()
      const content = await fetchMedia(source.url, {
        maxBytes: limit,
        label: kind,
        signal: stop,
        timeoutMs:
          kind === 'image' || kind === 'voice'
            ? QQ_MEDIA_SMALL_DOWNLOAD_TIMEOUT_MS
            : QQ_MEDIA_LARGE_DOWNLOAD_TIMEOUT_MS,
      }).catch((err) => {
        if (err instanceof QqMediaTooLarge) throw new MediaTooLarge()
        throw err
      })
      stop.throwIfAborted()
      return content
    },
  }
}

async function send(bot: QQBot, target: ReplyTarget, file: OutboundMedia, stop: AbortSignal) {
  stop.throwIfAborted()
  const fileName = sanitizeFileName(file.filename)
  const fileType = qqMediaFileType(normalizeQqMediaKind(file.kind, fileName))
  if (!file.content.length) throw new Error('QQ media size invalid')
  if (file.content.length > getMaxUploadSize(fileType)) throw new MediaTooLarge()
  // Never use srvSendMsg or bot.sendMedia: a binding may be revoked while
  // multipart upload is in progress. Recheck before spending a passive reply.
  const uploaded = await bot.uploadMedia({
    target,
    fileType,
    fileName,
    buffer: file.content,
    srvSendMsg: false,
  })
  stop.throwIfAborted()
  if (!uploaded?.file_info) throw new Error('QQ upload not acknowledged')
  const sent = await bot.send({ target, media: { file_info: uploaded.file_info } })
  if (!sent?.id) throw new Error('QQ media not acknowledged')
}

export function qqMedia(
  bot: QQBot,
  m: QQBotInboundMessage,
  binding: AbortSignal,
  fetchMedia = downloadQqMedia,
) {
  // Quote only what the platform attached to this event. No global ref cache
  // or lookups by arbitrary IDs that could mix C2C conversations.
  const first = m.msgElements?.[0]
  const quoted =
    (m.msgType === MSG_TYPE_QUOTE || m.refMsgIdx) &&
    (!m.refMsgIdx || !first?.msg_idx || m.refMsgIdx === first.msg_idx)
      ? first
      : undefined
  const quote = typeof quoted?.content === 'string' ? quoted.content.trim().slice(0, 2000) : ''
  const media: InboundMedia[] = []
  const seen = new Set<string>()
  for (const list of [m.attachments, quoted?.attachments]) {
    if (!Array.isArray(list)) continue
    for (const a of list) {
      if (!a || typeof a.url !== 'string' || !a.url || seen.has(a.url)) continue
      seen.add(a.url)
      if (media.length >= 6) break
      const item = inbound(
        {
          url: a.url,
          size: a.size,
          content_type:
            typeof a.content_type === 'string'
              ? a.content_type.trim().toLowerCase()
              : 'application/octet-stream',
          filename: typeof a.filename === 'string' ? a.filename : undefined,
          voice_wav_url: typeof a.voice_wav_url === 'string' ? a.voice_wav_url : undefined,
          asr_refer_text: typeof a.asr_refer_text === 'string' ? a.asr_refer_text : undefined,
        },
        binding,
        fetchMedia,
      )
      if (list === quoted?.attachments) item.quoted = true
      media.push(item)
    }
  }
  const target = m.replyTarget
  return {
    ...(media.length ? { media } : {}),
    ...(quote ? { quote } : {}),
    async sendMedia(file: OutboundMedia, signal: AbortSignal) {
      if (
        target.scope !== 'c2c' ||
        !target.msgId ||
        target.msgId !== m.messageId ||
        target.targetId !== m.senderId
      )
        throw new Error('QQ passive target mismatch')
      await send(bot, target, file, AbortSignal.any([binding, signal]))
    },
  }
}

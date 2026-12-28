import { decodeIlinkKey, normalizeAesKeyHex } from './iLinkMediaCodec.js'
import { ILINK_BASE_URL, ILINK_CDN_BASE_URL } from './iLinkWire.js'
import {
  WECHAT_IMAGE_MAX_BYTES, WECHAT_MEDIA_MAX_ATTACHMENTS, WECHAT_MEDIA_MAX_BYTES, sanitizeWechatFilename,
  type WechatImageAttachment, type WechatMediaAttachment, type WechatMediaKind,
} from './iLinkContent.js'
export {
  WECHAT_MEDIA_MAX_ATTACHMENTS, WECHAT_MEDIA_MAX_BYTES, decryptIlinkMediaBuffer, sanitizeWechatFilename,
  type WechatMediaKind, type WechatMediaAttachment, type DecryptedWechatMedia,
} from './iLinkContent.js'

export function extractIlinkMediaAttachments(raw: unknown): WechatMediaAttachment[] {
  const items = Array.isArray((raw as any)?.item_list) ? (raw as any).item_list : []
  const out: WechatMediaAttachment[] = []
  for (const item of items) {
    if (out.length >= WECHAT_MEDIA_MAX_ATTACHMENTS) break
    const type = Number((item as any)?.type)
    const att = extractMediaItem(type, item)
    if (att) out.push(att)
  }
  return out
}

export function extractIlinkImageAttachmentsCompat(raw: unknown): WechatImageAttachment[] {
  return extractIlinkMediaAttachments(raw)
    .filter((m) => m.kind === 'image')
    .map((m) => ({
      fullUrl: m.fullUrl,
      aesKeyHex: m.aesKeyHex,
      msgId: m.msgId,
      midSize: m.size,
    }))
}

function extractMediaItem(type: number, item: any): WechatMediaAttachment | null {
  if (type === 2) {
    const image = item?.image_item
    if (!image || typeof image !== 'object') return null
    const media = mediaObject(image.media)
    return buildAttachment('image', type, media, {
      aesKeyHex: extractAesKeyHex(image.aeskey, media.aes_key),
      msgId: optionalString(image.msg_id ?? item?.msg_id),
      size: optionalPositiveNumber(image.mid_size ?? image.hd_size),
      fileName: optionalString(image.file_name) ?? optionalString(image.name),
    })
  }

  if (type === 3) {
    const voice = item?.voice_item
    if (!voice || typeof voice !== 'object') return null
    const media = mediaObject(voice.media)
    return buildAttachment('voice', type, media, {
      aesKeyHex: extractAesKeyHex(undefined, media.aes_key),
      msgId: optionalString(voice.msg_id ?? item?.msg_id),
      size: optionalPositiveNumber(voice.len ?? voice.size),
      fileName: optionalString(voice.file_name) ?? defaultVoiceFilename(voice.encode_type),
      voiceText: optionalString(voice.text),
      voiceEncodeType: optionalPositiveNumber(voice.encode_type),
      voicePlaytimeMs: optionalPositiveNumber(voice.playtime),
    })
  }

  if (type === 4) {
    const file = item?.file_item
    if (!file || typeof file !== 'object') return null
    const media = mediaObject(file.media)
    return buildAttachment('file', type, media, {
      aesKeyHex: extractAesKeyHex(undefined, media.aes_key),
      msgId: optionalString(file.msg_id ?? item?.msg_id),
      size: optionalPositiveNumber(file.len ?? file.size),
      fileName: optionalString(file.file_name) ?? 'wechat-file.bin',
    })
  }

  if (type === 5) {
    const video = item?.video_item
    if (!video || typeof video !== 'object') return null
    const media = mediaObject(video.media)
    return buildAttachment('video', type, media, {
      aesKeyHex: extractAesKeyHex(undefined, media.aes_key),
      msgId: optionalString(video.msg_id ?? item?.msg_id),
      size: optionalPositiveNumber(video.video_size ?? video.len ?? video.size),
      fileName: optionalString(video.file_name) ?? 'wechat-video.mp4',
    })
  }
  return null
}

function buildAttachment(
  kind: WechatMediaKind,
  rawType: number,
  media: Record<string, unknown>,
  fields: Omit<Partial<WechatMediaAttachment>, 'kind' | 'fullUrl' | 'rawType' | 'aesKeyHex'> & {
    aesKeyHex?: string | null
  },
): WechatMediaAttachment | null {
  const fullUrl = extractMediaUrl(media)
  const aesKeyHex = fields.aesKeyHex ?? null
  if (!fullUrl || !aesKeyHex) return null
  return {
    kind,
    rawType,
    fullUrl,
    aesKeyHex,
    fileName: fields.fileName ? sanitizeWechatFilename(fields.fileName) : undefined,
    size: fields.size,
    msgId: fields.msgId,
    voiceText: fields.voiceText,
    voiceEncodeType: fields.voiceEncodeType,
    voicePlaytimeMs: fields.voicePlaytimeMs,
  }
}

function mediaObject(media: unknown): Record<string, unknown> {
  return media && typeof media === 'object' && !Array.isArray(media)
    ? (media as Record<string, unknown>)
    : {}
}

export function extractMediaUrl(media: Record<string, unknown>): string | null {
  const direct = optionalString(media.full_url ?? media.url)
  if (direct) return direct
  const encryptedQuery = optionalString(media.encrypt_query_param)
  if (!encryptedQuery) return null
  return `${ILINK_CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(encryptedQuery)}`
}

function extractAesKeyHex(directHex: unknown, encoded: unknown): string | null {
  return normalizeAesKeyHex(optionalString(directHex)) ?? decodeIlinkKey(optionalString(encoded))
}

function optionalString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function optionalPositiveNumber(v: unknown): number | undefined {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

function defaultVoiceFilename(encodeType: unknown): string {
  const n = Number(encodeType)
  if (n === 6) return 'wechat-voice.silk'
  if (n === 7) return 'wechat-voice.mp3'
  if (n === 1) return 'wechat-voice.wav'
  if (n === 5) return 'wechat-voice.amr'
  if (n === 8) return 'wechat-voice.ogg'
  return 'wechat-voice.bin'
}

export function legacyIlinkDownloadUrl(encryptedQueryParam: string): string {
  return `${ILINK_BASE_URL}/c2c/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`
}

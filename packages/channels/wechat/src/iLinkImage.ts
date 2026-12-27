import { decodeIlinkKey, normalizeAesKeyHex } from './iLinkMediaCodec.js'
import { ILINK_BASE_URL } from './iLinkWire.js'

import { WECHAT_IMAGE_MAX_ATTACHMENTS, type WechatImageAttachment } from './iLinkContent.js'
export {
  WECHAT_IMAGE_MAX_ATTACHMENTS, WECHAT_IMAGE_MAX_BYTES, decryptIlinkImageBuffer, detectRasterImage,
  type RasterImageExtension, type WechatImageAttachment, type DecryptedWechatImage,
} from './iLinkContent.js'

export function extractIlinkImageAttachments(raw: unknown): WechatImageAttachment[] {
  const items = Array.isArray((raw as any)?.item_list) ? (raw as any).item_list : []
  const out: WechatImageAttachment[] = []
  for (const item of items) {
    if (out.length >= WECHAT_IMAGE_MAX_ATTACHMENTS) break
    if (Number((item as any)?.type) !== 2) continue
    const image = (item as any)?.image_item
    if (!image || typeof image !== 'object') continue
    const media = image.media && typeof image.media === 'object' ? image.media : {}
    const fullUrl = extractIlinkImageUrl(media)
    const aesKeyHex = normalizeAesKeyHex(optionalString(image.aeskey)) ?? decodeIlinkKey(optionalString(media.aes_key))
    if (!fullUrl || !aesKeyHex) continue
    out.push({
      fullUrl,
      aesKeyHex,
      msgId: optionalString(image.msg_id),
      midSize: optionalPositiveNumber(image.mid_size),
      thumbSize: optionalPositiveNumber(image.thumb_size),
      thumbWidth: optionalPositiveNumber(image.thumb_width),
      thumbHeight: optionalPositiveNumber(image.thumb_height),
    })
  }
  return out
}

function extractIlinkImageUrl(media: any): string | null {
  const direct = optionalString(media.full_url)
  if (direct) return direct
  const encryptedQuery = optionalString(media.encrypt_query_param)
  if (!encryptedQuery) return null
  return `${ILINK_BASE_URL}/c2c/download?encrypted_query_param=${encodeURIComponent(encryptedQuery)}`
}

function optionalString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function optionalPositiveNumber(v: unknown): number | undefined {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

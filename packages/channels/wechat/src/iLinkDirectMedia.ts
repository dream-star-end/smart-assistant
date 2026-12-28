import { extractIlinkText } from './iLink.js'
import {
  WECHAT_IMAGE_MAX_BYTES,
  WECHAT_MEDIA_MAX_ATTACHMENTS,
  WECHAT_MEDIA_MAX_BYTES,
  type WechatMediaKind,
  detectIsoStillImage,
  decryptIlinkMediaBuffer,
  detectRasterImage,
} from './iLinkContent.js'
import { extractIlinkMediaAttachments, extractMediaUrl } from './iLinkMedia.js'
import { ILINK_CDN_UPLOAD_TIMEOUT_MS } from './iLinkSend.js'
import { downloadIlinkCdn } from './iLinkWire.js'

export interface IlinkDirectMedia {
  readonly kind: WechatMediaKind
  readonly filename?: string
  readonly size?: number
  readonly voiceText?: string
  readonly quoted?: boolean
  readonly textOffset?: number
  download(signal: AbortSignal, maxBytes: number): Promise<Buffer>
}

interface Item {
  type?: number
  image_item?: { aeskey?: string; media?: Record<string, unknown> }
  ref_msg?: { title?: string; message_item?: Item }
}

const mediaKinds: Record<number, WechatMediaKind> = {
  2: 'image',
  3: 'voice',
  4: 'file',
  5: 'video',
}

// Bind the provider's key and address to a deferred operation. Never put them
// in the host's visible attachment record or pass them to the model.
function directMedia(item: Item, kind: WechatMediaKind, binding: AbortSignal): IlinkDirectMedia {
  const [ref] = extractIlinkMediaAttachments({ item_list: [item] })
  // WeChat also emits unencrypted photos. A malformed supplied key must not
  // cause a downgrade to plaintext; a keyless download still needs image magic.
  const image = kind === 'image' ? item.image_item : undefined
  const plainUrl =
    image?.media && !image.aeskey && !image.media.aes_key ? extractMediaUrl(image.media) : undefined
  return {
    kind,
    filename: ref?.fileName,
    // Image/video sizes on the wire may include padding; don't mistake
    // them for the exact plaintext size when checking the user's quota.
    size: kind === 'file' || kind === 'voice' ? ref?.size : undefined,
    voiceText: ref?.voiceText,
    async download(signal, maxBytes) {
      const combined = AbortSignal.any([
        binding,
        signal,
        AbortSignal.timeout(ILINK_CDN_UPLOAD_TIMEOUT_MS),
      ])
      combined.throwIfAborted()
      const limit = Math.min(
        maxBytes,
        kind === 'image' ? WECHAT_IMAGE_MAX_BYTES : WECHAT_MEDIA_MAX_BYTES,
      )
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new RangeError('invalid iLink media limit')
      if (!ref) {
        if (!plainUrl) throw new Error('missing iLink media reference')
        const photo = await downloadIlinkCdn(plainUrl, combined, limit)
        if (!detectRasterImage(photo) && !detectIsoStillImage(photo))
          throw new Error('invalid iLink photo')
        return photo
      }
      // CDN ciphertext includes up to one block of padding.
      if (ref.size && ref.size > limit + 16) throw new RangeError('iLink media exceeds limit')
      const encrypted = await downloadIlinkCdn(ref.fullUrl, combined, limit + 16)
      const data = decryptIlinkMediaBuffer(encrypted, ref.aesKeyHex, ref)
      if (data.buffer.length > limit) throw new RangeError('iLink media exceeds limit')
      if (kind === 'image' && !detectRasterImage(data.buffer) && !detectIsoStillImage(data.buffer))
        throw new Error('invalid iLink photo')
      return data.buffer
    },
  }
}

export function directContent(raw: unknown, binding: AbortSignal) {
  const items: Item[] = Array.isArray(raw) ? raw : []
  const media: IlinkDirectMedia[] = []
  const text: string[] = []
  let quote: string | undefined
  const add = (item: Item, quoted: boolean) => {
    const kind = mediaKinds[Number(item?.type)]
    const words = extractIlinkText({ item_list: [item] })
    if (!kind) {
      if (!quoted && words) text.push(words)
      return
    }
    // Keep one excess item so the host can report the limit instead of
    // silently dropping an attachment. A transcript-only voice is usable text.
    if (media.length > WECHAT_MEDIA_MAX_ATTACHMENTS) return
    const part = directMedia(item, kind, binding)
    if (kind === 'voice' && words && !part.voiceText) {
      // A transcription isn't explicit confirmation or a typed pairing code.
      if (!quoted) text.push(`[语音转写] ${words}`)
    } else
      media.push(
        quoted ? { ...part, quoted: true } : { ...part, textOffset: text.join('\n').length },
      )
  }
  for (const item of items) {
    add(item, false)
    const ref = item?.ref_msg
    if (!ref || quote) continue
    const title = typeof ref.title === 'string' ? ref.title.trim() : ''
    const quoted = ref.message_item
    const body = quoted && extractIlinkText({ item_list: [quoted] })
    quote =
      [title, body !== title ? body : ''].filter(Boolean).join(' | ') ||
      (quoted && mediaKinds[Number(quoted.type)] ? '[引用附件]' : '[引用内容不可用]')
    if (quoted) add(quoted, true)
  }
  return {
    text: text.join('\n'),
    ...(media.length ? { media } : {}),
    ...(quote ? { quote } : {}),
  }
}

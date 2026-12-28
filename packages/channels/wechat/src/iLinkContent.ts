/** Shared input bounds, decrypted attachment types and content detection.
 * The inbound channel retains event parsing; the Master needs only these bytes. */
import { decryptIlinkPayload, normalizeAesKeyHex } from './iLinkMediaCodec.js'

export const WECHAT_IMAGE_MAX_ATTACHMENTS = 5
export const WECHAT_IMAGE_MAX_BYTES = 20 * 1024 * 1024

export type RasterImageExtension = 'png' | 'jpg' | 'gif' | 'webp'

export interface WechatImageAttachment {
  fullUrl: string
  aesKeyHex: string
  msgId?: string
  midSize?: number
  thumbSize?: number
  thumbWidth?: number
  thumbHeight?: number
}

export interface DecryptedWechatImage {
  buffer: Buffer
  ext: RasterImageExtension
  mimeType: string
}


export type WechatMediaKind = 'image' | 'voice' | 'video' | 'file'

export const WECHAT_MEDIA_MAX_ATTACHMENTS = WECHAT_IMAGE_MAX_ATTACHMENTS
export const WECHAT_MEDIA_MAX_BYTES = 100 * 1024 * 1024

export interface WechatMediaAttachment {
  kind: WechatMediaKind
  fullUrl: string
  aesKeyHex: string
  fileName?: string
  size?: number
  msgId?: string
  mimeType?: string
  voiceText?: string
  voiceEncodeType?: number
  voicePlaytimeMs?: number
  rawType?: number
}

export interface DecryptedWechatMedia {
  kind: WechatMediaKind
  buffer: Buffer
  ext: string
  mimeType: string
  filename: string
}

export function decryptIlinkImageBuffer(
  encrypted: Buffer,
  aesKeyHex: string,
): DecryptedWechatImage {
  const normalizedKey = normalizeAesKeyHex(aesKeyHex)
  if (!normalizedKey) throw new Error('invalid WeChat image aes key')
  if (encrypted.length <= 0) throw new Error('empty encrypted WeChat image')
  // The limits apply to user-visible bytes, not the CDN's final padding block.
  if (encrypted.length > WECHAT_IMAGE_MAX_BYTES + 16) {
    throw new RangeError('encrypted WeChat image exceeds size limit')
  }

  const decrypted = decryptIlinkPayload(encrypted, normalizedKey)
  if (decrypted.length <= 0) throw new Error('empty decrypted WeChat image')
  if (decrypted.length > WECHAT_IMAGE_MAX_BYTES) {
    throw new RangeError('decrypted WeChat image exceeds size limit')
  }
  const detected = detectRasterImage(decrypted)
  if (!detected) throw new Error('decrypted WeChat image is not a supported raster image')
  return { buffer: decrypted, ext: detected.ext, mimeType: detected.mimeType }
}

// ISO BMFF encodes still-image containers with the same ftyp header as MP4.
// Look only at brands inside that box, never the version or the media payload.
export function detectIsoStillImage(buf: Buffer): 'heic' | 'avif' | 'heif' | undefined {
  if (buf.length < 16 || buf.toString('latin1', 4, 8) !== 'ftyp') return
  const size = buf.readUInt32BE(0)
  if (size < 16 || size > buf.length || size % 4) return
  const major = buf.toString('latin1', 8, 12)
  if (major === 'avif' || major === 'avis') return 'avif'
  if (/^hei[cxms]$|^hev[cxms]$/.test(major)) return 'heic'
  let generic = major === 'mif1' || major === 'msf1' || major === 'heif'
  for (let offset = 16; offset < Math.min(size, 1024); offset += 4) {
    const brand = buf.toString('latin1',offset,offset+4)
    if (brand === 'avif' || brand === 'avis') return 'avif'
    if (/^hei[cxms]$|^hev[cxms]$/.test(brand)) return 'heic'
    if (brand === 'mif1' || brand === 'msf1' || brand === 'heif') generic = true
  }
  return generic ? 'heif' : undefined
}

export function detectRasterImage(
  buf: Buffer,
): { ext: RasterImageExtension; mimeType: string } | null {
  if (
    buf.length >= 8 &&
    buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return { ext: 'png', mimeType: 'image/png' }
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mimeType: 'image/jpeg' }
  }
  if (buf.length >= 6) {
    const sig = buf.subarray(0, 6).toString('ascii')
    if (sig === 'GIF87a' || sig === 'GIF89a') return { ext: 'gif', mimeType: 'image/gif' }
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mimeType: 'image/webp' }
  }
  return null
}

export function decryptIlinkMediaBuffer(
  encrypted: Buffer,
  aesKeyHex: string,
  attachment: Pick<WechatMediaAttachment, 'kind' | 'fileName' | 'voiceEncodeType'>,
): DecryptedWechatMedia {
  const normalizedKey = normalizeAesKeyHex(aesKeyHex)
  if (!normalizedKey) throw new Error('invalid WeChat media aes key')
  if (encrypted.length <= 0) throw new Error('empty encrypted WeChat media')
  if (encrypted.length > WECHAT_MEDIA_MAX_BYTES + 16) {
    throw new RangeError('encrypted WeChat media exceeds size limit')
  }
  const decrypted = decryptIlinkPayload(encrypted, normalizedKey)
  if (decrypted.length <= 0) throw new Error('empty decrypted WeChat media')
  if (decrypted.length > WECHAT_MEDIA_MAX_BYTES) {
    throw new RangeError('decrypted WeChat media exceeds size limit')
  }

  const detected = detectMedia(decrypted, attachment)
  const filename = safeFilenameWithExt(attachment.fileName, detected.ext, attachment.kind)
  return {
    kind: attachment.kind,
    buffer: decrypted,
    ext: detected.ext,
    mimeType: detected.mimeType,
    filename,
  }
}

function detectMedia(
  buf: Buffer,
  attachment: Pick<WechatMediaAttachment, 'kind' | 'fileName' | 'voiceEncodeType'>,
): { ext: string; mimeType: string } {
  const image = detectRasterImage(buf)
  if (image) return image
  const still = detectIsoStillImage(buf)
  if (still) return { ext: still, mimeType: `image/${still}` }
  const magic = detectByMagic(buf)
  if (magic) return magic
  const byName = detectByFilename(attachment.fileName)
  if (byName) return byName
  if (attachment.kind === 'voice') {
    const voice = detectVoiceByEncodeType(attachment.voiceEncodeType)
    if (voice) return voice
  }
  if (attachment.kind === 'video') return { ext: 'mp4', mimeType: 'video/mp4' }
  return { ext: 'bin', mimeType: 'application/octet-stream' }
}

function detectByMagic(buf: Buffer): { ext: string; mimeType: string } | null {
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    return { ext: 'mp4', mimeType: 'video/mp4' }
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS') {
    return { ext: 'ogg', mimeType: 'audio/ogg' }
  }
  if (buf.length >= 3 && buf.subarray(0, 3).toString('ascii') === 'ID3') {
    return { ext: 'mp3', mimeType: 'audio/mpeg' }
  }
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0) {
    return { ext: 'mp3', mimeType: 'audio/mpeg' }
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return { ext: 'wav', mimeType: 'audio/wav' }
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === '%PDF') {
    return { ext: 'pdf', mimeType: 'application/pdf' }
  }
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    return { ext: 'zip', mimeType: 'application/zip' }
  }
  return null
}

function detectByFilename(filename: string | undefined): { ext: string; mimeType: string } | null {
  const ext = safeExt(filename)
  if (!ext) return null
  const imageExts: Record<string, RasterImageExtension> = { jpeg: 'jpg', jpg: 'jpg', png: 'png', gif: 'gif', webp: 'webp' }
  if (imageExts[ext]) return { ext: imageExts[ext], mimeType: `image/${imageExts[ext] === 'jpg' ? 'jpeg' : imageExts[ext]}` }
  const map: Record<string, string> = {
    mp4: 'video/mp4',
    mov: 'video/quicktime',
    webm: 'video/webm',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    oga: 'audio/ogg',
    silk: 'audio/silk',
    amr: 'audio/amr',
    pdf: 'application/pdf',
    txt: 'text/plain',
    csv: 'text/csv',
    json: 'application/json',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    zip: 'application/zip',
  }
  return map[ext] ? { ext, mimeType: map[ext]! } : null
}

function detectVoiceByEncodeType(encodeType: number | undefined): { ext: string; mimeType: string } | null {
  if (encodeType === 6) return { ext: 'silk', mimeType: 'audio/silk' }
  if (encodeType === 7) return { ext: 'mp3', mimeType: 'audio/mpeg' }
  if (encodeType === 1) return { ext: 'wav', mimeType: 'audio/wav' }
  if (encodeType === 5) return { ext: 'amr', mimeType: 'audio/amr' }
  if (encodeType === 8) return { ext: 'ogg', mimeType: 'audio/ogg' }
  return null
}

function safeExt(filename: string | undefined): string {
  const base = sanitizeWechatFilename(filename ?? '')
  const idx = base.lastIndexOf('.')
  if (idx < 0 || idx === base.length - 1) return ''
  return base.slice(idx + 1).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12)
}

export function sanitizeWechatFilename(input: string): string {
  const base = input.split(/[\\/]/).pop()?.trim() || 'wechat-media'
  // Replace only ASCII C0 controls, not non-ASCII whitespace or C1.
  let cleaned = ''
  for (const ch of base) cleaned += ch.charCodeAt(0) < 32 ? '_' : ch
  const safe = cleaned.replace(/[<>:"|?*]/g, '_').replace(/\s+/g, ' ').trim()
  const collapsed = safe.replace(/\.+/g, '.').replace(/^\.+/, '')
  // A ZIP signature alone cannot identify an Office format. Keep the extension
  // even when a long name needs shortening for the provider.
  const suffix = collapsed.match(/\.[a-z0-9]{1,12}$/i)?.[0] ?? ''
  if (collapsed.length > 120) return `${collapsed.slice(0, 120 - suffix.length)}${suffix}`
  return collapsed || 'wechat-media'
}

function safeFilenameWithExt(input: string | undefined, ext: string, kind: WechatMediaKind): string {
  const fallback = kind === 'image' ? `wechat-image.${ext}` : kind === 'voice' ? `wechat-voice.${ext}` : kind === 'video' ? `wechat-video.${ext}` : `wechat-file.${ext}`
  const safe = sanitizeWechatFilename(input ?? fallback)
  const currentExt = safeExt(safe)
  if (currentExt) return safe
  return `${safe}.${ext}`
}

// Backward compatibility for existing image fallback URLs that used
// ilinkai.weixin.qq.com/c2c/download before the CDN base was documented.

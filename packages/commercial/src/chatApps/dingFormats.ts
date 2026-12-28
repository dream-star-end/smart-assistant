import { extname } from 'node:path'
import type { dingClient } from '../transport/dingMedia.js'
import { MediaTooLarge, type OutboundMedia } from './protocol.js'

export class UnsupportedDingFormat extends Error {}

// Read metadata only; do not spawn decoders on the service host. Failed or
// unsupported metadata takes the same fallback path as an unsupported format.
function amrMilliseconds(data: Buffer) {
  if (data.toString('latin1', 0, 6) !== '#!AMR\n') return
  // RFC 4867 AMR-NB storage frame sizes, including the frame header.
  const sizes = [13, 14, 16, 18, 20, 21, 27, 32, 6, 7, 6, 6, 0, 0, 0, 1]
  let ms = 0
  for (let i = 6; i < data.length; ) {
    const size = sizes[(data[i] >> 3) & 15]
    if (!size || data[i] & 0x83 || i + size > data.length) return
    i += size
    ms += 20
  }
  return ms
}

function box(data: Buffer, name: string) {
  for (let i = 0, count = 0; i + 8 <= data.length && count < 1024; count++) {
    const size = data.readUInt32BE(i)
    if (size < 8 || size > data.length - i) return
    if (data.toString('latin1', i + 4, i + 8) === name) return data.subarray(i + 8, i + size)
    i += size
  }
}

function mp4Seconds(data: Buffer) {
  if (data.toString('latin1', 4, 8) !== 'ftyp') return
  const moov = box(data, 'moov')
  const head = moov && box(moov, 'mvhd')
  if (!head || head[0] > 1 || head.length < (head[0] === 1 ? 32 : 20)) return
  const scale = head.readUInt32BE(head[0] ? 20 : 12)
  const ticks = head[0] ? Number(head.readBigUInt64BE(24)) : head.readUInt32BE(16)
  if (!scale || !ticks || !Number.isSafeInteger(ticks) || (!head[0] && ticks === 0xffffffff)) return
  return Math.ceil(ticks / scale)
}

// The video template requires a cover. A small two-colour 320×180 play icon
// avoids leaking the video or a temporary, signed URL to a conversion service.
const cover = {
  filename: 'play.png',
  mimeType: 'image/png',
  content: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAUAAAAC0AQMAAADfKmdSAAAABlBMVEU1RGf////67DjwAAAAvklEQVR4nO3WsQ3CUBAEUUqnNEqhBEICxCC7gueEaCceWV7v97+73cYYY4wxxv95qPhU8a3iR8VYvKuoaXqpqGn6qqhpCktM0xSWmKYpLDFNU1himqawxDTNIVKJaZpDpBLTNIdIJaZpTlFKTNOcopSYpjlFKfHaE/kdOTV/R22Gu+bTw+eRTzj/M+Jd+q/5puC7h28z8q7cuHyH81TgOaOTi2chT1ee17wB8E6Bnu89vEnxbsbb3hhjjDHGIH7GitVrjYnPIAAAAABJRU5ErkJggg==',
    'base64',
  ),
}

export async function dingTemplate(
  client: ReturnType<typeof dingClient>,
  file: OutboundMedia,
  signal: AbortSignal,
) {
  const { kind, content, filename } = file
  const ext = extname(filename).slice(1).toLowerCase()
  if (!content.length || filename.length > 255 || /[\\/\r\n\0]/.test(filename))
    throw new Error('invalid attachment')
  if (content.length > (kind === 'voice' ? 2 : 20) * 1024 * 1024) throw new MediaTooLarge()
  signal.throwIfAborted()
  const upload = () => client.upload(kind, file, signal)
  if (kind === 'image' && ['jpg', 'jpeg', 'png', 'gif', 'bmp'].includes(ext)) {
    return { msgKey: 'sampleImageMsg', msgParam: JSON.stringify({ photoURL: await upload() }) }
  }
  if (kind === 'file' && ['xlsx', 'pdf', 'zip', 'rar', 'doc', 'docx'].includes(ext)) {
    return {
      msgKey: 'sampleFile',
      msgParam: JSON.stringify({ mediaId: await upload(), fileName: filename, fileType: ext }),
    }
  }
  if (kind === 'voice' && ext === 'amr') {
    const duration = amrMilliseconds(content)
    if (duration)
      return {
        msgKey: 'sampleAudio',
        msgParam: JSON.stringify({ mediaId: await upload(), duration: String(duration) }),
      }
  }
  if (kind === 'video' && ext === 'mp4') {
    const duration = mp4Seconds(content)
    if (duration) {
      const videoMediaId = await upload()
      signal.throwIfAborted()
      const picMediaId = await client.upload('image', cover, signal)
      return {
        msgKey: 'sampleVideo',
        msgParam: JSON.stringify({
          videoMediaId,
          picMediaId,
          videoType: 'mp4',
          duration: String(duration),
        }),
      }
    }
  }
  throw new UnsupportedDingFormat('unsupported DingTalk media format')
}

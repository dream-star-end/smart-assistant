import { trimPost } from './mediaLayout.js'
import { isRecord } from '@openclaude/kernel'
import { downloadWecomMedia } from './mediaDownload.js'
import { type InboundMedia, MediaTooLarge, type OutboundMedia } from './protocol.js'

type Entry = Record<string, unknown>

// WeCom includes quotes inline. Only parse the quoted body once and never
// download until the hub has checked the current sender and binding.
export function wecomInbound(message: Entry, binding: AbortSignal, download = downloadWecomMedia) {
  const media: InboundMedia[] = []
  const seen = new Set<string>()
  function parse(body: Entry, quoted = false) {
    const start = media.length
    const parts =
      body.msgtype === 'mixed' && isRecord(body.mixed) && Array.isArray(body.mixed.msg_item)
        ? body.mixed.msg_item
        : [body]
    let text = ''
    function add(line: string) {
      text += text ? `\n${line}` : line
    }
    for (const item of parts) {
      if (!isRecord(item)) continue
      const kind = item.msgtype ?? 'text'
      if (kind === 'text' && isRecord(item.text) && typeof item.text.content === 'string') {
        add(item.text.content)
      } else if (
        kind === 'voice' &&
        isRecord(item.voice) &&
        typeof item.voice.content === 'string'
      ) {
        // Only the transcript is delivered, not an audio download.
        if (item.voice.content.trim()) add(`[语音转写] ${item.voice.content.trim()}`)
      } else if (kind === 'image' || kind === 'video' || kind === 'file') {
        // Keep an overflow marker (sixth asset) for the common five-file limit.
        if (media.length >= 6) continue
        const raw = item[kind]
        const source = isRecord(raw) ? raw : {}
        const { url, aeskey, filename } = source
        if (typeof url === 'string' && url) {
          if (seen.has(url)) continue
          seen.add(url)
        }
        const attachment: InboundMedia = {
          kind,
          textOffset: text.length,
          ...(quoted ? { quoted: true } : {}),
          filename: typeof filename === 'string' ? filename : undefined,
          async download(stop, maxBytes) {
            const signal = AbortSignal.any([binding, stop, AbortSignal.timeout(30_000)])
            signal.throwIfAborted()
            try {
              const result = await download({ url, aeskey }, signal, maxBytes)
              signal.throwIfAborted()
              attachment.filename ||= result.filename
              return result.content
            } catch (err) {
              if (err instanceof RangeError) throw new MediaTooLarge()
              throw err
            }
          },
        }
        media.push(attachment)
      }
    }
    return trimPost(text, media.slice(start))
  }
  const text = parse(message)
  const quote = isRecord(message.quote) ? parse(message.quote, true) : ''
  return { text, ...(quote ? { quote } : {}), ...(media.length ? { media } : {}) }
}

const MiB = 1024 * 1024
function uploadType({ kind, filename, content }: OutboundMedia) {
  if (content.length > 20 * MiB) throw new MediaTooLarge()
  if (content.length < 5) throw new Error('WeCom upload too small')
  if (kind === 'image' && content.length <= 10 * MiB && /\.(png|jpe?g|gif)$/i.test(filename))
    return 'image'
  if (kind === 'video' && content.length <= 10 * MiB && /\.mp4$/i.test(filename)) return 'video'
  if (kind === 'voice' && content.length <= 2 * MiB && /\.amr$/i.test(filename)) return 'voice'
  return 'file'
}

// Long-connection uploads (101463). Only the final response is visible;
// never replay it on a timeout or route it to an unrelated active chat.
export async function sendWecomMedia(
  file: OutboundMedia,
  signal: AbortSignal,
  request: (command: string, body: object) => Promise<unknown>,
) {
  signal.throwIfAborted()
  const { filename, content } = file
  if (!filename || Buffer.byteLength(filename) > 256) throw new Error('Invalid WeCom filename')
  const type = uploadType(file)
  const chunk = 512 * 1024
  const total = Math.ceil(content.length / chunk)
  const init = await request('aibot_upload_media_init', {
    type,
    filename,
    total_size: content.length,
    total_chunks: total,
  })
  if (!isRecord(init) || typeof init.upload_id !== 'string' || !init.upload_id)
    throw new Error('WeCom upload unavailable')
  const upload_id = init.upload_id
  for (let index = 0; index < total; index++) {
    signal.throwIfAborted()
    const bytes = content.subarray(index * chunk, (index + 1) * chunk)
    await request('aibot_upload_media_chunk', {
      upload_id,
      chunk_index: index,
      base64_data: bytes.toString('base64'),
    })
  }
  signal.throwIfAborted()
  const finish = await request('aibot_upload_media_finish', { upload_id })
  if (
    !isRecord(finish) ||
    typeof finish.media_id !== 'string' ||
    !finish.media_id ||
    (finish.type !== undefined && finish.type !== type)
  )
    throw new Error('WeCom media unavailable')
  signal.throwIfAborted()
  // Send media via independent aibot_send_msg (fresh req_id) so an in-flight
  // stream card on the callback req_id is never collided with or locked uncertain.
  await request('aibot_send_msg', { msgtype: type, [type]: { media_id: finish.media_id } })
}

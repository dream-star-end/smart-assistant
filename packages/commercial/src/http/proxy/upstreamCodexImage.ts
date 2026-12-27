// Provider response handling shared by native Image 2 jobs and the container relay.
// Request admission, billing and downstream HTTP status translation stay with each caller.
import sharp from 'sharp'

/** official_oauth 数据面的专用上游常量(方案 A3d/B5):代码内固定,不依赖
 *  OC_CODEX_UPSTREAM_BASE_URL env(那是 api_relay 遗产键,v5 部署已删)。
 *  对应容器 loopback base path = `${CODEX_RELAY_PREFIX}/backend-api/codex`
 *  (codexRelayBasePathForUpstream 既有拼法),与 gateway 侧
 *  CODEX_OFFICIAL_RELAY_BASE_PATH 常量成对 —— parity 由单测锁定。 */
export const CODEX_OFFICIAL_UPSTREAM_BASE_URL = 'https://chatgpt.com/backend-api/codex'

/** 把上游图片端点的失败归类成一个稳定、不泄漏原文的机器码,交给 gateway 本地化成
 * 人话文案(见 server.ts 图片编辑错误分支)。原始 body 从不透传给用户 —— 只依据其中
 * 的粗粒度关键词判类。5xx / 429 归为瞬时可重试;4xx 归为"请求被拒"的确定性失败。 */
export type ImageUpstreamFailureCode =
  | 'IMAGE_UPSTREAM_FAILED'
  | 'IMAGE_UPSTREAM_RATE_LIMITED'
  | 'IMAGE_UPSTREAM_REJECTED_FORMAT'
  | 'IMAGE_UPSTREAM_REJECTED_IMAGE'
  | 'IMAGE_UPSTREAM_REJECTED_MODERATION'
  | 'IMAGE_UPSTREAM_REJECTED'
export function classifyImageUpstreamFailure(status: number, bytes: Buffer): ImageUpstreamFailureCode {
  if (status === 429) return 'IMAGE_UPSTREAM_RATE_LIMITED'
  if (status >= 500) return 'IMAGE_UPSTREAM_FAILED'
  let body = ''
  try { body = bytes.toString('utf8').toLowerCase() } catch { body = '' }
  if (body.includes('content type') || body.includes('content-type')) return 'IMAGE_UPSTREAM_REJECTED_FORMAT'
  if (body.includes('invalid image') || body.includes('invalid_image') || body.includes('image data') || body.includes('image_file')) return 'IMAGE_UPSTREAM_REJECTED_IMAGE'
  if (body.includes('moderation') || body.includes('safety') || body.includes('flagged') || body.includes('content_policy')) return 'IMAGE_UPSTREAM_REJECTED_MODERATION'
  return 'IMAGE_UPSTREAM_REJECTED'
}

/** Retry only an explicit, short 429 Retry-After. 5xx is deliberately excluded:
 * the provider may have generated/billed an image before returning it and does
 * not offer an idempotency-key contract on this endpoint. */
export function image429RetryDelayMs(headers: Headers): number | null {
  const raw = headers.get('retry-after')?.trim()
  if (!raw || !/^\d+$/.test(raw)) return null
  const ms = Number(raw) * 1000
  return Number.isFinite(ms) && ms >= 0 && ms <= 2_000 ? Math.max(100, ms) : null
}

export async function waitForImageRetry(ms: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException('image request aborted', 'AbortError'))
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('image request aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export async function readBoundedResponseBody(response: Response, maxBytes = 64 * 1024 * 1024): Promise<Buffer> {
  const length = Number(response.headers.get('content-length') ?? '0')
  if (Number.isFinite(length) && length > maxBytes) throw new Error('image response body too large')
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new Error('image response body too large')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))
}

function jpegDimensions(data: Buffer): { width: number; height: number } | null {
  let offset = 2
  while (offset + 8 < data.length) {
    if (data[offset] !== 0xff) return null
    const marker = data[offset + 1]!
    offset += 2
    if (marker === 0xd8 || marker === 0xd9) continue
    const length = data.readUInt16BE(offset)
    if (length < 2 || offset + length > data.length) return null
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      return { height: data.readUInt16BE(offset + 3), width: data.readUInt16BE(offset + 5) }
    }
    offset += length
  }
  return null
}

export async function decodeValidatedImageBase64(encoded: string): Promise<Buffer | null> {
  if (encoded.length < 128 || encoded.length > 36_000_000 || encoded.length % 4 !== 0) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null
  const data = Buffer.from(encoded, 'base64')
  let dimensions: { width: number; height: number } | null = null
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && data.length >= 24) {
    dimensions = { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
  } else if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    dimensions = jpegDimensions(data)
  } else if (data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') {
    const kind = data.subarray(12, 16).toString('ascii')
    if (kind === 'VP8X' && data.length >= 30) {
      dimensions = {
        width: 1 + data.readUIntLE(24, 3),
        height: 1 + data.readUIntLE(27, 3),
      }
    } else if (kind === 'VP8 ' && data.length >= 30 && data[23] === 0x9d && data[24] === 0x01 && data[25] === 0x2a) {
      dimensions = { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff }
    } else if (kind === 'VP8L' && data.length >= 25 && data[20] === 0x2f) {
      const bits = data.readUInt32LE(21)
      dimensions = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
  }
  if (!dimensions || dimensions.width < 1 || dimensions.height < 1 || dimensions.width > 8192 || dimensions.height > 8192) return null
  try {
    const metadata = await sharp(data, { failOn: 'error' }).metadata()
    if (!metadata.width || !metadata.height || !['png', 'jpeg', 'webp'].includes(metadata.format ?? '')) return null
    if (metadata.width !== dimensions.width || metadata.height !== dimensions.height) return null
    return data
  } catch {
    return null
  }
}

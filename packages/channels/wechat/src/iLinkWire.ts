// iLink bot JSON and CDN octet uploads have distinct host, redirect, timeout,
// and header contracts. Never forward a bot token to the CDN.
import { randomBytes } from 'node:crypto'

export const ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com'
export const ILINK_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'
const ILINK_CDN_UPLOAD_URL = `${ILINK_CDN_BASE_URL}/upload`

export interface RequestOpts {
  method: 'GET' | 'POST'
  body?: unknown
  token?: string
  timeoutMs?: number
  signal?: AbortSignal
  query?: Record<string, string>
}

function randomWechatUin(): string {
  const n = randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(n), 'utf8').toString('base64')
}

export async function requestIlinkJson(endpoint: string, opts: RequestOpts, defaultTimeoutMs: number): Promise<any> {
  opts.signal?.throwIfAborted()
  const url = new URL(`${ILINK_BASE_URL}${endpoint}`)
  if (opts.query) for (const [k, v] of Object.entries(opts.query)) url.searchParams.set(k, v)

  const headers: Record<string, string> = {
    'iLink-App-ClientVersion': '1',
  }
  const rawBody = opts.body !== undefined ? JSON.stringify(opts.body) : undefined
  if (rawBody !== undefined) {
    headers['Content-Type'] = 'application/json'
    headers.AuthorizationType = 'ilink_bot_token'
    headers['X-WECHAT-UIN'] = randomWechatUin()
  }
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`

  const ctrl = new AbortController()
  const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const resp = await fetch(url.toString(), {
      method: opts.method,
      headers,
      body: rawBody,
      signal: opts.signal ? AbortSignal.any([ctrl.signal, opts.signal]) : ctrl.signal,
      ...(opts.token ? { redirect: 'error' as const } : {}),
    })
    const text = await resp.text()
    if (!resp.ok) throw new Error(`iLink HTTP ${resp.status}: ${text.slice(0, 400)}`)
    if (!text.trim()) return {}
    try {
      return JSON.parse(text)
    } catch {
      throw new Error(`iLink returned non-JSON: ${text.slice(0, 400)}`)
    }
  } finally {
    clearTimeout(timer)
  }
}

function extractIlinkUploadUrl(upload: any, filekey: string): string {
  const uploadFullUrl =
    typeof upload?.upload_full_url === 'string' ? upload.upload_full_url.trim() : ''
  if (uploadFullUrl) {
    return validateIlinkUploadUrl(uploadFullUrl)
  }

  const uploadParam = typeof upload?.upload_param === 'string' ? upload.upload_param.trim() : ''
  if (uploadParam) {
    const cdnUrl = new URL(ILINK_CDN_UPLOAD_URL)
    cdnUrl.searchParams.set('encrypted_query_param', uploadParam)
    cdnUrl.searchParams.set('filekey', filekey)
    return cdnUrl.toString()
  }

  throw new Error(
    `iLink getuploadurl returned no upload target (keys: ${summarizeIlinkResponseKeys(upload)})`,
  )
}

function validateIlinkUploadUrl(rawUrl: string): string {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error('iLink getuploadurl returned invalid upload_full_url')
  }

  const expected = new URL(ILINK_CDN_UPLOAD_URL)
  if (url.protocol !== 'https:') throw new Error('iLink CDN upload URL must use https')
  if (url.username || url.password || url.host !== expected.host || url.pathname !== expected.pathname) {
    throw new Error('iLink getuploadurl returned unexpected upload_full_url host/path')
  }
  if (!url.searchParams.get('encrypted_query_param') || !url.searchParams.get('filekey')) {
    throw new Error('iLink getuploadurl returned incomplete upload_full_url')
  }
  return rawUrl
}

function summarizeIlinkResponseKeys(resp: unknown): string {
  if (!resp || typeof resp !== 'object' || Array.isArray(resp)) return typeof resp
  const keys = Object.keys(resp)
  return keys.length ? keys.slice(0, 12).join(', ') : 'none'
}

export async function uploadIlinkEncryptedToCdn(
  upload: unknown,
  filekey: string,
  encrypted: Buffer,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted()
  const uploadUrl = extractIlinkUploadUrl(upload, filekey)
  const cdnUrl = new URL(validateIlinkUploadUrl(uploadUrl))

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(cdnUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(encrypted),
      redirect: 'manual',
      signal: signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal,
    })
    if (res.status >= 300 && res.status < 400) {
      throw new Error(`iLink CDN upload redirected unexpectedly: HTTP ${res.status}`)
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`iLink CDN upload failed: HTTP ${res.status}: ${text.slice(0, 200)}`)
    }
    const downloadParam = res.headers.get('x-encrypted-param')?.trim()
    if (!downloadParam) throw new Error('iLink CDN upload missing x-encrypted-param')
    return downloadParam
  } catch (err) {
    signal?.throwIfAborted()
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('iLink CDN upload timed out')
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

// Direct replies never visit sender-provided links. Only GET the known iLink
// download endpoints, without bot headers, and refuse redirects and large bodies.
export async function downloadIlinkCdn(
  raw: string,
  signal: AbortSignal,
  maxBytes: number,
): Promise<Buffer> {
  signal.throwIfAborted()
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('invalid iLink media URL')
  }
  if (
    url.protocol !== 'https:' || url.username || url.password || url.port ||
    !['novac2c.cdn.weixin.qq.com', 'cdn.weixin.qq.com', 'ilinkai.weixin.qq.com'].includes(url.hostname) ||
    url.pathname !== '/c2c/download'
  ) throw new Error('invalid iLink media destination')
  const res = await fetch(url.href, { method: 'GET', signal, redirect: 'error' })
  const declared = Number(res.headers.get('content-length'))
  if (!res.ok || !res.body || !Number.isSafeInteger(declared) || declared < 0 || declared > maxBytes) {
    await res.body?.cancel().catch(() => {})
    if (res.ok && declared > maxBytes) throw new RangeError('iLink media exceeds limit')
    throw new Error('iLink media unavailable')
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) throw new RangeError('iLink media exceeds limit')
      chunks.push(value)
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
  if (!size || (declared && declared !== size)) throw new Error('incomplete iLink media')
  return Buffer.concat(chunks, size)
}

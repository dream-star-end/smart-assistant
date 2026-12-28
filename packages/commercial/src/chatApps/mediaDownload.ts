import { Resolver } from 'node:dns/promises'
import { unwrapWecomMedia } from '../crypto/wecomMedia.js'
import { readBoundedMedia } from '../transport/boundedMedia.js'
import { type PinnedFetchDeps, pinnedHttpsFetch } from '../transport/validatedOrigin.js'

// Only WeCom/Weixin CDN hosts, with HTTPS, vetted public IPs and no redirects.
// Neither the signed URL nor its per-file key may be forwarded into chat context.
const hosts = [
  'weixin.qq.com',
  'wxwork.qq.com',
  'wework.qpic.cn',
  'wxwork.qpic.cn',
  'wecom.qpic.cn',
]

function fileName(header: string | null) {
  if (!header) return
  const name =
    /(?:^|;)\s*filename\*=utf-8''([^;]+)/i.exec(header)?.[1] ??
    /(?:^|;)\s*filename="?([^";]+)/i.exec(header)?.[1]
  if (!name) return
  try {
    return decodeURIComponent(name).split(/[\\/]/).pop()?.trim() || undefined
  } catch {
    return undefined
  }
}

export async function downloadWecomMedia(
  source: { url?: unknown; aeskey?: unknown },
  signal: AbortSignal,
  maxBytes: number,
  deps: Omit<PinnedFetchDeps, 'signal'> = {},
) {
  signal.throwIfAborted()
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError()
  if (
    typeof source.url !== 'string' ||
    source.url.length > 8192 ||
    typeof source.aeskey !== 'string' ||
    !/^[A-Za-z0-9+/]{43}=?$/.test(source.aeskey)
  )
    throw new Error('Missing WeCom resource')
  const url = URL.canParse(source.url) ? new URL(source.url) : null
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    !hosts.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))
  )
    throw new Error('Unexpected WeCom resource origin')

  const key = Buffer.from(source.aeskey, 'base64')
  try {
    const response = await readPinned(url, signal, deps)
    const bytes = await readBoundedMedia(response, maxBytes + 32)
    signal.throwIfAborted()
    const content = unwrapWecomMedia(bytes, key)
    if (content.length > maxBytes) throw new RangeError()
    return { content, filename: fileName(response.headers.get('content-disposition')) }
  } finally {
    key.fill(0)
  }
}

// The check on the host name is provider-specific. Network policy, pinning,
// aborts and bounded consumption are shared; no API headers go to the CDN.
function readPinned(url: URL, signal: AbortSignal, deps: Omit<PinnedFetchDeps, 'signal'>) {
  return pinnedHttpsFetch(
    url,
    { method: 'GET' },
    {
      ...deps,
      signal,
      resolver: deps.resolver ?? new Resolver({ timeout: 3000, tries: 1 }),
    },
  )
}

// Only accept a temporary URL returned by messageFiles/download. Older
// callbacks reference HTTP OSS URLs; upgrade before any DNS or wire operation.
function downloadUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 16384) throw new Error('missing media URL')
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('invalid media URL')
  }
  const cdn = /^(?:wukong|dingtalk|dingding)[a-z0-9-]*\.oss(?:-[a-z0-9-]+)?\.aliyuncs\.com$/
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.port ||
    url.hash ||
    url.username ||
    url.password ||
    !(url.hostname.endsWith('.dingtalk.com') || cdn.test(url.hostname))
  )
    throw new Error('invalid DingTalk media origin')
  url.protocol = 'https:'
  return url
}

export class DingTooLarge extends Error {}

export async function readDingFile(
  value: unknown,
  signal: AbortSignal,
  maxBytes: number,
  deps: Pick<PinnedFetchDeps, 'resolver' | 'fetchImpl'> = {},
) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('empty media budget')
  const res = await readPinned(downloadUrl(value), signal, deps)
  try {
    const bytes = await readBoundedMedia(res, maxBytes)
    signal.throwIfAborted()
    return bytes
  } catch (error) {
    if (error instanceof RangeError) throw new DingTooLarge()
    throw error
  }
}

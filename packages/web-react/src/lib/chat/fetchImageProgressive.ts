/**
 * 图片字节的**单一 fetch 收口** —— 流式(进度)+ 签名重签(403/410)+ 退避重试(429/503)+
 * 两级共享字节缓存(内存 LRU + 磁盘 IndexedDB)+ 同 `(key, cacheEpoch)` in-flight 去重。
 * useProgressiveImage(渲染)与 fetchImageBlobWithResign(编辑器取字节)都经此,
 * **不做第二套** fetch/缓存(boss 铁律「别做成第二套」)。
 */
import { fetchResource } from '../api/resourceFetch'
import { downloadPercent } from './download'
import {
  appendThumbnailWidth,
  byteCacheKey,
  findReusableCachedImage,
  findReusableCachedImageAsync,
  imageByteCache,
  type ResolveSignedSrc,
} from './imageBytes'
import { isImageDiskCacheAvailable } from './imageDiskCacheLoader'

const MAX_RETRY = 3
const RETRY_BASE_MS = 400

function makeAbortError(): DOMException {
  return new DOMException('aborted', 'AbortError')
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(t)
        reject(makeAbortError())
      },
      { once: true },
    )
  })
}

export type ProgressFn = (loaded: number, total: number | null) => void

/**
 * 拉取签名图字节(流式 + 重签 + 退避重试),onProgress 汇报进度。返回 Blob。
 * 不查/不写缓存 —— 缓存由 fetchProgressiveBlob 收口(便于「同步命中」快路径)。
 *   - 403/410 → resolveSrc 强制重签一次(服务端裁决优先本地钟,对齐取媒体铁律)。
 *   - 429/503 → 退避重试(缩略 miss 时 master 缓冲+resize 需容器,可能拥塞/冷启)。
 */
export async function fetchImageProgressiveStream(opts: {
  url: string
  width?: number | null
  resolveSrc?: ResolveSignedSrc
  signal: AbortSignal
  onProgress?: ProgressFn
}): Promise<Blob> {
  const { width = null, resolveSrc, signal, onProgress } = opts
  let base = opts.url

  for (let attempt = 0; ; attempt++) {
    let target = appendThumbnailWidth(base, width)
    // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- retry/re-sign loop bounded by MAX_RETRY with exponential backoff
    let res = await fetchResource(target, { signal, credentials: 'include' })
    if ((res.status === 403 || res.status === 410) && resolveSrc) {
      const resigned = await resolveSrc({ forceResign: true })
      if (resigned) {
        base = resigned
        target = appendThumbnailWidth(base, width)
        // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- single re-fetch after 403/410 forced URL re-sign inside MAX_RETRY loop
        res = await fetchResource(target, { signal, credentials: 'include' })
      }
    }
    if ((res.status === 429 || res.status === 503) && attempt < MAX_RETRY) {
      await delay(RETRY_BASE_MS * 2 ** attempt, signal)
      continue
    }
    if (!res.ok) throw new Error(`读取图片失败 (${res.status})`)

    const total = Number(res.headers.get('content-length')) || null
    if (!res.body || typeof res.body.getReader !== 'function') {
      const blob = await res.blob()
      onProgress?.(blob.size, total ?? blob.size)
      return blob
    }
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let loaded = 0
    onProgress?.(0, total)
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        chunks.push(value)
        loaded += value.length
        onProgress?.(loaded, total)
      }
    }
    const type = res.headers.get('content-type') || 'application/octet-stream'
    return new Blob(chunks as BlobPart[], { type })
  }
}

type Subscriber = {
  resolve: (blob: Blob) => void
  reject: (err: unknown) => void
  onProgress?: ProgressFn
  url: string
  resolveSrc?: ResolveSignedSrc
  cleanup: () => void
}

type InFlightEntry = {
  flightKey: string
  cacheKey: string
  cacheEpoch: number
  cacheIdentity: string
  width: number | null
  skipDiskLookup: boolean
  controller: AbortController
  subscribers: Set<Subscriber>
  settled: boolean
  lastProgress: { loaded: number; total: number | null } | null
}

/** 同 `(cacheEpoch, byteCacheKey)` 在途请求去重表。 */
const inFlight = new Map<string, InFlightEntry>()

function removeInFlight(entry: InFlightEntry): void {
  if (inFlight.get(entry.flightKey) === entry) {
    inFlight.delete(entry.flightKey)
  }
}

function notifyProgress(entry: InFlightEntry, loaded: number, total: number | null): void {
  entry.lastProgress = { loaded, total }
  for (const sub of [...entry.subscribers]) {
    if (!sub.onProgress) continue
    try {
      sub.onProgress(loaded, total)
    } catch {
      /* ignore subscriber progress callback error */
    }
  }
}

function settleSuccess(entry: InFlightEntry, blob: Blob): void {
  if (entry.settled) return
  entry.settled = true
  removeInFlight(entry)
  const subs = [...entry.subscribers]
  entry.subscribers.clear()
  for (const sub of subs) {
    sub.cleanup()
    sub.resolve(blob)
  }
}

function settleFailure(entry: InFlightEntry, err: unknown): void {
  if (entry.settled) return
  entry.settled = true
  removeInFlight(entry)
  const subs = [...entry.subscribers]
  entry.subscribers.clear()
  for (const sub of subs) {
    sub.cleanup()
    sub.reject(err)
  }
}

function attachSubscriber(
  entry: InFlightEntry,
  opts: {
    url: string
    resolveSrc?: ResolveSignedSrc
    signal?: AbortSignal
    onProgress?: ProgressFn
  },
): Promise<Blob> {
  if (opts.signal?.aborted) {
    return Promise.reject(makeAbortError())
  }
  return new Promise<Blob>((resolve, reject) => {
    const sub: Subscriber = {
      resolve,
      reject,
      onProgress: opts.onProgress,
      url: opts.url,
      resolveSrc: opts.resolveSrc,
      cleanup: () => {},
    }
    if (opts.signal) {
      const onAbort = () => {
        if (!entry.subscribers.delete(sub)) return
        sub.cleanup()
        sub.reject(makeAbortError())
        // 仅当全部订阅者都取消后才中止底层流式拉取，避免单组件短暂卸载误杀另一处同图加载。
        if (entry.subscribers.size === 0 && !entry.settled) {
          entry.settled = true
          removeInFlight(entry)
          entry.controller.abort()
        }
      }
      opts.signal.addEventListener('abort', onAbort, { once: true })
      sub.cleanup = () => opts.signal?.removeEventListener('abort', onAbort)
    }
    entry.subscribers.add(sub)
    if (entry.lastProgress && sub.onProgress) {
      try {
        sub.onProgress(entry.lastProgress.loaded, entry.lastProgress.total)
      } catch {
        /* ignore subscriber progress callback error */
      }
    }
  })
}

async function runInFlight(
  entry: InFlightEntry,
  initialUrl: string,
  initialResolveSrc?: ResolveSignedSrc,
): Promise<void> {
  try {
    if (!entry.skipDiskLookup && isImageDiskCacheAvailable()) {
      const diskHit = await findReusableCachedImageAsync(entry.cacheIdentity, entry.width)
      if (entry.settled || entry.controller.signal.aborted) return
      if (diskHit) {
        notifyProgress(entry, diskHit.blob.size, diskHit.blob.size)
        settleSuccess(entry, diskHit.blob)
        return
      }
    }
    if (entry.settled || entry.controller.signal.aborted || entry.subscribers.size === 0) return

    const activeDriver = entry.subscribers.values().next().value
    const blob = await fetchImageProgressiveStream({
      url: activeDriver?.url ?? initialUrl,
      width: entry.width,
      resolveSrc: activeDriver?.resolveSrc ?? initialResolveSrc,
      signal: entry.controller.signal,
      onProgress: (loaded, total) => {
        if (entry.settled || entry.controller.signal.aborted) return
        notifyProgress(entry, loaded, total)
      },
    })
    // 即使所有订阅者已取消(如组件卸载/切会话)，若底层 fetch 无视 AbortSignal 仍返回了完整 blob，
    // 按捕获代次写回同 authKey 缓存仍是安全的(登出/换号会推进 epoch 拒写，不同 authKey 命名空间隔离)。
    imageByteCache.setIfCurrentEpoch(entry.cacheKey, blob, entry.cacheEpoch)
    if (entry.settled || entry.controller.signal.aborted) return
    settleSuccess(entry, blob)
  } catch (err) {
    settleFailure(entry, err)
  }
}

/**
 * 缓存感知的字节获取 —— **单一 fetch+缓存收口**。
 * 查缓存链路:先查内存 LRU → miss 且有 key 则查磁盘 IndexedDB(命中回填内存,零网络)→
 * 仍 miss 则按 `(key, cacheEpoch)` 做 in-flight 去重并发起一次流式 fetch,完成后统一写回内存+磁盘。
 * cacheIdentity 缺省 → 不缓存、不去重(纯本地/一次性)。
 */
export async function fetchProgressiveBlob(opts: {
  url: string
  width?: number | null
  cacheIdentity?: string | null
  resolveSrc?: ResolveSignedSrc
  signal?: AbortSignal
  onProgress?: ProgressFn
  /** 内部优化:调用方已确认同代次磁盘 miss 时跳过二次查盘。 */
  skipDiskLookup?: boolean
  /** 裂图自愈/强制刷新：跳过内存与磁盘缓存查找，直接回源拉取新字节并覆写缓存。 */
  bypassCache?: boolean
}): Promise<Blob> {
  if (opts.signal?.aborted) {
    throw makeAbortError()
  }
  // 与缓存 miss 同时捕获代次；鉴权身份切换会 clear+推进 epoch，旧请求迟到不得回填。
  const cacheEpoch = imageByteCache.captureEpoch()
  const width = opts.width ?? null
  const cacheIdentity = opts.cacheIdentity ?? null
  const key = byteCacheKey(cacheIdentity, width)

  if (cacheIdentity && !opts.bypassCache) {
    const cached = findReusableCachedImage(cacheIdentity, width)
    if (cached) {
      opts.onProgress?.(cached.blob.size, cached.blob.size)
      return cached.blob
    }
  }

  if (!key || !cacheIdentity) {
    const signal = opts.signal ?? new AbortController().signal
    return fetchImageProgressiveStream({
      url: opts.url,
      width,
      resolveSrc: opts.resolveSrc,
      signal,
      onProgress: opts.onProgress,
    })
  }

  const flightKey = opts.bypassCache ? `${cacheEpoch}\u0000bypass\u0000${key}` : `${cacheEpoch}\u0000${key}`
  const existing = inFlight.get(flightKey)
  if (existing && !existing.settled) {
    return attachSubscriber(existing, opts)
  }

  const entry: InFlightEntry = {
    flightKey,
    cacheKey: key,
    cacheEpoch,
    cacheIdentity,
    width,
    skipDiskLookup: opts.skipDiskLookup === true || opts.bypassCache === true,
    controller: new AbortController(),
    subscribers: new Set(),
    settled: false,
    lastProgress: null,
  }
  inFlight.set(flightKey, entry)
  const promise = attachSubscriber(entry, opts)
  void runInFlight(entry, opts.url, opts.resolveSrc)
  return promise
}

export { downloadPercent }

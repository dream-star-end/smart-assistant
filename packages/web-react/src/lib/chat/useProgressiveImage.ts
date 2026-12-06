/**
 * useProgressiveImage —— 图片分级加载 + 百分比进度 + 字节复用的**单一 hook 收口**。
 *
 * boss 反馈:图片渲染太慢、看不到进度;「为什么不能复用已渲染出来的图片?」。本 hook:
 *   1. 签名 URL 走 **fetch 流式**(fetchProgressiveBlob):reader 累计 bytes / Content-Length →
 *      `percent`(无 Content-Length 退化为已载字节)。完成 blob → objectURL 交给 <img>(自动 revoke)。
 *   2. **字节复用**:共享 LRU(imageByteCache)命中即零网络(查看器点开复用气泡已载字节、
 *      编辑器复用原图)。完成后写回缓存。**与 fetchImageBlobWithResign 同一缓存,不做第二套。**
 *   3. **localSrc / data:/blob:(本地字节在手)最高优先零网络** —— 直接透传,不 fetch。
 *   4. 失败沿用既有**重签(403/410)/ 重试(429/503 退避)** 链路(在 fetchProgressiveBlob 内)。
 *   5. **懒加载**:IntersectionObserver 门控(替代被移除的 `<img loading=lazy>`),避免长会话
 *      多图一次性并发拉爆 per-uid 6 并发闸;无 IO(SSR/jsdom)或 `lazy=false`(查看器)→ 立即拉。
 *
 * 返回 `blob` 供编辑器取原图上传字节(与 objectURL 同源,不二次 fetch)。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { downloadPercent } from './download'
import { fetchProgressiveBlob } from './fetchImageProgressive'
import {
  type ResolveSignedSrc,
  byteCacheKey,
  byteCacheVariant,
  findReusableCachedImageWithUrl,
  findReusableCachedImageWithUrlAsync,
  getCachedThumbnailWithUrl,
  getCachedThumbnailWithUrlAsync,
  imageByteCache,
  isMediaSignedUrl,
} from './imageBytes'
import { isImageDiskCacheAvailable } from './imageDiskCacheLoader'

export type ProgressiveStatus = 'idle' | 'loading' | 'loaded' | 'error'

export interface UseProgressiveImageResult {
  /** 挂到容器节点驱动 IntersectionObserver 懒加载(lazy=false 时可忽略)。 */
  containerRef: (node: Element | null) => void
  /** 可直接用于 <img src> 的 URL(blob objectURL,或本地/直链原样)。未就绪 → null。 */
  objectUrl: string | null
  /** 已下载完成的 Blob(编辑器取原图字节用;透传/未完成 → null)。 */
  blob: Blob | null
  /**
   * blob 对应的 byteCacheKey。与 blob 原子更新,让下载等调用方在 src/cacheIdentity
   * 切换后的 effect 窗口内拒绝复用上一张图的旧 Blob。
   */
  blobKey: string | null
  percent: number | null
  loadedBytes: number
  status: ProgressiveStatus
  /** 手动重试(失败态用)。 */
  reload: () => void
}

type AsyncImageState = {
  logicalKey: string
  epoch: number
  status: ProgressiveStatus
  objectUrl: string | null
  blob: Blob | null
  blobKey: string | null
  percent: number | null
  loadedBytes: number
}

export function useProgressiveImage(params: {
  /** 基础 URL:签名 URL(需 fetch 流式)/ 直链 / 本地 blob;null → idle(除非允许直接命中缓存)。 */
  src: string | null | undefined
  /** 缩略宽度(640/1280);null = 原图(查看器/编辑器)。仅对签名 URL 生效。 */
  width?: number | null
  /** 字节缓存身份(signPath / `/api/media/<digest>`)。缺省 → 不缓存复用。 */
  cacheIdentity?: string | null
  /** 403/410 强制重签(来自 useFreshSignedUrl 的 get)。 */
  resolveSrc?: ResolveSignedSrc
  /** 懒加载门控;默认 true。查看器/编辑器传 false 立即拉。已命中内存字节缓存时直接跳过懒加载门控。 */
  lazy?: boolean
  /** 允许 src 为空时直接命中共享字节缓存(切换会话且签名已过 4min TTL 时免等 /api/media-sign)。 */
  allowCachedWithoutSrc?: boolean
}): UseProgressiveImageResult {
  const {
    src,
    width = null,
    cacheIdentity = null,
    resolveSrc,
    lazy = true,
    allowCachedWithoutSrc = false,
  } = params

  const hasIO = typeof IntersectionObserver !== 'undefined'
  const directSrc = src && !isMediaSignedUrl(src) ? src : null
  const canUseCache = Boolean(!directSrc && cacheIdentity && (src != null || allowCachedWithoutSrc))
  const logicalKey = directSrc
    ? `direct\u0000${directSrc}`
    : cacheIdentity
      ? `cache\u0000${cacheIdentity}\u0000${byteCacheVariant(width)}`
      : src
        ? `signed\u0000${src}\u0000${byteCacheVariant(width)}`
        : 'empty'
  const currentEpoch = imageByteCache.captureEpoch()

  // 立即拉:非懒 or 无 IO(SSR/jsdom)。懒加载首帧未进视口 → active=false 等 IO(缓存命中不受此门控阻塞)。
  const [active, setActive] = useState<boolean>(!lazy || !hasIO)
  const isActive = active || !lazy || !hasIO
  const [attempt, setAttempt] = useState(0)

  // 首帧同步尝试命中共享字节缓存(零骨架闪、零 IO 等待、零网络请求、复用稳定 objectURL)。
  const syncHit = canUseCache ? findReusableCachedImageWithUrl(cacheIdentity, width) : null
  // 原图(width=null) miss 时同步铺已缓存缩略图作首帧底图(零灰屏)。
  const syncPreview =
    !syncHit && canUseCache && width == null ? getCachedThumbnailWithUrl(cacheIdentity) : null

  const [asyncState, setAsyncState] = useState<AsyncImageState | null>(() =>
    syncHit
      ? {
          logicalKey,
          epoch: currentEpoch,
          status: 'loaded',
          objectUrl: syncHit.objectUrl,
          blob: syncHit.blob,
          blobKey: syncHit.key,
          percent: 100,
          loadedBytes: syncHit.blob.size,
        }
      : null,
  )

  // 我们自建的非缓存 objectURL(超大 >15MB 或无 cacheIdentity 时需自行 revoke);
  // 缓存持有的共享 objectURL 与透传 src 不在此 revoke。
  const ownedUrlRef = useRef<string | null>(null)
  const observerRef = useRef<IntersectionObserver | null>(null)
  const stateStamp = `${logicalKey}\u0000${currentEpoch}`
  const diskAttemptStamp = `${stateStamp}\u0000${attempt}`
  const diskAvailable = canUseCache && isImageDiskCacheAvailable()
  // 记录已完成磁盘查找并确认 miss 的 (stateStamp, attempt)，使 src/isActive 变化时不取消在途查盘也不重复发 fetch。
  const [diskCheckedStamp, setDiskCheckedStamp] = useState<string | null>(null)
  // 记录已锁存 loaded 的 stamp+attempt:避免把 asyncState.status 放进 effect deps 导致
  // setStatus('loading') 自触发 abort + 二次 fetch。
  const loadedStampRef = useRef<{ stamp: string; attempt: number } | null>(
    syncHit ? { stamp: stateStamp, attempt: 0 } : null,
  )

  const containerRef = useCallback(
    (node: Element | null) => {
      if (observerRef.current) {
        observerRef.current.disconnect()
        observerRef.current = null
      }
      if (!node || !lazy || !hasIO) return
      const io = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) {
            setActive(true)
            io.disconnect()
            observerRef.current = null
          }
        },
        // 提前 300px 起拉,进视口时通常已就绪(观感无延迟)。
        { rootMargin: '300px' },
      )
      io.observe(node)
      observerRef.current = io
    },
    [lazy, hasIO],
  )

  useEffect(() => {
    return () => observerRef.current?.disconnect()
  }, [])

  const matchedAsync =
    asyncState && asyncState.logicalKey === logicalKey && asyncState.epoch === currentEpoch
      ? asyncState
      : null

  let effectiveStatus: ProgressiveStatus
  let effectiveObjectUrl: string | null
  let effectiveBlob: Blob | null
  let effectiveBlobKey: string | null
  let effectivePercent: number | null
  let effectiveLoadedBytes: number

  if (directSrc) {
    effectiveStatus = 'loaded'
    effectiveObjectUrl = directSrc
    effectiveBlob = null
    effectiveBlobKey = null
    effectivePercent = 100
    effectiveLoadedBytes = 0
  } else if (matchedAsync && matchedAsync.status === 'loaded') {
    effectiveStatus = 'loaded'
    effectiveObjectUrl = matchedAsync.objectUrl
    effectiveBlob = matchedAsync.blob
    effectiveBlobKey = matchedAsync.blobKey
    effectivePercent = matchedAsync.percent
    effectiveLoadedBytes = matchedAsync.loadedBytes
  } else if (syncHit) {
    effectiveStatus = 'loaded'
    effectiveObjectUrl = syncHit.objectUrl
    effectiveBlob = syncHit.blob
    effectiveBlobKey = syncHit.key
    effectivePercent = 100
    effectiveLoadedBytes = syncHit.blob.size
  } else if (!src) {
    effectiveStatus = syncPreview ? 'loading' : 'idle'
    effectiveObjectUrl = syncPreview?.objectUrl ?? null
    effectiveBlob = null
    effectiveBlobKey = null
    effectivePercent = null
    effectiveLoadedBytes = 0
  } else if (!isActive) {
    effectiveStatus = 'idle'
    effectiveObjectUrl = null
    effectiveBlob = null
    effectiveBlobKey = null
    effectivePercent = null
    effectiveLoadedBytes = 0
  } else if (matchedAsync) {
    effectiveStatus = matchedAsync.status
    effectiveObjectUrl = matchedAsync.objectUrl ?? syncPreview?.objectUrl ?? null
    effectiveBlob = matchedAsync.blob
    effectiveBlobKey = matchedAsync.blobKey
    effectivePercent = matchedAsync.percent
    effectiveLoadedBytes = matchedAsync.loadedBytes
  } else {
    effectiveStatus = 'loading'
    effectiveObjectUrl = syncPreview?.objectUrl ?? null
    effectiveBlob = null
    effectiveBlobKey = null
    effectivePercent = null
    effectiveLoadedBytes = 0
  }

  // 对本缓存签发的 objectURL 建 pin(含刚上传复用的 localSrc 与命中缓存的缩略/原图),
  // 防止在屏渲染期间被 LRU 淘汰提前 revoke;卸载或切图时自动 unpin。
  const pinCandidate =
    effectiveObjectUrl && effectiveObjectUrl !== ownedUrlRef.current ? effectiveObjectUrl : null
  useEffect(() => {
    if (!pinCandidate) return
    return imageByteCache.pinObjectUrl(pinCandidate)
  }, [pinCandidate])

  // 阶段 1: 内存 miss 且持久化缓存可用时，独立于 src/isActive 优先异步查磁盘缓存。
  // 这样即使 src 仍为 null（尚未完成 /api/media-sign）或 src 在查盘途中就绪，都不会取消在途查盘或触发多余网络请求。
  useEffect(() => {
    if (directSrc || !diskAvailable || !cacheIdentity) return
    if (
      loadedStampRef.current?.stamp === stateStamp &&
      loadedStampRef.current.attempt === attempt
    ) {
      return
    }
    const syncMemHit = findReusableCachedImageWithUrl(cacheIdentity, width)
    if (syncMemHit) {
      if (ownedUrlRef.current) {
        URL.revokeObjectURL(ownedUrlRef.current)
        ownedUrlRef.current = null
      }
      loadedStampRef.current = { stamp: stateStamp, attempt }
      setAsyncState({
        logicalKey,
        epoch: currentEpoch,
        status: 'loaded',
        objectUrl: syncMemHit.objectUrl,
        blob: syncMemHit.blob,
        blobKey: syncMemHit.key,
        percent: 100,
        loadedBytes: syncMemHit.blob.size,
      })
      return
    }

    let alive = true
    void (async () => {
      const diskHit = await findReusableCachedImageWithUrlAsync(cacheIdentity, width)
      if (!alive) return
      if (diskHit) {
        if (ownedUrlRef.current) {
          URL.revokeObjectURL(ownedUrlRef.current)
          ownedUrlRef.current = null
        }
        loadedStampRef.current = { stamp: stateStamp, attempt }
        setAsyncState({
          logicalKey,
          epoch: currentEpoch,
          status: 'loaded',
          objectUrl: diskHit.objectUrl,
          blob: diskHit.blob,
          blobKey: diskHit.key,
          percent: 100,
          loadedBytes: diskHit.blob.size,
        })
        return
      }
      // 查看器冷启查原图(width=null)磁盘 miss 时，顺带查磁盘缩略图回填内存作首帧底图预览。
      if (width == null && !getCachedThumbnailWithUrl(cacheIdentity)) {
        await getCachedThumbnailWithUrlAsync(cacheIdentity)
        if (!alive) return
      }
      setDiskCheckedStamp(diskAttemptStamp)
    })()

    return () => {
      alive = false
    }
  }, [
    directSrc,
    diskAvailable,
    cacheIdentity,
    width,
    logicalKey,
    currentEpoch,
    stateStamp,
    attempt,
    diskAttemptStamp,
  ])

  // 阶段 2: 内存/磁盘均 miss 后，等待 src 与懒加载视口就绪，再走 fetchProgressiveBlob 流式拉图。
  useEffect(() => {
    const revokeOwned = () => {
      if (ownedUrlRef.current) {
        URL.revokeObjectURL(ownedUrlRef.current)
        ownedUrlRef.current = null
      }
    }

    if (directSrc || (!src && !allowCachedWithoutSrc)) {
      revokeOwned()
      loadedStampRef.current = null
      setDiskCheckedStamp(null)
      return
    }

    // 已经在本组件固定了该 (logicalKey, epoch) 的 loaded 状态 → 即使之后被 LRU 淘汰也不重拉。
    if (
      loadedStampRef.current?.stamp === stateStamp &&
      loadedStampRef.current.attempt === attempt
    ) {
      return
    }

    // 字节缓存命中(无论是否进视口、无论是否已重签)→ 锁存到状态,零网络请求。
    if (canUseCache) {
      const hit = findReusableCachedImageWithUrl(cacheIdentity, width)
      if (hit) {
        revokeOwned()
        loadedStampRef.current = { stamp: stateStamp, attempt }
        setAsyncState({
          logicalKey,
          epoch: currentEpoch,
          status: 'loaded',
          objectUrl: hit.objectUrl,
          blob: hit.blob,
          blobKey: hit.key,
          percent: 100,
          loadedBytes: hit.blob.size,
        })
        return
      }
      // 磁盘缓存可用时等待阶段 1 查盘确认 miss 后再决定是否发起网络请求。
      if (diskAvailable && diskCheckedStamp !== diskAttemptStamp) {
        return
      }
    }

    // 未命中缓存且尚未拿到签名 URL 或尚未进入懒加载视口 → 保持等待。
    if (!src || !isActive) {
      return
    }

    const key = byteCacheKey(cacheIdentity, width)
    const preview = width == null && cacheIdentity ? getCachedThumbnailWithUrl(cacheIdentity) : null
    const controller = new AbortController()
    let alive = true

    setAsyncState({
      logicalKey,
      epoch: currentEpoch,
      status: 'loading',
      objectUrl: preview?.objectUrl ?? null,
      blob: null,
      blobKey: null,
      percent: null,
      loadedBytes: 0,
    })

    void fetchProgressiveBlob({
      url: src,
      width,
      cacheIdentity,
      resolveSrc,
      signal: controller.signal,
      skipDiskLookup: diskAvailable && diskCheckedStamp === diskAttemptStamp,
      onProgress: (loaded, total) => {
        if (!alive) return
        setAsyncState((prev) => ({
          logicalKey,
          epoch: currentEpoch,
          status: 'loading',
          objectUrl:
            prev && prev.logicalKey === logicalKey && prev.epoch === currentEpoch
              ? prev.objectUrl
              : (preview?.objectUrl ?? null),
          blob: null,
          blobKey: null,
          percent: downloadPercent(loaded, total),
          loadedBytes: loaded,
        }))
      },
    })
      .then((got) => {
        if (!alive) return
        const cachedAfterFetch = cacheIdentity
          ? findReusableCachedImageWithUrl(cacheIdentity, width)
          : null
        let objUrl: string
        let resolvedBlobKey = key
        if (cachedAfterFetch && cachedAfterFetch.blob === got) {
          revokeOwned()
          objUrl = cachedAfterFetch.objectUrl
          resolvedBlobKey = cachedAfterFetch.key
        } else {
          revokeOwned()
          objUrl = URL.createObjectURL(got)
          ownedUrlRef.current = objUrl
        }
        loadedStampRef.current = { stamp: stateStamp, attempt }
        setAsyncState({
          logicalKey,
          epoch: currentEpoch,
          status: 'loaded',
          objectUrl: objUrl,
          blob: got,
          blobKey: resolvedBlobKey,
          percent: 100,
          loadedBytes: got.size,
        })
      })
      .catch((err) => {
        if (!alive || controller.signal.aborted || (err as Error)?.name === 'AbortError') return
        setAsyncState({
          logicalKey,
          epoch: currentEpoch,
          status: 'error',
          objectUrl: preview?.objectUrl ?? null,
          blob: null,
          blobKey: null,
          percent: null,
          loadedBytes: 0,
        })
      })

    return () => {
      alive = false
      controller.abort()
    }
  }, [
    directSrc,
    src,
    width,
    cacheIdentity,
    resolveSrc,
    isActive,
    attempt,
    logicalKey,
    currentEpoch,
    stateStamp,
    allowCachedWithoutSrc,
    canUseCache,
    diskAvailable,
    diskCheckedStamp,
    diskAttemptStamp,
  ])

  // 卸载时仅 revoke 非缓存自建 URL(共享缓存 URL 交由 imageByteCache 生命周期管理)。
  useEffect(() => {
    return () => {
      if (ownedUrlRef.current) {
        URL.revokeObjectURL(ownedUrlRef.current)
        ownedUrlRef.current = null
      }
    }
  }, [])

  const reload = useCallback(() => setAttempt((n) => n + 1), [])

  return {
    containerRef,
    objectUrl: effectiveObjectUrl,
    blob: effectiveBlob,
    blobKey: effectiveBlobKey,
    percent: effectivePercent,
    loadedBytes: effectiveLoadedBytes,
    status: effectiveStatus,
    reload,
  }
}

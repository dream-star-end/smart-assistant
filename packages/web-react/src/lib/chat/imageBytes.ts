/**
 * 图片字节的**单一收口**:分级宽度选择 + 签名 URL 追加 `w` + 规范化键 + 进程内 LRU 字节缓存
 * (+ 跨重载 IndexedDB 持久化缓存联动)。
 *
 * 背景(boss 反馈):
 *   - 气泡渲染全尺寸 PNG(几 MB)+ 跨境带宽 → 长时间灰骨架;缩略图 `?w=640/1280` 治本。
 *   - 「为什么不能复用已渲染出来的图片?」—— 点开查看器/进编辑器**重新下载**。用 LRU 字节缓存
 *     把已下载的 blob 按规范化键存起来,查看器/编辑器取图前先查:命中即零请求复用。
 *
 * **单一收口**:useProgressiveImage(气泡缩略 + 查看器)、fetchImageBlobWithResign(编辑/评论/
 * 调整大小取字节)都经本模块存/取,**不做第二套缓存**。
 *
 * 键规范化:`identity ∥ variant`。identity = `authKey ∥ signPath`(或 `/api/media/<digest>`)——
 * 与渲染出的签名 URL(带随机 token/过期戳)无关,故同账号同一图的不同签名 URL 命中同一条目，
 * 但同一 SPA 换账号后即使容器路径相同也绝不命中旧账号字节。
 * variant 区分尺寸变体(`w640`/`w1280`)与原图(`orig`)—— 缩略与原图是不同字节,分开存。
 */
import {
  type ImageDiskCacheApi,
  captureImageDiskEpoch,
  clearImageDiskCache,
  deleteFromImageDiskCache,
  getFromImageDiskCache,
  isImageDiskCacheAvailable,
  putToImageDiskCache,
} from './imageDiskCacheLoader'

/** 点击时签名权威:交互那一刻解析/重签签名 URL(过期自动重签;forceResign 强制)。 */
export type ResolveSignedSrc = (opts?: { forceResign?: boolean }) => Promise<string | null>

/** 白名单渲染宽度(与 master mediaThumbnail.ts 的 THUMBNAIL_WIDTHS 对齐)。 */
export const THUMBNAIL_RENDER_WIDTHS = [640, 1280] as const
export type ThumbnailRenderWidth = (typeof THUMBNAIL_RENDER_WIDTHS)[number]

/**
 * 按容器 CSS 渲染宽度 × dpr 选缩略档:目标 ≤640 → 640(标清),否则 1280(高清/retina)。
 * 只此两档,与服务端白名单一致。cssWidthPx ≤0 / 非有限 → 保守取 640。
 */
export function pickThumbnailWidth(cssWidthPx: number, dpr: number): ThumbnailRenderWidth {
  const d = Number.isFinite(dpr) && dpr > 0 ? dpr : 1
  const target = Number.isFinite(cssWidthPx) && cssWidthPx > 0 ? cssWidthPx * d : 640
  return target <= 640 ? 640 : 1280
}

/** 是否是同源签名媒体 URL(带 token 的 `/api/media-signed`)—— 只对这类追加 `w` / 走缩略。 */
export function isMediaSignedUrl(url: string): boolean {
  return typeof url === 'string' && url.startsWith('/api/media-signed')
}

/**
 * 给签名 URL 追加缩略宽度 `w`(渲染参数,不进签名)。非签名 URL(data:/blob:/http/本地)
 * 或 width 为 null → 原样返回(那些不走服务端缩略)。签名 URL 必带 `?t=`,故用 `&` 追加。
 */
export function appendThumbnailWidth(url: string, width: number | null | undefined): string {
  if (width == null || !isMediaSignedUrl(url)) return url
  const sep = url.includes('?') ? '&' : '?'
  return `${url}${sep}w=${width}`
}

/** variant 段:有 width → `w<width>`,否则原图 `orig`。 */
export function byteCacheVariant(width: number | null | undefined): string {
  return width == null ? 'orig' : `w${width}`
}

/** 键分隔符:NUL —— 路径/标识不可能含 NUL,杜绝 identity 与 variant 拼接歧义。 */
const KEY_SEP = '\u0000'

/**
 * 给签名媒体缓存身份加鉴权命名空间。容器内路径只在单租户内唯一，不能裸作浏览器全局
 * LRU key；把稳定 user/authKey 编入 identity 后，旧账号迟到的异步写回也只能落旧命名空间。
 */
export function authScopedImageIdentity(
  authKey: string | number | null | undefined,
  identity: string | null | undefined,
): string | null {
  if (!identity) return null
  return `${String(authKey ?? 'anon')}${KEY_SEP}${identity}`
}

/** 规范化字节缓存键:`identity ∥ variant`。identity 为空 → null(不缓存,如纯本地 blob)。 */
export function byteCacheKey(identity: string | null | undefined, width: number | null | undefined): string | null {
  if (!identity) return null
  return `${identity}${KEY_SEP}${byteCacheVariant(width)}`
}

/** LRU 单条上限(spec:每项 ≤15MB;超过不缓存,直接用完即弃)。 */
export const IMAGE_BYTE_CACHE_MAX_ENTRY_BYTES = 15 * 1024 * 1024
/** LRU 条目数上限:缩略图通常仅几十~几百 KB,120 项可覆盖多会话往返切换不反复逐出。 */
export const IMAGE_BYTE_CACHE_MAX_ENTRIES = 120
/** LRU 总字节上限(64MB):兜住多张大原图同时入缓存时的内存占用。 */
export const IMAGE_BYTE_CACHE_MAX_TOTAL_BYTES = 64 * 1024 * 1024

const BROWSER_RENDERABLE_IMAGE_MIME_RE = /^image\/(png|jpe?g|webp|gif|avif|bmp)$/i

/** 浏览器 <img> 可直接解码渲染的常见图片 MIME(用于决定刚上传原图能否直接写入字节缓存复用)。 */
export function isBrowserRenderableImageMime(mime: string | null | undefined): boolean {
  const base = (mime ?? '').split(';')[0]?.trim() ?? ''
  return BROWSER_RENDERABLE_IMAGE_MIME_RE.test(base)
}

/**
 * 将 `<input type="file">` 拿到的 File/Blob 拷贝为独立内存纯字节 Blob，
 * 脱离 iOS Safari/WebKit 相册临时文件句柄，防止页面挂后台或重载后 blob URL 解码失败。
 */
export async function detachBlobToMemory(blob: Blob, fallbackMime?: string): Promise<Blob | null> {
  if (blob.size <= 0 || blob.size > IMAGE_BYTE_CACHE_MAX_ENTRY_BYTES) return null
  const mime = fallbackMime || blob.type || ''
  try {
    let ab: ArrayBuffer | null = null
    if (typeof blob.arrayBuffer === 'function') {
      ab = await blob.arrayBuffer()
    } else if (typeof FileReader !== 'undefined') {
      ab = await new Promise<ArrayBuffer | null>((resolve) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result instanceof ArrayBuffer ? reader.result : null)
        reader.onerror = () => resolve(null)
        reader.readAsArrayBuffer(blob)
      })
    }
    if (!ab || ab.byteLength <= 0) return null
    return new Blob([ab], { type: mime })
  } catch {
    return null
  }
}

type Entry = { blob: Blob; size: number; objectUrl: string | null }

function safeCreateObjectUrl(blob: Blob): string | null {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null
  try {
    return URL.createObjectURL(blob)
  } catch {
    return null
  }
}

function safeRevokeObjectUrl(url: string): void {
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return
  try {
    URL.revokeObjectURL(url)
  } catch {
    /* ignore invalid/already-revoked object URL */
  }
}

/**
 * 进程内(单页)LRU 字节缓存。存 Blob 并按需缓存稳定的 objectURL:
 *   - 切换会话卸载重挂时复用同一 objectURL,避免浏览器丢弃已解码位图缓存造成闪烁/重解码。
 *   - 通过 pinObjectUrl(useEffect) 做引用计数:条目录入 LRU 淘汰/clear 时若有组件在渲染,
 *     延后到最后一次 unpin 再 revoke,既不打断在屏 <img> 也不泄漏 URL。
 *   - Map 保插入序,get 命中重插到队尾即 MRU;set 超条数或总字节上限时从队首(LRU)逐出。
 */
export class ImageByteCache {
  private map = new Map<string, Entry>()
  private totalBytes = 0
  private epoch = 0
  private ownedUrls = new Set<string>()
  private pinCounts = new Map<string, number>()
  private pendingRevoke = new Set<string>()
  constructor(
    private readonly maxEntries = IMAGE_BYTE_CACHE_MAX_ENTRIES,
    private readonly maxEntryBytes = IMAGE_BYTE_CACHE_MAX_ENTRY_BYTES,
    private readonly maxTotalBytes = IMAGE_BYTE_CACHE_MAX_TOTAL_BYTES,
    private readonly diskCache: ImageDiskCacheApi | 'lazy-default' | null = null,
  ) {}

  private releaseEntryUrl(url: string | null): void {
    if (!url) return
    if ((this.pinCounts.get(url) ?? 0) > 0) {
      this.pendingRevoke.add(url)
      return
    }
    this.pendingRevoke.delete(url)
    this.ownedUrls.delete(url)
    safeRevokeObjectUrl(url)
  }

  get(key: string | null | undefined): Blob | null {
    if (!key) return null
    const e = this.map.get(key)
    if (!e) return null
    // MRU:删除后重插到队尾
    this.map.delete(key)
    this.map.set(key, e)
    return e.blob
  }

  /**
   * 同步读取缓存 Blob 及稳定的共享 objectURL(首次读取时惰性创建并复用)。
   * 供 useProgressiveImage 首帧直出与刚上传 localSrc 复用,不递增 pin 计数(由 effect 统一 pin)。
   */
  getWithObjectUrl(key: string | null | undefined): { blob: Blob; objectUrl: string } | null {
    if (!key) return null
    const e = this.map.get(key)
    if (!e) return null
    this.map.delete(key)
    this.map.set(key, e)
    if (!e.objectUrl) {
      const created = safeCreateObjectUrl(e.blob)
      if (!created) return null
      e.objectUrl = created
      this.ownedUrls.add(created)
    }
    return { blob: e.blob, objectUrl: e.objectUrl }
  }

  /**
   * 仅对本缓存签发的 objectURL 建引用计数,防止在屏组件渲染期间因 LRU 淘汰被提前 revoke。
   * 对外部 URL 无副作用(no-op)。必须在 effect 中配对调用返回清理函数。
   */
  pinObjectUrl(url: string | null | undefined): () => void {
    if (!url || !this.ownedUrls.has(url)) return () => {}
    this.pinCounts.set(url, (this.pinCounts.get(url) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (this.pinCounts.get(url) ?? 0) - 1
      if (next > 0) {
        this.pinCounts.set(url, next)
        return
      }
      this.pinCounts.delete(url)
      if (this.pendingRevoke.delete(url)) {
        this.ownedUrls.delete(url)
        safeRevokeObjectUrl(url)
      }
    }
  }

  set(key: string | null | undefined, blob: Blob, opts?: { skipDiskWrite?: boolean }): void {
    if (!key) return
    const size = blob.size
    const existing = this.map.get(key)
    let preservedUrl: string | null = null
    if (existing) {
      this.map.delete(key)
      this.totalBytes -= existing.size
      if (existing.blob === blob) {
        preservedUrl = existing.objectUrl
      } else {
        this.releaseEntryUrl(existing.objectUrl)
      }
    }
    // 超单条上限或总字节上限 → 不缓存(超大原图不占内存),消费方仍可正常用这次的 blob。
    if (size > this.maxEntryBytes || size > this.maxTotalBytes) {
      this.releaseEntryUrl(preservedUrl)
      return
    }
    this.map.set(key, { blob, size, objectUrl: preservedUrl })
    this.totalBytes += size
    while (this.map.size > this.maxEntries || this.totalBytes > this.maxTotalBytes) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.map.get(oldestKey)
      this.map.delete(oldestKey)
      if (oldest) {
        this.totalBytes -= oldest.size
        this.releaseEntryUrl(oldest.objectUrl)
      }
    }
    if (!opts?.skipDiskWrite && this.diskCache) {
      if (this.diskCache === 'lazy-default') {
        putToImageDiskCache(key, blob)
      } else {
        const diskEpoch = this.diskCache.captureDiskEpoch()
        void this.diskCache.putIfCurrentEpoch(key, blob, diskEpoch)
      }
    }
  }

  /** 捕获当前鉴权缓存代次；异步 miss 在发请求前调用。 */
  captureEpoch(): number {
    return this.epoch
  }

  /**
   * 只允许同一代次的异步结果写回。登出/换号 clear 后，旧账号在途请求即使迟到也不能
   * 把字节重新塞进已清空的 LRU。同步调用方仍可使用 set。
   */
  setIfCurrentEpoch(
    key: string | null | undefined,
    blob: Blob,
    epoch: number,
    opts?: { skipDiskWrite?: boolean },
  ): boolean {
    if (epoch !== this.epoch) return false
    const size = blob.size
    if (!key || size > this.maxEntryBytes || size > this.maxTotalBytes) return false
    this.set(key, blob, opts)
    return true
  }

  /**
   * 从磁盘缓存回填内存 LRU(不二次写盘,避免死循环)。若内存中已存在同 key 条目则直接保留并刷新 MRU,
   * 防止并发查盘各自回填不同 Blob 实例破坏共享 objectURL。
   */
  hydrateFromDisk(key: string | null | undefined, blob: Blob, epoch: number): boolean {
    if (epoch !== this.epoch || !key) return false
    if (this.map.has(key)) {
      this.get(key)
      return true
    }
    return this.setIfCurrentEpoch(key, blob, epoch, { skipDiskWrite: true })
  }

  has(key: string | null | undefined): boolean {
    return !!key && this.map.has(key)
  }

  /**
   * 驱逐单个缓存条目并释放其未固定 objectURL；传 `clearPersistent: true` 时同步触发磁盘删除。
   */
  delete(key: string | null | undefined, opts?: { clearPersistent?: boolean }): boolean {
    if (!key) return false
    const existing = this.map.get(key)
    if (existing) {
      this.map.delete(key)
      this.totalBytes -= existing.size
      this.releaseEntryUrl(existing.objectUrl)
    }
    if (opts?.clearPersistent === true && this.diskCache) {
      if (this.diskCache === 'lazy-default') {
        void deleteFromImageDiskCache(key)
      } else {
        void this.diskCache.delete(key)
      }
    }
    return Boolean(existing)
  }

  /**
   * 清空内存缓存、释放未固定 objectURL 并推进内存鉴权代次。
   * 默认保留磁盘持久化缓存(供整页重载 `onBootAuthed` 冷启复用);仅在登出/切号/清空鉴权时传
   * `clearPersistent: true` 同步推进磁盘代次并清空持久化存储。
   */
  clear(opts?: { clearPersistent?: boolean }): void {
    for (const entry of this.map.values()) {
      this.releaseEntryUrl(entry.objectUrl)
    }
    this.map.clear()
    this.totalBytes = 0
    this.epoch += 1
    if (opts?.clearPersistent === true && this.diskCache) {
      if (this.diskCache === 'lazy-default') {
        clearImageDiskCache()
      } else {
        void this.diskCache.clear()
      }
    }
  }

  /** 测试用:当前条目数。 */
  get size(): number {
    return this.map.size
  }

  /** 测试用:当前累计缓存字节数。 */
  get byteLength(): number {
    return this.totalBytes
  }
}

/** 单页共享单例 —— useProgressiveImage / fetchImageBlobWithResign / loadImageBytes 共用。 */
export const imageByteCache = new ImageByteCache(
  IMAGE_BYTE_CACHE_MAX_ENTRIES,
  IMAGE_BYTE_CACHE_MAX_ENTRY_BYTES,
  IMAGE_BYTE_CACHE_MAX_TOTAL_BYTES,
  'lazy-default',
)

export function reusableCacheKeys(identity: string | null | undefined, width: number | null | undefined): string[] {
  if (!identity) return []
  const exact = byteCacheKey(identity, width)
  if (width == null) return exact ? [exact] : []
  const keys: string[] = []
  if (exact) keys.push(exact)
  // 气泡缩略若已缓存更高分辨率缩略(如 w1280 满足 w640)或原图(如刚上传/已进查看器),直接复用不再重下。
  for (const candidateWidth of THUMBNAIL_RENDER_WIDTHS) {
    if (candidateWidth > width) {
      const k = byteCacheKey(identity, candidateWidth)
      if (k) keys.push(k)
    }
  }
  const orig = byteCacheKey(identity, null)
  if (orig) keys.push(orig)
  return keys
}

/**
 * 查找可满足目标尺寸的已缓存字节:
 *   - width=null(原图)仅精确命中 orig;
 *   - width=640/1280 优先精确档,其次更高分辨率缩略或已缓存原图(零网络复用)。
 */
export function findReusableCachedImage(
  identity: string | null | undefined,
  width: number | null | undefined,
): { key: string; blob: Blob } | null {
  for (const key of reusableCacheKeys(identity, width)) {
    const blob = imageByteCache.get(key)
    if (blob) return { key, blob }
  }
  return null
}

/** 同 findReusableCachedImage,额外返回稳定共享 objectURL 供首帧同步渲染。 */
export function findReusableCachedImageWithUrl(
  identity: string | null | undefined,
  width: number | null | undefined,
): { key: string; blob: Blob; objectUrl: string } | null {
  for (const key of reusableCacheKeys(identity, width)) {
    const hit = imageByteCache.getWithObjectUrl(key)
    if (hit) return { key, blob: hit.blob, objectUrl: hit.objectUrl }
  }
  return null
}

/**
 * 取该图已缓存的**缩略**字节(优先高清 1280 → 640)。编辑器/查看器加载原图期用它做即时底图/
 * 预览(零请求、非灰屏)。identity 缺省或未命中 → null。不含原图('orig' 由各自逻辑另取)。
 */
export function getCachedThumbnail(identity: string | null | undefined): Blob | null {
  if (!identity) return null
  for (let i = THUMBNAIL_RENDER_WIDTHS.length - 1; i >= 0; i--) {
    const hit = imageByteCache.get(byteCacheKey(identity, THUMBNAIL_RENDER_WIDTHS[i]))
    if (hit) return hit
  }
  return null
}

/** 同 getCachedThumbnail,附带稳定共享 objectURL 供查看器首帧即时铺底。 */
export function getCachedThumbnailWithUrl(
  identity: string | null | undefined,
): { key: string; blob: Blob; objectUrl: string } | null {
  if (!identity) return null
  for (let i = THUMBNAIL_RENDER_WIDTHS.length - 1; i >= 0; i--) {
    const key = byteCacheKey(identity, THUMBNAIL_RENDER_WIDTHS[i])
    const hit = imageByteCache.getWithObjectUrl(key)
    if (key && hit) return { key, blob: hit.blob, objectUrl: hit.objectUrl }
  }
  return null
}

/**
 * 异步查缓存(内存优先 → miss 后按 reusableCacheKeys 顺序查 IndexedDB 持久化缓存)。
 * 命中且内存/磁盘代次未变时回填内存 LRU(不二次写盘)并返回 `{ key, blob }`。
 */
export async function findReusableCachedImageAsync(
  identity: string | null | undefined,
  width: number | null | undefined,
): Promise<{ key: string; blob: Blob } | null> {
  const memHit = findReusableCachedImage(identity, width)
  if (memHit) return memHit
  if (!isImageDiskCacheAvailable()) return null
  const keys = reusableCacheKeys(identity, width)
  if (keys.length === 0) return null
  const memEpoch = imageByteCache.captureEpoch()
  const diskEpoch = captureImageDiskEpoch()
  for (const key of keys) {
    const blob = await getFromImageDiskCache(key)
    if (imageByteCache.captureEpoch() !== memEpoch || captureImageDiskEpoch() !== diskEpoch) {
      return null
    }
    if (blob) {
      imageByteCache.hydrateFromDisk(key, blob, memEpoch)
      const hydrated = imageByteCache.get(key) ?? blob
      return { key, blob: hydrated }
    }
  }
  return null
}

/** 同 findReusableCachedImageAsync,回填内存后返回稳定共享 objectURL。 */
export async function findReusableCachedImageWithUrlAsync(
  identity: string | null | undefined,
  width: number | null | undefined,
): Promise<{ key: string; blob: Blob; objectUrl: string } | null> {
  const memHit = findReusableCachedImageWithUrl(identity, width)
  if (memHit) return memHit
  const diskHit = await findReusableCachedImageAsync(identity, width)
  if (!diskHit) return null
  const withUrl = imageByteCache.getWithObjectUrl(diskHit.key)
  if (!withUrl) return null
  return { key: diskHit.key, blob: withUrl.blob, objectUrl: withUrl.objectUrl }
}

/**
 * 查看器冷启时从内存或磁盘查缩略图底图(优先 1280 → 640),命中即回填内存并返回稳定共享 objectURL。
 */
export async function getCachedThumbnailWithUrlAsync(
  identity: string | null | undefined,
): Promise<{ key: string; blob: Blob; objectUrl: string } | null> {
  const memHit = getCachedThumbnailWithUrl(identity)
  if (memHit) return memHit
  if (!identity || !isImageDiskCacheAvailable()) return null
  const memEpoch = imageByteCache.captureEpoch()
  const diskEpoch = captureImageDiskEpoch()
  for (let i = THUMBNAIL_RENDER_WIDTHS.length - 1; i >= 0; i--) {
    const key = byteCacheKey(identity, THUMBNAIL_RENDER_WIDTHS[i])
    if (!key) continue
    const blob = await getFromImageDiskCache(key)
    if (imageByteCache.captureEpoch() !== memEpoch || captureImageDiskEpoch() !== diskEpoch) {
      return null
    }
    if (blob) {
      imageByteCache.hydrateFromDisk(key, blob, memEpoch)
      const hit = imageByteCache.getWithObjectUrl(key)
      if (hit) return { key, blob: hit.blob, objectUrl: hit.objectUrl }
    }
  }
  return null
}

/**
 * 同步驱逐内存 LRU 中的坏缓存键并等待 IndexedDB 删除落盘，
 * 供 `<img>` onError 裂图自愈在回源重拉前彻底清掉坏条目。
 */
export async function evictCachedImageKeys(keys: readonly (string | null | undefined)[]): Promise<void> {
  const unique = [...new Set(keys.filter((k): k is string => Boolean(k)))]
  if (unique.length === 0) return
  for (const key of unique) {
    imageByteCache.delete(key)
  }
  if (isImageDiskCacheAvailable()) {
    await Promise.all(unique.map((key) => deleteFromImageDiskCache(key)))
  }
}

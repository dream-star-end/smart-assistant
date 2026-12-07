/**
 * 服务端缩略图 —— `/api/media-signed?w=<width>` 的真提速面。
 *
 * **背景**:聊天气泡渲染的是容器盘上的**全尺寸 PNG**(生图/上传常有几 MB),用户在跨境
 * 链路上(仓内已知「下载慢 = 跨境带宽」)每张图都要拉完整字节 → 灰骨架长时间「加载中…」。
 * 缩略图把气泡渲染尺寸压到 webp(640/1280 宽、最高 4096px,质量 82),字节量掉一个数量级,
 * 首屏即出图。高度上限专门兜住长截图:只限宽会把 2160×19302 的图缩成约
 * 1280×11438(仍有 1460 万像素),编码/传输/移动端解码都很慢。
 *
 * **单一权威 / 语义边界**:
 *   - `w` 是**渲染参数**,不进签名语义(sign/verify 只覆盖 path+user+exp)。验签通过后
 *     才应用 `w`,由 `parseThumbnailWidth` 做白名单枚举校验(640/1280),挡任意值攻击
 *     (防攻击者用 `?w=<随机>` 撑爆缓存 / 打 sharp CPU)。
 *   - 取字节仍走**唯一权威** `containerFileProxy`(经 BufferingResponseSink 缓冲输出),
 *     不另开第二条容器取字节通路。本模块只负责:枚举校验、缓存键、resize、磁盘缓存。
 *   - `image/*` 才转;`image/svg+xml`(活跃内容)与 `image/gif`(动图,rasterize 会丢帧)
 *     直接透传原字节。非图(pdf/txt/...)本就不带 `w`。
 *
 * **磁盘缓存**:按 `sha256(userId ∥ mediaKind ∥ decodedPath ∥ width)` 键,落
 * `OPENCLAUDE_HOME/media-thumb-cache/`。**userId 进键是安全红线** —— `file` kind 的
 * `decodedPath` 是容器内绝对路径,不同用户容器里同一路径(如
 * `/home/agent/.openclaude/generated/foo.png`)指向不同内容;不带 userId 会跨租户投毒。
 * `media` kind 文件名虽是内容寻址 digest,同带 userId 更保守(容器内 tenant scope)。
 *
 * 缓存**跨发版持久化**(见 ThumbnailDiskCache):`init()` 保留有效 `.webp` 并按 `mtime`
 * 重建内存 LRU 索引,结合容量上限(`maxBytes` / `maxEntries`)与过期时间(`maxAgeMs`)自动
 * 裁剪;蓝绿双槽共享目录时仅清理陈旧 `.tmp`(>60s),且 `get()` 对内存索引未知的新文件
 * 仍回源读盘纳入索引,避免双槽并发写入误判 miss。同 key miss 经 `singleflight()` 合并,
 * 避免并发重复拉取原图与 sharp 压缩。
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import type { CapturedResponse } from './bufferingResponseSink.js'

/**
 * 白名单枚举宽度。前端按容器实际渲染尺寸 × dpr 选 640(标清/1x)或 1280(高清/2x)。
 * 只此两档 —— 枚举而非区间,任意 `w` 一律拒,缓存键空间与 CPU 面都收敛到常数。
 */
export const THUMBNAIL_WIDTHS = [640, 1280] as const
export type ThumbnailWidth = (typeof THUMBNAIL_WIDTHS)[number]

/** 缩略 webp 质量(spec ~82)。 */
const THUMBNAIL_WEBP_QUALITY = 82

/**
 * 长图缩略高度上限。与 width 一起组成 fit-inside bounding box:普通横/竖图仍由 width
 * 决定尺寸,只有按 width 缩放后仍高于 4096px 的长截图才继续等比缩小。
 */
export const THUMBNAIL_MAX_HEIGHT_PX = 4096

/**
 * 允许缓冲 + resize 的原图字节上限。超过 → 不缩、直接透传原字节(避免把超大图整个入
 * master 内存 + 喂 sharp)。spec 说气泡图「几 MB」,32MiB 给足冗余。
 */
export const THUMBNAIL_MAX_SOURCE_BYTES = 32 * 1024 * 1024

export type ParsedThumbnailWidth =
  /** 无 `w` 参数 → 取原图(灯箱/查看器/编辑器/下载走这条)。 */
  | { kind: 'none' }
  /** `w` 命中白名单。 */
  | { kind: 'width'; width: ThumbnailWidth }
  /** `w` 存在但非白名单 → handler 应 400(防任意值攻击)。 */
  | { kind: 'invalid' }

/**
 * 解析 `?w=` query 值。空/缺省 → none;非白名单(含非数字、越界)→ invalid;命中 → width。
 * `w` 不进签名,验签后由本函数守门。
 */
export function parseThumbnailWidth(raw: string | null | undefined): ParsedThumbnailWidth {
  if (raw == null || raw === '') return { kind: 'none' }
  if (!/^\d{1,5}$/.test(raw)) return { kind: 'invalid' }
  const n = Number.parseInt(raw, 10)
  if ((THUMBNAIL_WIDTHS as readonly number[]).includes(n)) {
    return { kind: 'width', width: n as ThumbnailWidth }
  }
  return { kind: 'invalid' }
}

/**
 * 该 Content-Type 是否走 webp 缩略。`image/*` 且非 svg(活跃内容,强制 attachment)、
 * 非 gif(动图,rasterize 丢帧)。其余(含非图)→ 透传原字节。
 */
export function isThumbnailableImage(contentType: string | undefined | null): boolean {
  if (!contentType) return false
  const base = (contentType.split(';')[0] ?? '').trim().toLowerCase()
  if (!base.startsWith('image/')) return false
  if (base === 'image/svg+xml') return false
  if (base === 'image/gif') return false
  return true
}

/**
 * 稳定、租户隔离的缓存键。userId 进键防跨租户投毒(见文件头注)。返回 sha256 hex,
 * 直接作为磁盘文件名(hex 无路径分隔符 / traversal 风险)。
 */
export function thumbnailCacheKey(input: {
  userId: string
  mediaKind: 'file' | 'media' | 'inbox'
  decodedPath: string
  width: number
}): string {
  const h = createHash('sha256')
  h.update(input.userId)
  h.update('\0')
  h.update(input.mediaKind)
  h.update('\0')
  h.update(input.decodedPath)
  h.update('\0')
  h.update(String(input.width))
  return h.digest('hex')
}

/**
 * 等比缩到 `width × THUMBNAIL_MAX_HEIGHT_PX` bounding box 内的 webp。
 * `withoutEnlargement` 保证不放大(普通小图只换 webp 编码),`fit:inside` 保持宽高比。
 * `rotate()` 吃 EXIF 方向(手机竖拍不至于横过来)。
 * sharp 已是 master 依赖(imageEdit 在用),无新增 npm 依赖。
 */
export async function resizeToWebpThumbnail(input: Buffer, width: number): Promise<Buffer> {
  return sharp(input, { failOn: 'error' })
    .rotate()
    .resize({
      width,
      height: THUMBNAIL_MAX_HEIGHT_PX,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .webp({ quality: THUMBNAIL_WEBP_QUALITY })
    .toBuffer()
}

/** 磁盘缩略图缓存默认总字节上限(512 MiB)。 */
export const DEFAULT_THUMBNAIL_CACHE_MAX_BYTES = 512 * 1024 * 1024

/** 磁盘缩略图缓存默认最大条目数。 */
export const DEFAULT_THUMBNAIL_CACHE_MAX_ENTRIES = 5000

/** 磁盘缩略图缓存默认过期时间(7 天)。 */
export const DEFAULT_THUMBNAIL_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** 仅清理早于 60s 的残留 `.tmp` 文件,避免蓝绿双槽并发启动时误删另一槽正在写入的临时文件。 */
const STALE_TMP_MAX_AGE_MS = 60 * 1000

/** `get()` 命中时刷新磁盘 mtime 的最小节流间隔(60s),减少高频读的热点写放大。 */
const MTIME_TOUCH_INTERVAL_MS = 60 * 1000

export interface ThumbnailDiskCacheOptions {
  maxBytes?: number
  maxEntries?: number
  maxAgeMs?: number
}

interface CacheIndexEntry {
  size: number
  mtimeMs: number
}

/**
 * 缩略图磁盘缓存。键 = thumbnailCacheKey 的 hex,落 `<dir>/<hex>.webp`。
 *
 * - init():跨发版持久化初始化(不清空目录),清理 >60s 的异常残留 `.tmp` 及空/过期 `.webp`,
 *   按 mtime 升序重建内存 LRU 索引并按 maxBytes / maxEntries 裁剪最旧项。
 * - get():校验过期时间;内存索引缺失时仍尝试读盘+stat(兼容蓝绿另一槽刚写入的文件),
 *   命中时移至 MRU 并按 60s 节流异步刷新磁盘 mtime。
 * - put():临时文件 + rename 原子落盘,更新索引并从队首(LRU)逐出超限项(不逐出当前 key)。
 * - singleflight():合并同 key 并发 miss 计算,避免重复拉取原图与 sharp 压缩。
 */
export class ThumbnailDiskCache {
  private readonly maxBytes: number
  private readonly maxEntries: number
  private readonly maxAgeMs: number
  /** 按 LRU→MRU 顺序维护(Map 迭代序:队首最旧,队尾最新)。 */
  private readonly index = new Map<string, CacheIndexEntry>()
  private totalBytes = 0
  private readonly inflight = new Map<string, Promise<unknown>>()

  constructor(private readonly dir: string, opts?: ThumbnailDiskCacheOptions) {
    this.maxBytes = opts?.maxBytes ?? DEFAULT_THUMBNAIL_CACHE_MAX_BYTES
    this.maxEntries = opts?.maxEntries ?? DEFAULT_THUMBNAIL_CACHE_MAX_ENTRIES
    this.maxAgeMs = opts?.maxAgeMs ?? DEFAULT_THUMBNAIL_CACHE_MAX_AGE_MS
  }

  /** 当前内存索引统计(供启动日志与单测核验)。 */
  stats(): { entries: number; totalBytes: number } {
    return { entries: this.index.size, totalBytes: this.totalBytes }
  }

  /**
   * 跨发版持久化初始化:确保目录存在、清理陈旧 `.tmp` 与过期/空 `.webp`、
   * 按 mtime 升序重建内存 LRU 索引并裁剪超限项。
   */
  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    this.index.clear()
    this.totalBytes = 0

    const now = Date.now()
    const dirents = await readdir(this.dir, { withFileTypes: true })
    const validEntries: Array<{ key: string; size: number; mtimeMs: number }> = []

    for (const dirent of dirents) {
      if (!dirent.isFile()) continue
      const name = dirent.name
      const fullPath = join(this.dir, name)

      if (name.endsWith('.tmp')) {
        try {
          const st = await stat(fullPath)
          if (st.isFile() && now - st.mtimeMs > STALE_TMP_MAX_AGE_MS) {
            await rm(fullPath, { force: true }).catch(() => {})
          }
        } catch {
          /* 并发 rename/delete 导致文件已消失,忽略 */
        }
        continue
      }

      if (name.endsWith('.webp')) {
        try {
          const st = await stat(fullPath)
          if (!st.isFile()) continue
          if (st.size === 0 || now - st.mtimeMs > this.maxAgeMs) {
            await rm(fullPath, { force: true }).catch(() => {})
            continue
          }
          const key = name.slice(0, -'.webp'.length)
          if (key.length > 0) {
            validEntries.push({ key, size: st.size, mtimeMs: st.mtimeMs })
          }
        } catch {
          /* 并发删除导致文件已消失,忽略 */
        }
      }
    }

    validEntries.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const entry of validEntries) {
      this.index.set(entry.key, { size: entry.size, mtimeMs: entry.mtimeMs })
      this.totalBytes += entry.size
    }

    await this.evictIfNeeded()
  }

  private pathFor(key: string): string {
    return join(this.dir, `${key}.webp`)
  }

  private removeFromIndex(key: string): void {
    const existing = this.index.get(key)
    if (!existing) return
    this.index.delete(key)
    this.totalBytes = Math.max(0, this.totalBytes - existing.size)
  }

  private touchMru(key: string, entry: CacheIndexEntry, now: number, filePath: string): void {
    this.index.delete(key)
    if (now - entry.mtimeMs > MTIME_TOUCH_INTERVAL_MS) {
      entry.mtimeMs = now
      const nowDate = new Date(now)
      void utimes(filePath, nowDate, nowDate).catch(() => {})
    }
    this.index.set(key, entry)
  }

  private async evictIfNeeded(protectedKey?: string): Promise<void> {
    if (this.index.size <= this.maxEntries && this.totalBytes <= this.maxBytes) {
      return
    }
    for (const [evictKey, entry] of this.index) {
      if (this.index.size <= this.maxEntries && this.totalBytes <= this.maxBytes) {
        break
      }
      if (evictKey === protectedKey) continue
      this.index.delete(evictKey)
      this.totalBytes = Math.max(0, this.totalBytes - entry.size)
      await rm(this.pathFor(evictKey), { force: true }).catch(() => {})
    }
  }

  async get(key: string): Promise<{ buffer: Buffer } | null> {
    const now = Date.now()
    const filePath = this.pathFor(key)
    const existing = this.index.get(key)

    if (existing) {
      if (now - existing.mtimeMs > this.maxAgeMs) {
        // 再次核验磁盘 mtime,防止蓝绿另一槽刚刚覆盖刷新了同 key 文件
        try {
          const st = await stat(filePath)
          if (st.isFile() && st.size > 0 && now - st.mtimeMs <= this.maxAgeMs) {
            const buffer = await readFile(filePath)
            if (buffer.length > 0) {
              this.totalBytes = Math.max(0, this.totalBytes - existing.size) + buffer.length
              const refreshed: CacheIndexEntry = { size: buffer.length, mtimeMs: st.mtimeMs }
              this.touchMru(key, refreshed, now, filePath)
              await this.evictIfNeeded(key)
              return { buffer }
            }
          }
        } catch {
          /* 文件不存在或不可读,按过期清理 */
        }
        this.removeFromIndex(key)
        await rm(filePath, { force: true }).catch(() => {})
        return null
      }

      try {
        const buffer = await readFile(filePath)
        if (buffer.length === 0) {
          this.removeFromIndex(key)
          await rm(filePath, { force: true }).catch(() => {})
          return null
        }
        if (buffer.length !== existing.size) {
          this.totalBytes = Math.max(0, this.totalBytes - existing.size) + buffer.length
          existing.size = buffer.length
        }
        this.touchMru(key, existing, now, filePath)
        return { buffer }
      } catch {
        this.removeFromIndex(key)
        return null
      }
    }

    // 内存索引未知(例如蓝绿切换期间另一槽刚写入磁盘):仍尝试读盘 + stat
    try {
      const st = await stat(filePath)
      if (!st.isFile()) return null
      if (st.size === 0 || now - st.mtimeMs > this.maxAgeMs) {
        await rm(filePath, { force: true }).catch(() => {})
        return null
      }
      const buffer = await readFile(filePath)
      if (buffer.length === 0) {
        await rm(filePath, { force: true }).catch(() => {})
        return null
      }
      const entry: CacheIndexEntry = { size: buffer.length, mtimeMs: st.mtimeMs }
      this.totalBytes += buffer.length
      this.touchMru(key, entry, now, filePath)
      await this.evictIfNeeded(key)
      return { buffer }
    } catch {
      return null
    }
  }

  async put(key: string, buffer: Buffer): Promise<void> {
    const dest = this.pathFor(key)
    if (buffer.length === 0 || buffer.length > this.maxBytes || this.maxEntries <= 0) {
      this.removeFromIndex(key)
      await rm(dest, { force: true }).catch(() => {})
      return
    }

    const tmp = `${dest}.${randomBytes(6).toString('hex')}.tmp`
    try {
      await writeFile(tmp, buffer, { mode: 0o600 })
      await rename(tmp, dest)
    } catch (err) {
      try {
        await rm(tmp, { force: true })
      } catch {
        /* best effort cleanup */
      }
      throw err
    }

    this.removeFromIndex(key)
    const now = Date.now()
    this.index.set(key, { size: buffer.length, mtimeMs: now })
    this.totalBytes += buffer.length
    await this.evictIfNeeded(key)
  }

  /**
   * 同 key 并发合并:同一 key 在途计算复用同一个 Promise,无论成功或失败都在
   * finally 中安全移除,允许后续请求重试。
   */
  async singleflight<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key)
    if (existing) {
      return existing as Promise<T>
    }
    const promise = Promise.resolve()
      .then(fn)
      .finally(() => {
        if (this.inflight.get(key) === promise) {
          this.inflight.delete(key)
        }
      })
    this.inflight.set(key, promise)
    return promise
  }
}

/** 大小写不敏感取单个响应头(proxy 写入的 headers 大小写混合)。 */
function getHeaderCI(
  headers: Record<string, string | string[] | number>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      const first = Array.isArray(v) ? v[0] : v
      return first == null ? undefined : String(first)
    }
  }
  return undefined
}

export type ThumbnailRenderResult =
  /** 出字节:resize 后的 webp,或(非图/gif/svg/resize 失败)透传原字节。 */
  | { kind: 'bytes'; contentType: string; body: Buffer }
  /** 上游非 200(403/404/410/503/JSON error)→ 原样回放,不缓存。 */
  | { kind: 'passthrough-error'; statusCode: number; headers: Record<string, string | string[] | number>; body: Buffer }
  /** 原图超上限未缩全 → 调用方回退成原图流式。 */
  | { kind: 'stream-original' }
  /** 已发头后 upstream 中断(缓冲不完整)→ 调用方 502,永不出损坏字节。 */
  | { kind: 'upstream-error' }

/**
 * 把 `containerFileProxy` 经 BufferingResponseSink 缓冲下来的响应,渲染成缩略结果。
 *
 * **纯函数式**(除 sharp resize + cache.put 的 IO):喂一个 CapturedResponse 即可断言
 * 「缩略缓存写入 / 非图透传 / 上游错误回放 / Content-Length」,无需真跑 proxy。
 *
 * 判定顺序:
 *   1. truncated(超 maxBytes,字节不全)→ stream-original(回退原图,绝不缩半截)。
 *   2. statusCode ≠ 200 → passthrough-error(原样回放上游错误)。
 *   3. errored(200 但缓冲中断)→ upstream-error(502)。
 *   4. 200 + image/*(非 svg/gif)→ resize webp + 落盘;resize 抛错 → 透传原字节。
 *   5. 200 + 其余(gif/svg/非图)→ 透传原字节。
 */
export async function renderThumbnail(
  cap: CapturedResponse,
  opts: { cache: ThumbnailDiskCache; cacheKey: string; width: number },
): Promise<ThumbnailRenderResult> {
  if (cap.truncated) return { kind: 'stream-original' }
  if (cap.statusCode !== 200) {
    return {
      kind: 'passthrough-error',
      statusCode: cap.statusCode,
      headers: cap.headers,
      body: cap.body,
    }
  }
  if (cap.errored) return { kind: 'upstream-error' }

  const contentType = getHeaderCI(cap.headers, 'content-type')
  if (isThumbnailableImage(contentType)) {
    try {
      const webp = await resizeToWebpThumbnail(cap.body, opts.width)
      await opts.cache.put(opts.cacheKey, webp)
      return { kind: 'bytes', contentType: 'image/webp', body: webp }
    } catch {
      // 损坏图 / sharp 不支持的编码 → 透传原字节(不缓存),永不裂图。
      return { kind: 'bytes', contentType: contentType ?? 'application/octet-stream', body: cap.body }
    }
  }
  // 非图 / gif 动图 / svg → 透传原字节。
  return { kind: 'bytes', contentType: contentType ?? 'application/octet-stream', body: cap.body }
}

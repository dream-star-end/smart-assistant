/**
 * 跨重载图片持久化缓存的轻量懒加载桥（OCV5-1084）。
 *
 * 将 `imageDiskCache.ts`（IndexedDB 建库、游标 LRU 淘汰等实现）移出入口静态闭包，
 * 守护 470 KiB 首屏 gzip 硬预算；首屏同步路径只查内存 LRU，仅在真正需要异步读/写/清盘时
 * 按需加载 `imageDiskCache.ts` 单例。
 */

export interface ImageDiskCacheApi {
  isAvailable(): boolean;
  captureDiskEpoch(): number;
  get(key: string | null | undefined): Promise<Blob | null>;
  putIfCurrentEpoch(
    key: string | null | undefined,
    blob: Blob,
    epoch: number,
  ): Promise<boolean>;
  delete(key: string | null | undefined): Promise<void>;
  clear(): Promise<void>;
}

let loadedInstance: ImageDiskCacheApi | null = null;
let loadingPromise: Promise<ImageDiskCacheApi> | null = null;
let bridgeEpoch = 0;

/** 由 `imageDiskCache.ts` 模块加载时自动注册单例（含测试静态 import 场景）。 */
export function registerImageDiskCache(instance: ImageDiskCacheApi): void {
  loadedInstance = instance;
}

/** 按需加载并返回共享 `imageDiskCache` 单例。 */
export function loadImageDiskCache(): Promise<ImageDiskCacheApi> {
  if (loadedInstance) return Promise.resolve(loadedInstance);
  if (!loadingPromise) {
    loadingPromise = import("./imageDiskCache").then((mod) => {
      loadedInstance = mod.imageDiskCache;
      return mod.imageDiskCache;
    });
  }
  return loadingPromise;
}

/** 同步判断持久化磁盘缓存当前是否可用（无需提前拉入 IDB 实现模块）。 */
export function isImageDiskCacheAvailable(): boolean {
  if (loadedInstance) return loadedInstance.isAvailable();
  return typeof indexedDB !== "undefined" && Boolean(indexedDB);
}

/** 同步捕获磁盘代次快照（结合桥接代次与已加载实例代次）。 */
export function captureImageDiskEpoch(): string {
  return `${bridgeEpoch}:${loadedInstance ? loadedInstance.captureDiskEpoch() : 0}`;
}

/** 异步按键读盘；期间若发生清盘/切号则丢弃迟到结果。 */
export async function getFromImageDiskCache(key: string | null | undefined): Promise<Blob | null> {
  if (!key || !isImageDiskCacheAvailable()) return null;
  const snapBridge = bridgeEpoch;
  try {
    const cache = await loadImageDiskCache();
    if (bridgeEpoch !== snapBridge) return null;
    const blob = await cache.get(key);
    if (bridgeEpoch !== snapBridge) return null;
    return blob;
  } catch {
    return null;
  }
}

/** 异步写盘（受桥接代次与实例 `diskEpoch` 双重守卫）。 */
export function putToImageDiskCache(key: string | null | undefined, blob: Blob): void {
  if (!key || !isImageDiskCacheAvailable()) return;
  if (loadedInstance) {
    const diskEpoch = loadedInstance.captureDiskEpoch();
    void loadedInstance.putIfCurrentEpoch(key, blob, diskEpoch);
    return;
  }
  const snapBridge = bridgeEpoch;
  void loadImageDiskCache()
    .then((cache) => {
      if (bridgeEpoch !== snapBridge) return;
      return cache.putIfCurrentEpoch(key, blob, cache.captureDiskEpoch());
    })
    .catch(() => {});
}

/** 异步删除持久化缓存中的单个坏条目（如 <img> 解码失败自愈驱逐）。 */
export async function deleteFromImageDiskCache(key: string | null | undefined): Promise<void> {
  if (!key || !isImageDiskCacheAvailable()) return;
  try {
    const cache = await loadImageDiskCache();
    await cache.delete(key);
  } catch {
    /* graceful degradation */
  }
}

/** 同步推进桥接代次并清空持久化存储（登出/换号时调用）。 */
export function clearImageDiskCache(): void {
  bridgeEpoch += 1;
  if (loadedInstance) {
    void loadedInstance.clear();
    return;
  }
  if (typeof indexedDB === "undefined" || !indexedDB) return;
  void loadImageDiskCache()
    .then((cache) => cache.clear())
    .catch(() => {});
}

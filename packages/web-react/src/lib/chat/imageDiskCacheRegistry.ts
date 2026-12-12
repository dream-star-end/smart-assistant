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

export let loadedInstance: ImageDiskCacheApi | null = null;

/** 由 `imageDiskCache.ts` 模块加载时自动注册单例（含测试静态 import 场景）。 */
export function registerImageDiskCache(instance: ImageDiskCacheApi): void {
  loadedInstance = instance;
}

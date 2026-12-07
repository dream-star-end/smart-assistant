/**
 * imageBytes 纯逻辑单测 —— 分级宽度、签名 URL 追加 w、规范化键、LRU 字节缓存、缩略复用。
 */
import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";
import {
  ImageByteCache,
  appendThumbnailWidth,
  authScopedImageIdentity,
  byteCacheKey,
  byteCacheVariant,
  detachBlobToMemory,
  evictCachedImageKeys,
  findReusableCachedImage,
  findReusableCachedImageAsync,
  findReusableCachedImageWithUrl,
  findReusableCachedImageWithUrlAsync,
  getCachedThumbnail,
  getCachedThumbnailWithUrlAsync,
  imageByteCache,
  isBrowserRenderableImageMime,
  isMediaSignedUrl,
  pickThumbnailWidth,
} from "./imageBytes";
import { createMemoryImageDiskBackend, imageDiskCache } from "./imageDiskCache";

function blobOf(n: number): Blob {
  return new Blob(["x".repeat(n)]);
}

describe("pickThumbnailWidth", () => {
  test("标屏(dpr1)小容器 → 640;retina/大容器 → 1280", () => {
    expect(pickThumbnailWidth(400, 1)).toBe(640);
    expect(pickThumbnailWidth(640, 1)).toBe(640);
    expect(pickThumbnailWidth(400, 2)).toBe(1280); // 400*2=800 > 640
    expect(pickThumbnailWidth(1000, 1)).toBe(1280);
  });
  test("非法入参回退 640", () => {
    expect(pickThumbnailWidth(0, 1)).toBe(640);
    expect(pickThumbnailWidth(Number.NaN, 1)).toBe(640);
    expect(pickThumbnailWidth(400, 0)).toBe(640);
  });
});

describe("isMediaSignedUrl / appendThumbnailWidth", () => {
  test("仅签名 URL 追加 w(渲染参数,不进签名)", () => {
    expect(isMediaSignedUrl("/api/media-signed?t=abc")).toBe(true);
    expect(isMediaSignedUrl("blob:xyz")).toBe(false);
    expect(appendThumbnailWidth("/api/media-signed?t=abc", 640)).toBe("/api/media-signed?t=abc&w=640");
    // 非签名 / null width → 原样
    expect(appendThumbnailWidth("blob:xyz", 640)).toBe("blob:xyz");
    expect(appendThumbnailWidth("/api/media-signed?t=abc", null)).toBe("/api/media-signed?t=abc");
    expect(appendThumbnailWidth("https://x/y.png", 640)).toBe("https://x/y.png");
  });
});

describe("byteCacheKey / variant — 变体隔离", () => {
  test("width → wN;null → orig;identity 空 → null(不缓存)", () => {
    expect(byteCacheVariant(640)).toBe("w640");
    expect(byteCacheVariant(null)).toBe("orig");
    // 键 = identity ∥ variant(分隔符对调用方不透明);断言含身份 + 变体、确定性、分尺寸不串。
    const k640 = byteCacheKey("/home/a.png", 640);
    expect(k640).not.toBeNull();
    expect(k640!.startsWith("/home/a.png")).toBe(true);
    expect(k640!.endsWith("w640")).toBe(true);
    expect(byteCacheKey("/home/a.png", null)!.endsWith("orig")).toBe(true);
    expect(byteCacheKey(null, 640)).toBeNull();
    expect(byteCacheKey("/x", 640)).toBe(byteCacheKey("/x", 640));
    expect(byteCacheKey("/x", 640)).not.toBe(byteCacheKey("/x", null));
    expect(byteCacheKey("/x", 640)).not.toBe(byteCacheKey("/y", 640));
  });
});

describe("authScopedImageIdentity — 跨账号隔离", () => {
  test("同路径在不同 authKey 下生成不同 identity", () => {
    const path = "/home/agent/same.png";
    expect(authScopedImageIdentity("user-a", path)).not.toBe(authScopedImageIdentity("user-b", path));
    expect(authScopedImageIdentity("user-a", path)).toBe(authScopedImageIdentity("user-a", path));
    expect(authScopedImageIdentity("user-a", null)).toBeNull();
  });
});

describe("ImageByteCache — LRU", () => {
  test("put→get 往返;null 键不缓存", () => {
    const c = new ImageByteCache(3, 1024);
    const b = blobOf(10);
    c.set("k1", b);
    expect(c.get("k1")).toBe(b);
    expect(c.get("miss")).toBeNull();
    c.set(null, b);
    expect(c.size).toBe(1);
  });

  test("超单条上限不缓存(超大原图不占内存)", () => {
    const c = new ImageByteCache(3, 8);
    c.set("big", blobOf(16)); // 16 > 8
    expect(c.get("big")).toBeNull();
    expect(c.size).toBe(0);
  });

  test("超条数上限逐 LRU;get 命中重排到 MRU 保命", () => {
    const c = new ImageByteCache(2, 1024);
    c.set("a", blobOf(1));
    c.set("b", blobOf(1));
    // 命中 a → a 成 MRU;插 c → 逐最久未用 b
    expect(c.get("a")).not.toBeNull();
    c.set("c", blobOf(1));
    expect(c.get("a")).not.toBeNull(); // 保住
    expect(c.get("b")).toBeNull(); // 被逐
    expect(c.get("c")).not.toBeNull();
    expect(c.size).toBe(2);
  });

  test("clear 推进代次，旧异步结果不得迟到写回", () => {
    const c = new ImageByteCache(3, 1024);
    const oldEpoch = c.captureEpoch();
    c.clear();
    expect(c.setIfCurrentEpoch("same-path", blobOf(8), oldEpoch)).toBe(false);
    expect(c.get("same-path")).toBeNull();

    const currentEpoch = c.captureEpoch();
    expect(c.setIfCurrentEpoch("same-path", blobOf(9), currentEpoch)).toBe(true);
    expect(c.get("same-path")?.size).toBe(9);
  });
});

describe("getCachedThumbnail — 复用缩略(优先高清)", () => {
  beforeEach(() => imageByteCache.clear());
  test("命中 w1280 优先于 w640;无缩略 → null", () => {
    const id = "/home/agent/chart.png";
    expect(getCachedThumbnail(id)).toBeNull();
    const b640 = blobOf(5);
    imageByteCache.set(byteCacheKey(id, 640), b640);
    expect(getCachedThumbnail(id)).toBe(b640);
    const b1280 = blobOf(9);
    imageByteCache.set(byteCacheKey(id, 1280), b1280);
    expect(getCachedThumbnail(id)).toBe(b1280); // 优先高清
    // orig 不算缩略
    imageByteCache.clear();
    imageByteCache.set(byteCacheKey(id, null), blobOf(3));
    expect(getCachedThumbnail(id)).toBeNull();
  });
  test("identity 空 → null", () => {
    expect(getCachedThumbnail(null)).toBeNull();
    expect(getCachedThumbnail(undefined)).toBeNull();
  });
});

describe("ImageByteCache — 总字节预算、稳定 objectURL 与 pin 延迟回收", () => {
  const RealURL = URL;
  afterEach(() => {
    vi.unstubAllGlobals();
    imageByteCache.clear();
  });

  test("总字节预算触发 LRU 淘汰,并自动回收未固定条目的 objectURL", () => {
    let seq = 0;
    const createMock = vi.fn(() => `blob:lru-${++seq}`);
    const revokeMock = vi.fn();
    vi.stubGlobal(
      "URL",
      Object.assign(class extends RealURL {}, { createObjectURL: createMock, revokeObjectURL: revokeMock }),
    );
    const c = new ImageByteCache(10, 100, 15);
    c.set("k1", blobOf(8));
    const u1 = c.getWithObjectUrl("k1");
    expect(u1?.objectUrl).toBe("blob:lru-1");
    // 再次读取复用同一个 objectURL,不重复 createObjectURL
    expect(c.getWithObjectUrl("k1")?.objectUrl).toBe("blob:lru-1");
    expect(createMock).toHaveBeenCalledTimes(1);

    // 插入 k2(8B):8+8=16 > 15 → 淘汰最旧 k1 并立即 revoke 其未固定 URL
    c.set("k2", blobOf(8));
    expect(c.get("k1")).toBeNull();
    expect(c.byteLength).toBe(8);
    expect(revokeMock).toHaveBeenCalledWith("blob:lru-1");
  });

  test("pinObjectUrl 保护在屏条目:淘汰或 clear 时延后到最后一次 unpin 再 revoke", () => {
    let seq = 0;
    const revokeMock = vi.fn();
    vi.stubGlobal(
      "URL",
      Object.assign(class extends RealURL {}, {
        createObjectURL: vi.fn(() => `blob:pin-${++seq}`),
        revokeObjectURL: revokeMock,
      }),
    );
    const c = new ImageByteCache(2, 100, 100);
    c.set("k1", blobOf(4));
    const url = c.getWithObjectUrl("k1")!.objectUrl;
    const unpinA = c.pinObjectUrl(url);
    const unpinB = c.pinObjectUrl(url);

    c.clear();
    expect(revokeMock).not.toHaveBeenCalled();

    unpinA();
    expect(revokeMock).not.toHaveBeenCalled();

    unpinB();
    expect(revokeMock).toHaveBeenCalledTimes(1);
    expect(revokeMock).toHaveBeenCalledWith(url);
  });

  test("findReusableCachedImage:缩略可复用更高分辨率缩略或 orig,orig 仅精确命中 orig", () => {
    const id = "/api/media/demo.png";
    imageByteCache.clear();
    const orig = blobOf(20);
    imageByteCache.set(byteCacheKey(id, null), orig);
    expect(findReusableCachedImage(id, 640)?.blob).toBe(orig);
    expect(findReusableCachedImage(id, 1280)?.blob).toBe(orig);
    expect(findReusableCachedImage(id, null)?.blob).toBe(orig);

    imageByteCache.clear();
    const thumb1280 = blobOf(12);
    imageByteCache.set(byteCacheKey(id, 1280), thumb1280);
    expect(findReusableCachedImage(id, 640)?.blob).toBe(thumb1280);
    expect(findReusableCachedImage(id, null)).toBeNull();

    let seq = 0;
    vi.stubGlobal(
      "URL",
      Object.assign(class extends RealURL {}, {
        createObjectURL: vi.fn(() => `blob:reuse-${++seq}`),
        revokeObjectURL: vi.fn(),
      }),
    );
    expect(findReusableCachedImageWithUrl(id, 640)?.objectUrl).toBe("blob:reuse-1");
  });

  test("isBrowserRenderableImageMime 放行常见位图并拒绝非图/HEIC", () => {
    expect(isBrowserRenderableImageMime("image/png")).toBe(true);
    expect(isBrowserRenderableImageMime("image/jpeg; charset=binary")).toBe(true);
    expect(isBrowserRenderableImageMime("image/webp")).toBe(true);
    expect(isBrowserRenderableImageMime("image/heic")).toBe(false);
    expect(isBrowserRenderableImageMime("application/pdf")).toBe(false);
  });
});

describe("ImageByteCache + imageDiskCache 持久化联动与异步查找", () => {
  const RealURL = URL;

  beforeEach(() => {
    imageDiskCache.setBackendForTest(null);
    imageByteCache.clear({ clearPersistent: true });
  });

  afterEach(() => {
    imageDiskCache.setBackendForTest(null);
    imageByteCache.clear({ clearPersistent: true });
    vi.unstubAllGlobals();
  });

  test("set/setIfCurrentEpoch 自动落盘；clear() 保留磁盘（模拟 onBootAuthed 重载）；clear({ clearPersistent: true }) 清盘并拦迟到写入", async () => {
    const backend = createMemoryImageDiskBackend();
    imageDiskCache.setBackendForTest(backend);

    const id = authScopedImageIdentity("u1", "/home/agent/reload.png")!;
    const key = byteCacheKey(id, 640)!;
    const epoch = imageByteCache.captureEpoch();
    expect(imageByteCache.setIfCurrentEpoch(key, blobOf(24), epoch)).toBe(true);
    await imageDiskCache.flush();
    expect(backend.size()).toBe(1);

    // 仅清内存（等价 onBootAuthed 整页重载）：内存 miss，但磁盘仍在
    imageByteCache.clear();
    expect(imageByteCache.get(key)).toBeNull();
    expect(backend.size()).toBe(1);

    // 异步查找命中磁盘并回填内存，且不会二次写盘（putCount 不增）
    const putCountBefore = backend.getPutCount();
    const hit = await findReusableCachedImageAsync(id, 640);
    await imageDiskCache.flush();
    expect(hit?.key).toBe(key);
    expect(hit?.blob.size).toBe(24);
    expect(imageByteCache.get(key)?.size).toBe(24);
    expect(backend.getPutCount()).toBe(putCountBefore);

    // clear({ clearPersistent: true }) 彻底清空内存+磁盘，并阻止旧代次迟到写入
    const staleEpoch = imageByteCache.captureEpoch();
    imageByteCache.clear({ clearPersistent: true });
    await imageDiskCache.flush();
    expect(backend.size()).toBe(0);
    expect(imageByteCache.setIfCurrentEpoch(key, blobOf(16), staleEpoch)).toBe(false);
    await imageDiskCache.flush();
    expect(backend.size()).toBe(0);
    expect(await findReusableCachedImageAsync(id, 640)).toBeNull();
  });

  test("findReusableCachedImageWithUrlAsync 与 getCachedThumbnailWithUrlAsync 从磁盘冷启回填并共享稳定 objectURL", async () => {
    let seq = 0;
    vi.stubGlobal(
      "URL",
      Object.assign(class extends RealURL {}, {
        createObjectURL: vi.fn(() => `blob:disk-${++seq}`),
        revokeObjectURL: vi.fn(),
      }),
    );
    const backend = createMemoryImageDiskBackend();
    imageDiskCache.setBackendForTest(backend);

    const id = authScopedImageIdentity("u1", "/home/agent/viewer.png")!;
    const k1280 = byteCacheKey(id, 1280)!;
    await imageDiskCache.put(k1280, blobOf(32));

    // 并发两次查盘回填，必须共享同一个稳定 objectURL（只调用一次 createObjectURL）
    const [a, b] = await Promise.all([
      findReusableCachedImageWithUrlAsync(id, 640),
      findReusableCachedImageWithUrlAsync(id, 640),
    ]);
    expect(a?.objectUrl).toBe("blob:disk-1");
    expect(b?.objectUrl).toBe("blob:disk-1");
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);

    // 清内存后，查看器冷启查缩略底图也能从磁盘命中 w1280
    imageByteCache.clear();
    const thumb = await getCachedThumbnailWithUrlAsync(id);
    expect(thumb?.key).toBe(k1280);
    expect(thumb?.objectUrl).toBe("blob:disk-2");
  });

  test("detachBlobToMemory 脱离 File 句柄为独立纯字节 Blob；不可读 File 返回 null", async () => {
    const f = new File(["hello-img"], "photo.png", { type: "image/png" });
    const detached = await detachBlobToMemory(f, "image/png");
    expect(detached).not.toBeNull();
    expect(detached).not.toBe(f);
    expect(detached?.size).toBe("hello-img".length);
    expect(detached?.type).toBe("image/png");

    const unreadable = {
      size: 128,
      type: "image/png",
      arrayBuffer: async () => {
        throw new Error("NotReadableError");
      },
    } as unknown as Blob;
    expect(await detachBlobToMemory(unreadable, "image/png")).toBeNull();
  });

  test("evictCachedImageKeys 同步清内存并删除磁盘坏条目，且释放未固定 objectURL", async () => {
    const revokeMock = vi.fn();
    vi.stubGlobal(
      "URL",
      Object.assign(class extends RealURL {}, {
        createObjectURL: vi.fn(() => "blob:evict-1"),
        revokeObjectURL: revokeMock,
      }),
    );
    const backend = createMemoryImageDiskBackend();
    imageDiskCache.setBackendForTest(backend);

    const k1 = byteCacheKey("u1\0/api/media/bad.png", null)!;
    const k2 = byteCacheKey("u1\0/api/media/good.png", 640)!;
    imageByteCache.set(k1, blobOf(16));
    imageByteCache.set(k2, blobOf(12));
    expect(imageByteCache.getWithObjectUrl(k1)?.objectUrl).toBe("blob:evict-1");
    await imageDiskCache.flush();
    expect(backend.size()).toBe(2);

    await evictCachedImageKeys([k1]);
    expect(imageByteCache.get(k1)).toBeNull();
    expect(await imageDiskCache.get(k1)).toBeNull();
    expect(revokeMock).toHaveBeenCalledWith("blob:evict-1");
    // 不影响其他缓存键
    expect(imageByteCache.get(k2)?.size).toBe(12);
    expect((await imageDiskCache.get(k2))?.size).toBe(12);
  });
});

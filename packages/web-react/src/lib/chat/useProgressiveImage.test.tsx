/**
 * useProgressiveImage 行为断言 —— 分级(w)、流式进度、字节复用(二开零 fetch)、
 * 原图预览(缩略先渲)、本地字节零网络、失败态。jsdom 无 IntersectionObserver → 立即拉。
 */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { byteCacheKey, imageByteCache } from "./imageBytes";
import { createMemoryImageDiskBackend, imageDiskCache, type ImageDiskBackend } from "./imageDiskCache";
import { useProgressiveImage } from "./useProgressiveImage";

let objUrlSeq = 0;

beforeEach(() => {
  imageDiskCache.setBackendForTest(null);
  imageByteCache.clear({ clearPersistent: true });
  objUrlSeq = 0;
  vi.stubGlobal("URL", {
    ...URL,
    createObjectURL: vi.fn(() => `blob:mock-${++objUrlSeq}`),
    revokeObjectURL: vi.fn(),
  });
});
afterEach(() => {
  cleanup();
  imageDiskCache.setBackendForTest(null);
  imageByteCache.clear({ clearPersistent: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** 流式 Response mock:分块吐字节,带 content-length。 */
function streamResponse(
  chunks: number[],
  opts: { status?: number; total?: number | null; contentType?: string } = {},
): Response {
  const { status = 200, contentType = "image/webp" } = opts;
  const total = opts.total === undefined ? chunks.reduce((a, b) => a + b, 0) : opts.total;
  let i = 0;
  const headers = new Headers();
  if (total != null) headers.set("content-length", String(total));
  headers.set("content-type", contentType);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    body: {
      getReader() {
        return {
          read: async () =>
            i < chunks.length
              ? { done: false, value: new Uint8Array(chunks[i++]!) }
              : { done: true, value: undefined },
        };
      },
    },
  } as unknown as Response;
}

describe("useProgressiveImage", () => {
  test("localSrc / 直链本地字节在手 → 零网络透传,不 fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() =>
      useProgressiveImage({ src: "blob:local-preview", width: 640, cacheIdentity: "/p", lazy: false }),
    );
    await waitFor(() => expect(result.current.status).toBe("loaded"));
    expect(result.current.objectUrl).toBe("blob:local-preview");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("签名 URL 缩略 → fetch 追加 ?w=640,进度到 100%,objectUrl 变 blob", async () => {
    const fetchMock = vi.fn(async () => streamResponse([300, 200, 500], { total: 1000 }));
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() =>
      useProgressiveImage({
        src: "/api/media-signed?t=v1",
        width: 640,
        cacheIdentity: "/home/agent/chart.png",
        lazy: false,
      }),
    );
    await waitFor(() => expect(result.current.status).toBe("loaded"));
    // 追加了缩略宽度(渲染参数)
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe("/api/media-signed?t=v1&w=640");
    expect(result.current.percent).toBe(100);
    expect(result.current.objectUrl?.startsWith("blob:")).toBe(true);
    expect(result.current.blobKey).toBe(byteCacheKey("/home/agent/chart.png", 640));
    // 字节已写回共享缓存(二开可复用)
    expect(imageByteCache.get(byteCacheKey("/home/agent/chart.png", 640))).not.toBeNull();
  });

  test("字节缓存命中 → 二开零 fetch、零 loading 闪(直接 loaded)", async () => {
    // 预置缩略缓存(模拟气泡已载)
    imageByteCache.set(byteCacheKey("/home/agent/chart.png", 640), new Blob(["x".repeat(50)]));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() =>
      useProgressiveImage({
        src: "/api/media-signed?t=v2",
        width: 640,
        cacheIdentity: "/home/agent/chart.png",
        lazy: false,
      }),
    );
    await waitFor(() => expect(result.current.status).toBe("loaded"));
    expect(fetchMock).not.toHaveBeenCalled(); // 命中缓存 → 零请求
    expect(result.current.objectUrl?.startsWith("blob:")).toBe(true);
  });

  test("查看器原图(width=null)miss → 先复用气泡缩略做即时预览,再拉原图无缝换", async () => {
    // 气泡已载 w1280 缩略
    imageByteCache.set(byteCacheKey("/home/agent/chart.png", 1280), new Blob(["thumb"]));
    let resolveFetch: (r: Response) => void = () => {};
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((res) => {
          resolveFetch = res;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() =>
      useProgressiveImage({
        src: "/api/media-signed?t=orig",
        width: null,
        cacheIdentity: "/home/agent/chart.png",
        lazy: false,
      }),
    );
    // 原图未到,但缩略预览已即时铺上(objectUrl 有值),状态仍 loading(顶部进度)。
    await waitFor(() => expect(result.current.objectUrl).not.toBeNull());
    expect(result.current.status).toBe("loading");
    const previewUrl = result.current.objectUrl;
    // 原图无 w(取原图)
    expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe("/api/media-signed?t=orig");
    // 原图到达 → 无缝换到原图(objectUrl 变、状态 loaded)
    await act(async () => {
      resolveFetch(streamResponse([100], { total: 100, contentType: "image/png" }));
    });
    await waitFor(() => expect(result.current.status).toBe("loaded"));
    expect(result.current.objectUrl).not.toBe(previewUrl);
  });

  test("HTTP 错误(非 2xx,不可重签)→ error 态", async () => {
    const fetchMock = vi.fn(async () => streamResponse([], { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() =>
      useProgressiveImage({ src: "/api/media-signed?t=v1", width: 640, cacheIdentity: "/p", lazy: false }),
    );
    await waitFor(() => expect(result.current.status).toBe("error"));
  });

  test("403 → 强制重签一次再拉成功", async () => {
    const resolveSrc = vi.fn(async () => "/api/media-signed?t=fresh");
    const fetchMock = vi.fn(async (url: string) =>
      url.includes("t=stale") ? streamResponse([], { status: 403 }) : streamResponse([10], { total: 10 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() =>
      useProgressiveImage({
        src: "/api/media-signed?t=stale",
        width: 640,
        cacheIdentity: "/p",
        resolveSrc,
        lazy: false,
      }),
    );
    await waitFor(() => expect(result.current.status).toBe("loaded"));
    expect(resolveSrc).toHaveBeenCalledWith({ forceResign: true });
    // 第二次 fetch 用重签后的 URL + w
    expect((fetchMock.mock.calls[1] as unknown[])[0]).toBe("/api/media-signed?t=fresh&w=640");
  });

  test("A 请求迟到不能覆盖已先完成的 B generation", async () => {
    let resolveA: (r: Response) => void = () => {};
    let resolveB: (r: Response) => void = () => {};
    const fetchMock = vi.fn(
      (url: string) =>
        new Promise<Response>((resolve) => {
          if (url.includes("t=a")) resolveA = resolve;
          else resolveB = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { result, rerender } = renderHook(
      ({ src, identity }) =>
        useProgressiveImage({ src, width: null, cacheIdentity: identity, lazy: false }),
      { initialProps: { src: "/api/media-signed?t=a", identity: "/home/agent/a.png" } },
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    rerender({ src: "/api/media-signed?t=b", identity: "/home/agent/b.png" });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    await act(async () => {
      resolveB(streamResponse([7], { total: 7, contentType: "image/png" }));
    });
    await waitFor(() => expect(result.current.status).toBe("loaded"));
    expect(result.current.blobKey).toBe(byteCacheKey("/home/agent/b.png", null));
    expect(result.current.blob?.size).toBe(7);

    // mock fetch 故意忽略 A signal 的 abort 并在 B 后才完成；alive guard 必须挡住旧提交。
    await act(async () => {
      resolveA(streamResponse([3], { total: 3, contentType: "image/png" }));
      await Promise.resolve();
    });
    expect(result.current.blobKey).toBe(byteCacheKey("/home/agent/b.png", null));
    expect(result.current.blob?.size).toBe(7);
  });

  test("切换会话重挂:复用同一稳定 objectURL,卸载不 revoke,lazy+IO 也不阻塞缓存命中", async () => {
    const observeMock = vi.fn();
    const disconnectMock = vi.fn();
    class NeverIntersectingIO {
      observe = observeMock;
      disconnect = disconnectMock;
      unobserve = vi.fn();
    }
    vi.stubGlobal("IntersectionObserver", NeverIntersectingIO);

    const key = byteCacheKey("/home/agent/session-a.png", 640);
    imageByteCache.set(key, new Blob(["thumb-bytes"]));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    // 首次挂载(即使 lazy=true 且 IO 永不触发,命中内存缓存也首帧同步 loaded)
    const first = renderHook(() =>
      useProgressiveImage({
        src: "/api/media-signed?t=v1",
        width: 640,
        cacheIdentity: "/home/agent/session-a.png",
        lazy: true,
      }),
    );
    expect(first.result.current.status).toBe("loaded");
    expect(first.result.current.objectUrl).toBe("blob:mock-1");
    expect(fetchMock).not.toHaveBeenCalled();

    // 模拟切走会话(卸载):共享缓存 URL 不应被 revoke
    first.unmount();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    // 模拟切回会话(重挂,甚至旧签名已过期 src=null 但 allowCachedWithoutSrc=true):
    // 零 createObjectURL、零 fetch、首帧直出同一个 blob URL。
    const second = renderHook(() =>
      useProgressiveImage({
        src: null,
        width: 640,
        cacheIdentity: "/home/agent/session-a.png",
        lazy: true,
        allowCachedWithoutSrc: true,
      }),
    );
    expect(second.result.current.status).toBe("loaded");
    expect(second.result.current.objectUrl).toBe("blob:mock-1");
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();

    // allowCachedWithoutSrc 默认 false 时,src=null 仍保持 idle(不破坏 ImageViewer 关闭态)
    const closedViewer = renderHook(() =>
      useProgressiveImage({
        src: null,
        width: 640,
        cacheIdentity: "/home/agent/session-a.png",
        lazy: false,
      }),
    );
    expect(closedViewer.result.current.status).toBe("idle");
    expect(closedViewer.result.current.objectUrl).toBeNull();
  });

  test("已缓存 orig(如刚上传图)可直接满足气泡缩略请求,零网络直出", () => {
    imageByteCache.set(byteCacheKey("/api/media/fresh.png", null), new Blob(["orig-bytes"]));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() =>
      useProgressiveImage({
        src: null,
        width: 1280,
        cacheIdentity: "/api/media/fresh.png",
        lazy: true,
        allowCachedWithoutSrc: true,
      }),
    );
    expect(result.current.status).toBe("loaded");
    expect(result.current.objectUrl).toBe("blob:mock-1");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("跨重载（清内存保留磁盘）后即使 src=null 未等签名，也从磁盘秒出且零网络 fetch", async () => {
    const disk = createMemoryImageDiskBackend();
    imageDiskCache.setBackendForTest(disk);

    const id = "u1\u0000/home/agent/persisted.png";
    const key = byteCacheKey(id, 640)!;
    // 上一次会话写入缓存（同步写内存 + 异步落盘）
    imageByteCache.set(key, new Blob(["persisted-thumb-bytes"]));
    await imageDiskCache.flush();

    // 模拟整页刷新重载（onBootAuthed 只清内存 LRU，不清磁盘）
    imageByteCache.clear();
    expect(imageByteCache.get(key)).toBeNull();

    class NeverIntersectingIO {
      observe = vi.fn();
      disconnect = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("IntersectionObserver", NeverIntersectingIO);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    // 此时尚未完成 /api/media-sign（src=null）且未进视口（lazy=true），但 allowCachedWithoutSrc=true
    const { result, rerender } = renderHook(
      ({ src }: { src: string | null }) =>
        useProgressiveImage({
          src,
          width: 640,
          cacheIdentity: id,
          lazy: true,
          allowCachedWithoutSrc: true,
        }),
      { initialProps: { src: null as string | null } },
    );

    await waitFor(() => expect(result.current.status).toBe("loaded"));
    expect(result.current.objectUrl).toBe("blob:mock-1");
    expect(result.current.blobKey).toBe(key);
    expect(fetchMock).not.toHaveBeenCalled();

    // 之后签名 URL 到达也不得触发任何网络请求
    rerender({ src: "/api/media-signed?t=late-sign" });
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.objectUrl).toBe("blob:mock-1");
  });

  test("竞态保护：查盘尚未返回时 src 从 null 变为签名 URL，不得取消在途查盘或误发 fetch", async () => {
    let releaseDiskRead: () => void = () => {};
    let diskReadStarted = false;
    const disk = createMemoryImageDiskBackend({
      onGet: async () => {
        diskReadStarted = true;
        await new Promise<void>((res) => {
          releaseDiskRead = res;
        });
      },
    });
    imageDiskCache.setBackendForTest(disk);

    const id = "u1\u0000/home/agent/race-hit.png";
    await imageDiskCache.put(byteCacheKey(id, 640), new Blob(["from-disk"]));

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const { result, rerender } = renderHook(
      ({ src }: { src: string | null }) =>
        useProgressiveImage({
          src,
          width: 640,
          cacheIdentity: id,
          lazy: false,
          allowCachedWithoutSrc: true,
        }),
      { initialProps: { src: null as string | null } },
    );

    await waitFor(() => expect(diskReadStarted).toBe(true));

    // 查盘途中签名 URL 到达：不得提前发 fetch
    rerender({ src: "/api/media-signed?t=arrived-mid-read" });
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();

    // 放行磁盘读取 → 直接命中磁盘，零网络请求
    await act(async () => {
      releaseDiskRead();
    });
    await waitFor(() => expect(result.current.status).toBe("loaded"));
    expect(result.current.objectUrl?.startsWith("blob:")).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("查看器冷启（原图磁盘 miss、缩略磁盘 hit）先铺磁盘缩略底图再拉原图无缝替换", async () => {
    const disk = createMemoryImageDiskBackend();
    imageDiskCache.setBackendForTest(disk);

    const id = "u1\u0000/home/agent/viewer-cold.png";
    await imageDiskCache.put(byteCacheKey(id, 1280), new Blob(["disk-thumb"]));

    let resolveFetch: (r: Response) => void = () => {};
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((res) => {
          resolveFetch = res;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() =>
      useProgressiveImage({
        src: "/api/media-signed?t=orig",
        width: null,
        cacheIdentity: id,
        lazy: false,
      }),
    );

    // 原图磁盘 miss 后会查磁盘缩略回填内存做底图预览，并启动原图拉取
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.objectUrl).not.toBeNull());
    expect(result.current.status).toBe("loading");
    const previewUrl = result.current.objectUrl;

    await act(async () => {
      resolveFetch(streamResponse([64], { total: 64, contentType: "image/png" }));
    });
    await waitFor(() => expect(result.current.status).toBe("loaded"));
    expect(result.current.objectUrl).not.toBe(previewUrl);
    expect(result.current.blob?.size).toBe(64);
  });

  test("IDB 后端抛错时安全降级，不影响正常网络拉图", async () => {
    const brokenBackend: ImageDiskBackend = {
      isAvailable: () => true,
      get: async () => {
        throw new DOMException("IDB broken", "UnknownError");
      },
      put: async () => {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      },
      touch: async () => {
        throw new Error("touch failed");
      },
      delete: async () => {
        throw new Error("delete failed");
      },
      clear: async () => {
        throw new Error("clear failed");
      },
    };
    imageDiskCache.setBackendForTest(brokenBackend);

    const fetchMock = vi.fn(async () => streamResponse([15, 25], { total: 40 }));
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() =>
      useProgressiveImage({
        src: "/api/media-signed?t=v1",
        width: 640,
        cacheIdentity: "u1\u0000/home/agent/fallback.png",
        lazy: false,
      }),
    );

    await waitFor(() => expect(result.current.status).toBe("loaded"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.blob?.size).toBe(40);
  });

  test("坏缓存触发 onImageError：驱逐内存与磁盘坏键 → 重签回源恢复 → 二次仍败切至 error 态且 reload 可重拉", async () => {
    const disk = createMemoryImageDiskBackend();
    imageDiskCache.setBackendForTest(disk);

    const id = "u1\u0000/api/media/ios-broken.png";
    const origKey = byteCacheKey(id, null)!;
    // 预置失效的 orig 缓存（模拟 iOS Safari 临时 File 句柄失效，且因命中缓存 src=null）
    imageByteCache.set(origKey, new Blob(["dead-ios-handle"], { type: "image/png" }));
    await imageDiskCache.flush();

    const resolveSrc = vi.fn(async () => "/api/media-signed?t=recovered-v1");
    const fetchMock = vi.fn(async () => streamResponse([120], { total: 120, contentType: "image/webp" }));
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() =>
      useProgressiveImage({
        src: null,
        width: 1280,
        cacheIdentity: id,
        resolveSrc,
        lazy: true,
        allowCachedWithoutSrc: true,
      }),
    );

    // 首帧命中失效缓存
    expect(result.current.status).toBe("loaded");
    const brokenUrl = result.current.objectUrl;
    expect(brokenUrl).toBe("blob:mock-1");

    // <img> 解码失败触发 onImageError → 自动驱逐内存+磁盘 orig 键并强制重签回源拉取新缩略图
    act(() => {
      expect(result.current.onImageError()).toBe(true);
    });

    await waitFor(() => {
      expect(result.current.status).toBe("loaded");
      expect(result.current.objectUrl).not.toBe(brokenUrl);
    });
    expect(resolveSrc).toHaveBeenCalledWith({ forceResign: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe("/api/media-signed?t=recovered-v1&w=1280");
    // 旧坏 orig 键已从内存与磁盘彻底清除，新缩略图已落盘
    expect(imageByteCache.get(origKey)).toBeNull();
    expect(await imageDiskCache.get(origKey)).toBeNull();
    expect(imageByteCache.get(byteCacheKey(id, 1280))?.size).toBe(120);

    // 若新拉回的字节仍无法解码（二次 onImageError）→ 停止自动循环并切至 error 态、清空 objectUrl
    act(() => {
      expect(result.current.onImageError()).toBe(true);
    });
    expect(result.current.status).toBe("error");
    expect(result.current.objectUrl).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 用户手动点击 reload() → 重新拉取并恢复 loaded
    act(() => {
      result.current.reload();
    });
    await waitFor(() => expect(result.current.status).toBe("loaded"));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.objectUrl?.startsWith("blob:")).toBe(true);
  });

  test("directSrc 触发 onImageError 切至 error 态不留坏 URL，reload 可重试", () => {
    const { result } = renderHook(() =>
      useProgressiveImage({ src: "https://example.test/broken.png", width: 640, lazy: false }),
    );
    expect(result.current.status).toBe("loaded");
    expect(result.current.objectUrl).toBe("https://example.test/broken.png");

    act(() => {
      result.current.onImageError();
    });
    expect(result.current.status).toBe("error");
    expect(result.current.objectUrl).toBeNull();

    act(() => {
      result.current.reload();
    });
    expect(result.current.status).toBe("loaded");
    expect(result.current.objectUrl).toBe("https://example.test/broken.png");
  });
});

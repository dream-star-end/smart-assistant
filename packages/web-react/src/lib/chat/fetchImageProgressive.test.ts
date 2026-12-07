/**
 * fetchImageProgressive 单测 —— 同 `(key, cacheEpoch)` in-flight 去重、订阅者独立 AbortSignal 安全取消、
 * 进度广播、磁盘缓存命中零网络复用、以及失败清理与 epoch 隔离。
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fetchProgressiveBlob } from "./fetchImageProgressive";
import { byteCacheKey, imageByteCache } from "./imageBytes";
import { createMemoryImageDiskBackend, imageDiskCache } from "./imageDiskCache";

function controlledStreamResponse(opts: { total?: number; contentType?: string } = {}) {
  const { total = 100, contentType = "image/webp" } = opts;
  const headers = new Headers();
  headers.set("content-length", String(total));
  headers.set("content-type", contentType);

  const queue: Array<Uint8Array | null> = [];
  let waiter: ((res: { done: boolean; value: Uint8Array | undefined }) => void) | null = null;
  let rejectWaiter: ((err: unknown) => void) | null = null;

  const pushChunk = (size: number) => {
    const chunk = new Uint8Array(size);
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      rejectWaiter = null;
      resolve({ done: false, value: chunk });
    } else {
      queue.push(chunk);
    }
  };

  const finish = () => {
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      rejectWaiter = null;
      resolve({ done: true, value: undefined });
    } else {
      queue.push(null);
    }
  };

  const fail = (err: unknown) => {
    if (rejectWaiter) {
      const reject = rejectWaiter;
      waiter = null;
      rejectWaiter = null;
      reject(err);
    }
  };

  const response = {
    ok: true,
    status: 200,
    headers,
    body: {
      getReader() {
        return {
          read: () => {
            if (queue.length > 0) {
              const next = queue.shift()!;
              return Promise.resolve(
                next === null ? { done: true, value: undefined } : { done: false, value: next },
              );
            }
            return new Promise<{ done: boolean; value: Uint8Array | undefined }>((res, rej) => {
              waiter = res;
              rejectWaiter = rej;
            });
          },
        };
      },
    },
  } as unknown as Response;

  return { response, pushChunk, finish, fail };
}

beforeEach(() => {
  imageDiskCache.setBackendForTest(null);
  imageByteCache.clear({ clearPersistent: true });
});

afterEach(() => {
  imageDiskCache.setBackendForTest(null);
  imageByteCache.clear({ clearPersistent: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("fetchProgressiveBlob — in-flight 去重与取消安全", () => {
  test("并发两次同 key 只发 1 次 fetch；进度广播给双方；第一个 abort 时第二个仍拿到完整 blob", async () => {
    const disk = createMemoryImageDiskBackend();
    imageDiskCache.setBackendForTest(disk);

    let capturedSignal: AbortSignal | undefined;
    const stream = controlledStreamResponse({ total: 100 });
    let resolveFetch: (r: Response) => void = () => {};
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((res) => {
        resolveFetch = res;
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const progressA: Array<[number, number | null]> = [];
    const progressB: Array<[number, number | null]> = [];

    const pA = fetchProgressiveBlob({
      url: "/api/media-signed?t=v1",
      width: 640,
      cacheIdentity: "u1\u0000/home/agent/dup.png",
      signal: ctrlA.signal,
      onProgress: (l, t) => progressA.push([l, t]),
    });
    const pB = fetchProgressiveBlob({
      url: "/api/media-signed?t=v1",
      width: 640,
      cacheIdentity: "u1\u0000/home/agent/dup.png",
      signal: ctrlB.signal,
      onProgress: (l, t) => progressB.push([l, t]),
    });

    // 等待磁盘 miss 落定后进入网络请求
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    resolveFetch(stream.response);

    // 推第一块进度 → 两个订阅者都收到
    stream.pushChunk(40);
    await vi.waitFor(() => expect(progressA).toContainEqual([40, 100]));
    expect(progressB).toContainEqual([40, 100]);

    // 第一个订阅者取消：只 reject pA，底层 fetch signal 不得被 abort！
    ctrlA.abort();
    await expect(pA).rejects.toMatchObject({ name: "AbortError" });
    expect(capturedSignal?.aborted).toBe(false);

    // 继续推剩余字节并结束 → 第二个订阅者正常拿到完整 100B blob，且内存+磁盘都已回填
    stream.pushChunk(60);
    stream.finish();
    const blobB = await pB;
    expect(blobB.size).toBe(100);
    expect(progressB).toContainEqual([100, 100]);

    const key = byteCacheKey("u1\u0000/home/agent/dup.png", 640)!;
    expect(imageByteCache.get(key)?.size).toBe(100);
    await imageDiskCache.flush();
    expect((await imageDiskCache.get(key))?.size).toBe(100);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("全部订阅者都 abort 后才中止底层 fetch，且后续新请求能重新拉取", async () => {
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener("abort", () =>
          rej(new DOMException("aborted", "AbortError")),
        );
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = fetchProgressiveBlob({
      url: "/api/media-signed?t=v1",
      width: 640,
      cacheIdentity: "u1\u0000/home/agent/cancel-all.png",
      signal: c1.signal,
    });
    const p2 = fetchProgressiveBlob({
      url: "/api/media-signed?t=v1",
      width: 640,
      cacheIdentity: "u1\u0000/home/agent/cancel-all.png",
      signal: c2.signal,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    c1.abort();
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    expect(signals[0]?.aborted).toBe(false);

    c2.abort();
    await expect(p2).rejects.toMatchObject({ name: "AbortError" });
    expect(signals[0]?.aborted).toBe(true);

    // 清理后下一次调用会重新发 fetch
    const stream = controlledStreamResponse({ total: 12 });
    fetchMock.mockImplementationOnce(async () => {
      stream.pushChunk(12);
      stream.finish();
      return stream.response;
    });
    const got = await fetchProgressiveBlob({
      url: "/api/media-signed?t=v2",
      width: 640,
      cacheIdentity: "u1\u0000/home/agent/cancel-all.png",
    });
    expect(got.size).toBe(12);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("查缓存链路：内存 miss → 磁盘命中回填内存零网络；width=null 仅查 orig，缩略可复用高档或 orig", async () => {
    const disk = createMemoryImageDiskBackend();
    imageDiskCache.setBackendForTest(disk);
    const id = "u1\u0000/home/agent/from-disk.png";

    // 仅磁盘有 w1280（内存为空）
    await imageDiskCache.put(byteCacheKey(id, 1280), new Blob(["thumb-1280"]));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    // 请求 w640 缩略 → 复用磁盘中的 w1280，零网络并回填内存
    const progress: Array<[number, number | null]> = [];
    const thumb = await fetchProgressiveBlob({
      url: "/api/media-signed?t=v1",
      width: 640,
      cacheIdentity: id,
      onProgress: (l, t) => progress.push([l, t]),
    });
    expect(thumb.size).toBe(10);
    expect(progress).toEqual([[10, 10]]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(imageByteCache.get(byteCacheKey(id, 1280))?.size).toBe(10);

    // 请求原图(width=null) → 不得复用 w1280，必须走网络拉原图
    const stream = controlledStreamResponse({ total: 50, contentType: "image/png" });
    fetchMock.mockImplementationOnce(async () => {
      stream.pushChunk(50);
      stream.finish();
      return stream.response;
    });
    const orig = await fetchProgressiveBlob({
      url: "/api/media-signed?t=orig",
      width: null,
      cacheIdentity: id,
    });
    expect(orig.size).toBe(50);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe("/api/media-signed?t=orig");
  });

  test("clear() 推进 epoch 后，新代次不复挂旧代次在途请求且旧结果不得回填缓存", async () => {
    let resolveOld: (r: Response) => void = () => {};
    let resolveNew: (r: Response) => void = () => {};
    let call = 0;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((res) => {
          call += 1;
          if (call === 1) resolveOld = res;
          else resolveNew = res;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const id = "u1\u0000/home/agent/same.png";
    const pOld = fetchProgressiveBlob({
      url: "/api/media-signed?t=old",
      width: 640,
      cacheIdentity: id,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 换号清空缓存 → epoch 推进
    imageByteCache.clear({ clearPersistent: true });

    const pNew = fetchProgressiveBlob({
      url: "/api/media-signed?t=new",
      width: 640,
      cacheIdentity: id,
    });
    // 必须发起新的 fetch，不得复用旧 epoch 的在途请求
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const oldStream = controlledStreamResponse({ total: 11 });
    oldStream.pushChunk(11);
    oldStream.finish();
    resolveOld(oldStream.response);
    await pOld;
    // 旧请求迟到不得写回新代次缓存
    expect(imageByteCache.get(byteCacheKey(id, 640))).toBeNull();

    const newStream = controlledStreamResponse({ total: 22 });
    newStream.pushChunk(22);
    newStream.finish();
    resolveNew(newStream.response);
    const newBlob = await pNew;
    expect(newBlob.size).toBe(22);
    expect(imageByteCache.get(byteCacheKey(id, 640))?.size).toBe(22);
  });
});

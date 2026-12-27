/**
 * ZoomableImage(共享图片灯箱)行为测试 —— 2026-07-07 boss 反馈"agent 响应的
 * 图表不支持放大预览"。契约:缩略图是可聚焦按钮,点击开 Radix Dialog 全尺寸预览
 * (含"新标签打开原图"逃生口),关闭按钮收起。
 *
 * 签名 URL 点击时权威测试 —— 2026-07-10 用户 175 "下载不了文件" 410 死循环根因。
 * 契约:下载/开原图发生的那一刻解析签名 URL(缓存过期自动重签);fetch 拿到
 * 410/403 → 强制重签一次再试。禁止任何交互路径冻结挂载时的旧 URL。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import type { MediaRef } from "../../lib/chat/frames";
import {
  authScopedImageIdentity,
  byteCacheKey,
  imageByteCache,
} from "../../lib/chat/imageBytes";
import { createMemoryImageDiskBackend, imageDiskCache } from "../../lib/chat/imageDiskCache";
import { ImageEditActionsContext } from "./imageEditActions";
import { Media, MediaSignProvider, SignedFileCard, SignedImg, SignedVideo, useSignedSrc, ZoomableImage } from "./media";
import { loadBeforeAll } from "../../test/moduleLoad";

// 点开图片/视频后断言查看器与活跃播放器内容:懒加载 chunk 先在用例窗口外取好(src/test/moduleLoad.ts)。
loadBeforeAll(() => import("../ImageViewer"));
loadBeforeAll(() => import("./InlineVideoActive"));

afterEach(() => {
  cleanup();
  delete (globalThis as { __OC_FILECARD_SNIFF?: string }).__OC_FILECARD_SNIFF;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

let __objUrlSeq = 0;
/** 真 URL 构造器(模块加载时捕获,早于任何 stub)。 */
const RealURL = URL;
/**
 * URL 桩:jsdom 未实现 createObjectURL,桩成可辨识值 —— 但必须**保留真构造器**:
 * 查看器(ImageViewer)是懒块(首屏预算),vitest 运行时解析动态 import 要 `new URL(...)`,
 * 旧写法 `{ ...URL, createObjectURL }` 把全局 URL 换成普通对象,懒块一加载即 "URL is not a constructor"。
 */
function stubObjectUrl(createObjectURL: () => string) {
  const createObjectURLMock = vi.fn(createObjectURL);
  vi.stubGlobal(
    "URL",
    Object.assign(class extends RealURL {}, { createObjectURL: createObjectURLMock, revokeObjectURL: vi.fn() }),
  );
  return createObjectURLMock;
}
/** 流式 image Response(缩略 fetch 用):默认 1KB webp。 */
function streamImageResponse(size = 1024): Response {
  let done = false;
  const headers = new Headers({ "content-length": String(size), "content-type": "image/webp" });
  return {
    ok: true,
    status: 200,
    headers,
    body: {
      getReader() {
        return {
          read: async () =>
            done ? { done: true, value: undefined } : ((done = true), { done: false, value: new Uint8Array(size) }),
        };
      },
    },
  } as unknown as Response;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  imageDiskCache.setBackendForTest(null);
  imageByteCache.clear({ clearPersistent: true });
  __objUrlSeq = 0;
  // 渐进加载完成后 blob→objectURL:jsdom 未实现 createObjectURL,桩成可辨识值(见 stubObjectUrl)。
  stubObjectUrl(() => `blob:obj-${++__objUrlSeq}`);
  // 缩略/原图渐进 fetch 默认成功(个别用例可再 vi.stubGlobal 覆盖)。
  vi.stubGlobal("fetch", vi.fn(async () => streamImageResponse()));
});

describe("ZoomableImage 灯箱", () => {
  // 编辑入口的显隐单一权威 = ImageEditActionsContext.submitImageEdit(image2 门控)。
  const withEdit = (node: ReactNode, canEdit: boolean) => (
    <ImageEditActionsContext.Provider value={canEdit ? { submitImageEdit: vi.fn() } : {}}>
      <MediaSignProvider sign={null}>{node}</MediaSignProvider>
    </ImageEditActionsContext.Provider>
  );

  test("可编辑时缩略图左下角出现「编辑」入口,不可编辑时隐藏", () => {
    const { rerender } = render(withEdit(<ZoomableImage src={src} alt="拟合曲线" />, false));
    expect(screen.queryByRole("button", { name: "编辑图片" })).not.toBeInTheDocument();
    rerender(withEdit(<ZoomableImage src={src} alt="拟合曲线" />, true));
    expect(screen.getByRole("button", { name: "编辑图片" })).toBeInTheDocument();
    rerender(withEdit(<ZoomableImage src={src} alt="拟合曲线" />, false));
    expect(screen.queryByRole("button", { name: "编辑图片" })).not.toBeInTheDocument();
  });

  test("点「编辑」胶囊 → 开查看器 view 模式(三选:编辑/评论/调整大小),不再直达圈选(§5a)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 500 }) as unknown as Response));
    render(withEdit(<ZoomableImage src={src} alt="拟合曲线" />, true));
    fireEvent.click(screen.getByRole("button", { name: "编辑图片" }));
    // 落查看器 view 模式:底部三动作条出现,而非直接进圈选编辑器。
    for (const label of ["编辑", "评论", "调整大小"]) {
      expect(await screen.findByRole("button", { name: label })).toBeInTheDocument();
    }
    expect(screen.queryByRole("button", { name: "关闭图片编辑器" })).not.toBeInTheDocument();
  });

  const src = "https://example.test/chart.png";

  test("缩略态渲染 img + 可访问的放大按钮", () => {
    render(<ZoomableImage src={src} alt="拟合曲线" imgClassName="max-h-72" />);
    const btn = screen.getByRole("button", { name: /放大查看 拟合曲线/ });
    expect(btn).toBeInTheDocument();
    const img = screen.getByAltText("拟合曲线");
    expect(img).toHaveAttribute("src", src);
    expect(img.className).toContain("max-h-72");
  });

  test("点击缩略图 → 打开全屏查看器:四动作条 + 更多菜单逃生口;关闭收起", async () => {
    render(<ZoomableImage src={src} alt="拟合曲线" />);
    fireEvent.click(screen.getByRole("button", { name: /放大查看/ }));
    // 全屏查看器展示大图(缩略图 + 查看器两张同 alt)。查看器是懒块(首屏预算),首开要等模块解析。
    await waitFor(() => expect(screen.getAllByAltText("拟合曲线").length).toBeGreaterThanOrEqual(2));
    // 底部三动作条(圆钮 + 中文标签;「移除」已下线)。
    for (const label of ["编辑", "评论", "调整大小"]) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
    }
    expect(screen.queryByRole("button", { name: "移除" })).not.toBeInTheDocument();
    // 「新标签打开原图」逃生口收进更多菜单。media M-14 后「更多」是 Radix DropdownMenu:
    // pointerDown 开菜单、菜单项 role=menuitem(media.md §6.3 X-M1;与 ImageViewer.test 同一套开合写法)。
    const more = screen.getByRole("button", { name: "更多" });
    fireEvent.pointerDown(more, { button: 0, pointerType: "mouse" });
    expect(await screen.findByRole("menuitem", { name: /新标签打开原图/ })).toBeInTheDocument();
    // 先 Esc 关菜单(菜单开着时 DismissableLayer 会吞掉外部点击),再点关闭按钮收起查看器。
    fireEvent.keyDown(document.activeElement ?? document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "关闭预览" }));
    expect(screen.queryByRole("button", { name: "编辑" })).not.toBeInTheDocument();
  });

  test("无 alt → 按钮名回退'放大查看图片'", () => {
    render(<ZoomableImage src={src} alt="" />);
    expect(screen.getByRole("button", { name: "放大查看图片" })).toBeInTheDocument();
  });
});

/** 递增签名 mock:每次调用签出新版本 URL,便于断言"点击时用的是第几版"。 */
function makeSignMock() {
  let n = 0;
  const sign = vi.fn(async (paths: string[]) => {
    n += 1;
    return Object.fromEntries(paths.map((p) => [p, `/api/media-signed?t=v${n}`]));
  });
  return sign;
}

function mockResponse(status: number, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    body: null,
  } as unknown as Response;
}

describe("MediaSignProvider 批签", () => {
  test("同一轮挂载的不同路径合并成一次 sign(paths)", async () => {
    const sign = vi.fn(async (paths: string[]) =>
      Object.fromEntries(paths.map((path) => [path, `/api/media-signed?t=${encodeURIComponent(path)}`])),
    );
    const first = "/home/agent/.openclaude/generated/a.pdf";
    const second = "/home/agent/.openclaude/generated/b.docx";

    render(
      <MediaSignProvider sign={sign} authKey="admin-session:1:s1">
        <SignedFileCard src={first} filename="a.pdf" />
        <SignedFileCard src={second} filename="b.docx" />
      </MediaSignProvider>,
    );

    await waitFor(() => expect(sign).toHaveBeenCalledTimes(1));
    expect(new Set(sign.mock.calls[0][0])).toEqual(new Set([first, second]));
    expect(await screen.findByRole("link", { name: /a\.pdf/ })).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: /b\.docx/ })).toBeInTheDocument();
  });

  test("OCV5-1577 路径段级 .. 穿越在本地预筛拦截，放行合法双点文件名，不连坐同批正常图片", async () => {
    const sign = vi.fn(async (paths: string[]) => {
      if (paths.some((p) => /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(p))) {
        throw Object.assign(new Error("paths must not contain .. traversal"), { status: 400, code: "VALIDATION" });
      }
      return Object.fromEntries(paths.map((p) => [p, `/api/media-signed?t=${encodeURIComponent(p)}`]));
    });
    const good1 = "/home/agent/.openclaude/generated/report..final.png";
    const bad = "/home/agent/.openclaude/generated/../secret.png";
    const good2 = "/home/agent/.openclaude/generated/2026..2027.png";

    render(
      <MediaSignProvider sign={sign} authKey="u3">
        <SignedImg src={good1} alt="示例1" />
        <SignedImg src={bad} alt="" />
        <SignedImg src={good2} alt="示例2" />
      </MediaSignProvider>,
    );

    await waitFor(() => expect(sign).toHaveBeenCalledTimes(1));
    expect(new Set(sign.mock.calls[0][0])).toEqual(new Set([good1, good2]));
    expect(await screen.findByAltText("示例1")).toBeInTheDocument();
    expect(await screen.findByAltText("示例2")).toBeInTheDocument();
    expect(await screen.findByText("媒体暂不可用")).toBeInTheDocument();
    expect(screen.queryByText("媒体加载中…")).not.toBeInTheDocument();
  });

  test("OCV5-1577 服务端对单条路径返回 400 时二分隔离坏路径，其余正常图片照常渲染", async () => {
    const poisoned = "/home/agent/.openclaude/generated/poisoned-item.png";
    const good1 = "/home/agent/.openclaude/generated/ok-1.png";
    const good2 = "/home/agent/.openclaude/generated/ok-2.png";
    const sign = vi.fn(async (paths: string[]) => {
      if (paths.includes(poisoned)) {
        throw Object.assign(new Error("invalid path"), { status: 400, code: "VALIDATION" });
      }
      return Object.fromEntries(paths.map((p) => [p, `/api/media-signed?t=${encodeURIComponent(p)}`]));
    });

    render(
      <MediaSignProvider sign={sign} authKey="u3">
        <SignedImg src={good1} alt="正常图A" />
        <SignedImg src={poisoned} alt="" />
        <SignedImg src={good2} alt="正常图B" />
      </MediaSignProvider>,
    );

    expect(await screen.findByAltText("正常图A")).toBeInTheDocument();
    expect(await screen.findByAltText("正常图B")).toBeInTheDocument();
    expect(await screen.findByText("媒体暂不可用")).toBeInTheDocument();
  });

  test("OCV5-1577 非 400 错误（如 500）不拆批放大请求，且 SignedImg 展示失败态与可点击重试", async () => {
    let fail = true;
    const sign = vi.fn(async (paths: string[]) => {
      if (fail) throw Object.assign(new Error("server error"), { status: 500 });
      return Object.fromEntries(paths.map((p) => [p, `/api/media-signed?t=${encodeURIComponent(p)}`]));
    });
    const p1 = "/home/agent/.openclaude/generated/retry-1.png";
    const p2 = "/home/agent/.openclaude/generated/retry-2.png";

    render(
      <MediaSignProvider sign={sign} authKey="u3">
        <SignedImg src={p1} alt="" />
        <SignedImg src={p2} alt="" />
      </MediaSignProvider>,
    );

    await waitFor(() => expect(screen.getAllByText("媒体暂不可用")).toHaveLength(2));
    // 500 错误只打 1 次批次请求，不触发二分重试放大
    expect(sign).toHaveBeenCalledTimes(1);

    fail = false;
    fireEvent.click(screen.getAllByRole("button", { name: "重试" })[0]);
    await waitFor(() => expect(sign).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("button", { name: "放大查看图片" })).toBeInTheDocument();
  });
});

describe("SignedFileCard 点击时签名(410 死循环根因)", () => {
  const path = "/home/agent/.openclaude/generated/报表.html";

  beforeEach(() => {
    // 只假 Date(缓存 TTL 判定用),timer/微任务保持真实,waitFor 才能正常推进。
    vi.useFakeTimers({ toFake: ["Date"] });
  });

  test("挂载后缓存已过期 → 点击下载现场重签,fetch 用的是新 URL", async () => {
    const sign = makeSignMock();
    const fetchMock = vi.fn(async () => mockResponse(200, { "content-length": "10" }));
    vi.stubGlobal("fetch", fetchMock);
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    render(
      <MediaSignProvider sign={sign}>
        <SignedFileCard src={path} filename="报表.html" />
      </MediaSignProvider>,
    );
    const card = await screen.findByRole("link", { name: /报表\.html/ });
    expect(sign).toHaveBeenCalledTimes(1); // 挂载态签 v1

    // 用户看回复 5 分钟后才点下载:前端缓存(4min)已过期
    vi.advanceTimersByTime(5 * 60_000);
    fireEvent.click(card);

    await waitFor(() => expect(anchorClick).toHaveBeenCalled());
    expect(sign).toHaveBeenCalledTimes(2); // 点击时重签 v2,而不是复用挂载时的 v1
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls as unknown[][])[0]?.[0]).toBe("/api/media-signed?t=v2");
  });

  test("本地缓存未过期但服务端 410 → 强制重签一次重试成功", async () => {
    const sign = makeSignMock();
    const fetchMock = vi.fn(async (url: string) =>
      url.includes("t=v1") ? mockResponse(410) : mockResponse(200, { "content-length": "10" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    render(
      <MediaSignProvider sign={sign}>
        <SignedFileCard src={path} filename="报表.html" />
      </MediaSignProvider>,
    );
    const card = await screen.findByRole("link", { name: /报表\.html/ });
    fireEvent.click(card); // 缓存命中 v1 → 服务端裁决 410 → 重签 v2 → 成功

    await waitFor(() => expect(anchorClick).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/media-signed?t=v1");
    expect(fetchMock.mock.calls[1][0]).toBe("/api/media-signed?t=v2");
    expect(screen.queryByText("下载失败")).not.toBeInTheDocument();
  });

  test("重签后仍失败 → error 态(重试 + 直接下载兜底可见)", async () => {
    const sign = makeSignMock();
    const fetchMock = vi.fn(async () => mockResponse(410));
    vi.stubGlobal("fetch", fetchMock);

    render(
      <MediaSignProvider sign={sign}>
        <SignedFileCard src={path} filename="报表.html" />
      </MediaSignProvider>,
    );
    fireEvent.click(await screen.findByRole("link", { name: /报表\.html/ }));

    expect(await screen.findByText("下载失败")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /继续/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "直接下载" })).toBeInTheDocument();
  });

  test("idle href 不暴露挂载态 signed URL；+6min 点击/右键均 t=v2", async () => {
    const sign = makeSignMock();
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      mockResponse(200, { "content-length": "10" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const hrefs: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      hrefs.push(this.getAttribute("href") || this.href);
    });

    render(
      <MediaSignProvider sign={sign}>
        <SignedFileCard src={path} filename="报表.html" />
      </MediaSignProvider>,
    );
    const card = await screen.findByRole("link", { name: /报表\.html/ });
    expect(card.getAttribute("href")).toBe("#");
    expect(card.getAttribute("href")).not.toContain("media-signed");

    vi.advanceTimersByTime(6 * 60_000);
    fireEvent.click(card);
    await waitFor(() => expect(hrefs.length).toBeGreaterThan(0));
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toContain("/api/media-signed?t=v2");

    hrefs.length = 0;
    fireEvent.contextMenu(card);
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => String(c[0]) === "/api/media-signed?t=v2")).toBe(true));
  });

  test("flag 关：410 JSON 小文件仍走旧 nativeDownload 路径（不嗅探）", async () => {
    const sign = makeSignMock();
    const body = JSON.stringify({ error: { code: "GONE", message: "signed URL expired" } });
    const fetchMock = vi.fn(async () => mockResponse(200, { "content-length": String(body.length) }));
    vi.stubGlobal("fetch", fetchMock);
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    render(
      <MediaSignProvider sign={sign}>
        <SignedFileCard src="/home/agent/.openclaude/generated/报表.docx" filename="报表.docx" />
      </MediaSignProvider>,
    );
    fireEvent.click(await screen.findByRole("link", { name: /报表\.docx/ }));
    await waitFor(() => expect(anchorClick).toHaveBeenCalled());
    expect(screen.queryByText("下载失败")).not.toBeInTheDocument();
  });

  test("VITE_OC_FILECARD_SNIFF=1：410/JSON blob 不得 saveBlob 成 .docx", async () => {
    (globalThis as { __OC_FILECARD_SNIFF?: string }).__OC_FILECARD_SNIFF = "1";
    const sign = makeSignMock();
    const json = JSON.stringify({
      error: { code: "GONE", message: "signed URL expired", request_id: "a".repeat(32) },
    });
    const jsonBytes = new TextEncoder().encode(json);
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (String(url).includes("/api/client-errors")) {
        return mockResponse(200);
      }
      const headers = { "content-length": String(jsonBytes.byteLength), "content-type": "application/json" };
      if (String(url).includes("t=v1")) {
        return {
          ok: false,
          status: 410,
          headers: new Headers(headers),
          arrayBuffer: async () => jsonBytes.buffer,
          body: null,
        } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(headers),
        arrayBuffer: async () => jsonBytes.buffer.slice(0),
        body: {
          getReader() {
            let done = false;
            return {
              read: async () =>
                done ? { done: true, value: undefined } : ((done = true), { done: false, value: jsonBytes }),
            };
          },
        },
      } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    const createObjectURL = stubObjectUrl(() => "blob:should-not-save");

    render(
      <MediaSignProvider sign={sign}>
        <SignedFileCard src="/home/agent/.openclaude/generated/报表.docx" filename="报表.docx" />
      </MediaSignProvider>,
    );
    fireEvent.click(await screen.findByRole("link", { name: /报表\.docx/ }));
    expect(await screen.findByText("下载失败")).toBeInTheDocument();
    expect(createObjectURL).not.toHaveBeenCalled();
    const friction = fetchMock.mock.calls.filter((c) => String(c[0]).includes("/api/client-errors"));
    expect(friction.length).toBeGreaterThan(0);
    const bodies = friction.map((c) => JSON.parse(String(c[1]?.body)));
    expect(bodies.some((b) => b.code === "EMPTY_OR_MAGIC" && b.surface === "artifacts")).toBe(true);
  });
});

describe("用户气泡媒体缩略图:/api/media 收口签名管线(iOS/CF 下 401 持久裂图根治)", () => {
  test("/api/media 上传媒体经 media-sign 换签名 URL 后再挂 <img>,不再裸 URL 靠 cookie", async () => {
    const sign = makeSignMock();
    const media: MediaRef[] = [{ kind: "image", url: "/api/media/abc.png", filename: "图.png" }];
    render(
      <MediaSignProvider sign={sign}>
        <Media media={media} />
      </MediaSignProvider>,
    );
    // 签名前占位(加载中),不会先挂裸 /api/media URL。
    await waitFor(() => expect(sign).toHaveBeenCalledWith(["/api/media/abc.png"]));
    // 渐进加载:对签名 URL 追加缩略 w 后 fetch,完成后 <img> 挂 blob objectURL(非裸 URL 靠 cookie)。
    const img = await screen.findByAltText("图.png");
    await waitFor(() => expect(img.getAttribute("src")?.startsWith("blob:")).toBe(true));
    const fetched = (globalThis.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(
      (c) => String(c[0]),
    );
    // 缩略请求走签名 URL + w=640(渲染参数);裸 /api/media URL 绝不被请求(那正是会 401 的形态)。
    expect(fetched.some((u) => u === "/api/media-signed?t=v1&w=640")).toBe(true);
    expect(fetched.some((u) => u.includes("/api/media/abc.png"))).toBe(false);
    expect(img.getAttribute("src")).not.toBe("/api/media/abc.png");
  });

  test("非图媒体条(audio /api/media)同样走签名(那条 401 的 mp3 同类)", async () => {
    const sign = makeSignMock();
    const media: MediaRef[] = [{ kind: "audio", url: "/api/media/b99bc530.mp3" }];
    const { container } = render(
      <MediaSignProvider sign={sign}>
        <Media media={media} />
      </MediaSignProvider>,
    );
    await waitFor(() => expect(sign).toHaveBeenCalledWith(["/api/media/b99bc530.mp3"]));
    await waitFor(() => {
      const audio = container.querySelector("audio");
      expect(audio?.getAttribute("src")).toBe("/api/media-signed?t=v1");
    });
  });

  test("乐观气泡:localSrc(本地 blob)优先直渲,不触发签名(上传→回显窗口不裂图)", async () => {
    const sign = makeSignMock();
    const media: MediaRef[] = [
      { kind: "image", url: "/api/media/abc.png", localSrc: "blob:local-preview", filename: "图.png" },
    ];
    render(
      <MediaSignProvider sign={sign}>
        <Media media={media} />
      </MediaSignProvider>,
    );
    const img = await screen.findByAltText("图.png");
    expect(img.getAttribute("src")).toBe("blob:local-preview");
    expect(sign).not.toHaveBeenCalled(); // 本地字节在手,无需签名/网络
  });
});

describe("聊天视频点击才挂载、单实例互斥与防 ArkWeb 遮挡(OCV5-765)", () => {
  // 空闲态不挂 <video>（防止鸿蒙 ArkWeb 提前起系统原生层抢触摸与并发拉流）；
  // 点击后才签名挂载唯一页内 <video>，收起 / 播完 / 抽屉打开时立即销毁原生层。
  test("气泡附件视频(MediaItem)默认只渲封面、零签名请求；点击才挂带 playsinline 的 <video>", async () => {
    const sign = makeSignMock();
    const media: MediaRef[] = [{ kind: "video", url: "/api/media/clip.mp4", filename: "clip.mp4" }];
    const { container } = render(
      <MediaSignProvider sign={sign}>
        <Media media={media} />
      </MediaSignProvider>,
    );
    expect(container.querySelector("video")).toBeNull();
    expect(sign).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /播放视频 clip\.mp4/ }));
    await waitFor(() => expect(container.querySelector("video")?.getAttribute("src")).toBe("/api/media-signed?t=v1"));
    const video = container.querySelector("video") as HTMLVideoElement;
    expect(sign).toHaveBeenCalledTimes(1);
    expect(video.hasAttribute("playsinline")).toBe(true);
    expect(video.getAttribute("webkit-playsinline")).toBe("true");
    expect(video.getAttribute("x5-playsinline")).toBe("true");
    expect(video.getAttribute("preload")).toBe("metadata");
    expect(video.hasAttribute("autoplay")).toBe(false);
  });

  test("markdown 内联成片(SignedVideo)丢弃透传 autoPlay、playsInline 关不掉，且单实例互斥+可收起", async () => {
    const sign = makeSignMock();
    const path = "/home/agent/.openclaude/generated/film.mp4";
    const { container } = render(
      <MediaSignProvider sign={sign}>
        <SignedVideo src={path} autoPlay playsInline={false} />
        <SignedVideo src={path} />
        <SignedVideo src={path} />
      </MediaSignProvider>,
    );
    expect(container.querySelectorAll("video")).toHaveLength(0);
    expect(sign).not.toHaveBeenCalled();

    const playButtons = screen.getAllByRole("button", { name: /播放视频 film\.mp4/ });
    expect(playButtons).toHaveLength(3);

    fireEvent.click(playButtons[0]!);
    await waitFor(() => expect(container.querySelectorAll("video")).toHaveLength(1));
    const first = container.querySelector("video") as HTMLVideoElement;
    expect(first.hasAttribute("playsinline")).toBe(true);
    expect(first.hasAttribute("autoplay")).toBe(false);
    expect(first.autoplay).toBe(false);

    // 点第二个同路径视频时，第一个立刻卸载，页面同时最多 1 个 <video>。
    fireEvent.click(screen.getAllByRole("button", { name: /播放视频 film\.mp4/ })[0]!);
    await waitFor(() => expect(container.querySelectorAll("video")).toHaveLength(1));

    // 点收起视频立即卸载 <video>。
    fireEvent.click(screen.getByRole("button", { name: "收起视频" }));
    expect(container.querySelector("video")).toBeNull();
  });

  test("打开侧栏抽屉(aria-hidden)或播完(ended)时立即卸载 <video>，防止原生层挡住侧栏", async () => {
    const { container } = render(
      <div data-testid="app-root">
        <MediaSignProvider sign={makeSignMock()}>
          <SignedVideo src="/home/agent/.openclaude/generated/drawer.mp4" />
        </MediaSignProvider>
      </div>,
    );
    fireEvent.click(screen.getByRole("button", { name: /播放视频 drawer\.mp4/ }));
    await waitFor(() => expect(container.querySelector("video")).not.toBeNull());

    // 模拟 Radix Sheet/Dialog 打开侧栏抽屉时给背景树设置 aria-hidden="true"。
    const appRoot = screen.getByTestId("app-root");
    act(() => {
      appRoot.setAttribute("aria-hidden", "true");
    });
    await waitFor(() => expect(container.querySelector("video")).toBeNull());

    act(() => {
      appRoot.removeAttribute("aria-hidden");
    });
    fireEvent.click(screen.getByRole("button", { name: /播放视频 drawer\.mp4/ }));
    const video = await waitFor(() => {
      const v = container.querySelector("video");
      expect(v).not.toBeNull();
      return v as HTMLVideoElement;
    });
    fireEvent.ended(video);
    await waitFor(() => expect(container.querySelector("video")).toBeNull());
    expect(screen.getByRole("button", { name: /重新播放视频 drawer\.mp4/ })).toBeInTheDocument();
  });

  test("video onError 强制重签一次，二次失败则收起成 HTML 错误卡不留坏原生层", async () => {
    const sign = makeSignMock();
    const { container } = render(
      <MediaSignProvider sign={sign}>
        <SignedVideo src="/home/agent/.openclaude/generated/retry.mp4" />
      </MediaSignProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /播放视频 retry\.mp4/ }));
    await waitFor(() => expect(container.querySelector("video")?.getAttribute("src")).toBe("/api/media-signed?t=v1"));

    fireEvent.error(container.querySelector("video")!);
    await waitFor(() => expect(container.querySelector("video")?.getAttribute("src")).toBe("/api/media-signed?t=v2"));
    expect(sign).toHaveBeenCalledTimes(2);

    fireEvent.error(container.querySelector("video")!);
    await waitFor(() => expect(container.querySelector("video")).toBeNull());
    expect(screen.getByRole("button", { name: /视频加载失败 retry\.mp4/ })).toBeInTheDocument();
  });
});

describe("ImageViewer 开启/下载时刷新签名(点击时签名不回归)", () => {
  test("authKey 换号后 A 原图迟到写回，也不能覆盖 B 的相同 signPath", async () => {
    const path = "/home/agent/same.png";
    const gateA = deferred<Response>();
    const fetchMock = vi.fn((url: string) =>
      url.includes("t=account-a") ? gateA.promise : Promise.resolve(streamImageResponse(7)),
    );
    vi.stubGlobal("fetch", fetchMock);

    const view = render(
      <MediaSignProvider sign={null} authKey="account-a">
        <ZoomableImage
          src="/api/media-signed?t=account-a"
          alt="同路径图"
          signPath={path}
          thumbWidth={640}
        />
      </MediaSignProvider>,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    view.rerender(
      <MediaSignProvider sign={null} authKey="account-b">
        <ZoomableImage
          src="/api/media-signed?t=account-b"
          alt="同路径图"
          signPath={path}
          thumbWidth={640}
        />
      </MediaSignProvider>,
    );
    const keyA = byteCacheKey(authScopedImageIdentity("account-a", path), 640);
    const keyB = byteCacheKey(authScopedImageIdentity("account-b", path), 640);
    await waitFor(() => expect(imageByteCache.get(keyB)?.size).toBe(7));

    // fetch mock 故意无视 AbortSignal，让旧账号请求在 B 完成后才返回并写缓存。
    await act(async () => {
      gateA.resolve(streamImageResponse(3));
      await Promise.resolve();
    });
    await waitFor(() => expect(imageByteCache.get(keyA)?.size).toBe(3));
    expect(imageByteCache.get(keyB)?.size).toBe(7);
  });

  test("传 signPath → 开查看器现场重签,大图 src 用新 URL", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const sign = makeSignMock();
    render(
      <MediaSignProvider sign={sign}>
        <ZoomableImage src="/api/media-signed?t=stale" alt="图表" signPath="/home/agent/a.png" />
      </MediaSignProvider>,
    );
    vi.advanceTimersByTime(5 * 60_000); // 挂载 5 分钟后才点开大图,挂载缓存已过期
    fireEvent.click(screen.getByRole("button", { name: /放大查看/ }));
    // 开查看器**现场重签**(点击时签名铁律不回归):signPath 被重新 sign()。原图字节按 identity
    // 复用(缩略/原图共享缓存),故不必再打网络 —— 重签发生 + 大图挂 blob 即证。
    await waitFor(() => expect(sign).toHaveBeenCalledWith(["/home/agent/a.png"]));
    await waitFor(() => {
      const imgs = screen.getAllByAltText("图表") as HTMLImageElement[];
      expect(imgs.some((im) => im.getAttribute("src")?.startsWith("blob:"))).toBe(true);
    });
  });

  test("点下载 → 复用查看器已拉原图 Blob,不再导航重下 signed URL", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const sign = makeSignMock();
    const hrefs: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      hrefs.push(this.href);
    });
    render(
      <MediaSignProvider sign={sign}>
        <ZoomableImage src="/api/media-signed?t=stale" alt="图表" signPath="/home/agent/a.png" />
      </MediaSignProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /放大查看/ })); // 开查看器 → 现签并拉原图
    // 查看器是懒块:等模块解析、顶栏出现后再点下载 → pending 复用同一原图 fetch
    fireEvent.click(await screen.findByRole("button", { name: "下载" }));
    await waitFor(() => expect(hrefs.length).toBeGreaterThan(0));
    expect(hrefs.some((h) => h.startsWith("blob:"))).toBe(true);
    // 气泡缩略 + 查看器原图各一次；下载本身不得再产生第三个网络请求。
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
  });

  test("SignedFileCard 提供「工作台预览」主入口并派发 oc:open-workbench 事件", async () => {
    const sign = makeSignMock();
    const received: unknown[] = [];
    const onOpen = (ev: Event) => received.push((ev as CustomEvent).detail);
    window.addEventListener("oc:open-workbench", onOpen);
    try {
      render(
        <MediaSignProvider sign={sign}>
          <SignedFileCard src="/home/agent/.openclaude/workspace/report.md" filename="report.md" />
        </MediaSignProvider>,
      );
      const previewBtn = await screen.findByTestId("signed-file-workbench-preview");
      fireEvent.click(previewBtn);
      expect(received).toEqual([
        {
          path: "/home/agent/.openclaude/workspace/report.md",
          title: "report.md",
          tab: "outputs",
        },
      ]);
    } finally {
      window.removeEventListener("oc:open-workbench", onOpen);
    }
  });

  test("OCV5-1518: SignedFileCard inline 胶囊形态支持工作台预览、下载错误就地恢复与不可达路径回退 code", async () => {
    const sign = vi.fn(async (paths: string[]) =>
      Object.fromEntries(
        paths
          .filter((p) => !p.includes("unresolvable"))
          .map((p) => [p, `/api/media-signed?p=${encodeURIComponent(p)}`]),
      ),
    );
    const fetchMock = vi.fn(async () => mockResponse(410));
    vi.stubGlobal("fetch", fetchMock);
    const received: unknown[] = [];
    const onOpen = (ev: Event) => received.push((ev as CustomEvent).detail);
    window.addEventListener("oc:open-workbench", onOpen);
    try {
      const { container } = render(
        <MediaSignProvider sign={sign}>
          <SignedFileCard
            src="/home/agent/.openclaude/generated/季度复盘.docx"
            filename="季度复盘.docx"
            variant="inline"
            fallbackCode="/home/agent/.openclaude/generated/季度复盘.docx"
          />
          <SignedFileCard
            src="/home/agent/.openclaude/workspace/unresolvable.conf"
            filename="unresolvable.conf"
            variant="inline"
            fallbackCode="/home/agent/.openclaude/workspace/unresolvable.conf"
          />
        </MediaSignProvider>,
      );

      const link = await screen.findByRole("link", { name: "季度复盘.docx" });
      expect(link.closest("[data-filecard-variant]")).toHaveAttribute("data-filecard-variant", "inline");

      const previewBtn = await screen.findByTestId("signed-file-workbench-preview");
      fireEvent.click(previewBtn);
      expect(received).toEqual([
        {
          path: "/home/agent/.openclaude/generated/季度复盘.docx",
          title: "季度复盘.docx",
          tab: "outputs",
        },
      ]);

      // 不可达路径结算后退回 <code>
      await waitFor(() => {
        expect(container.querySelector("code")).toHaveTextContent(
          "/home/agent/.openclaude/workspace/unresolvable.conf",
        );
      });

      // 行内态下载失败就地显示失败与恢复入口，不离开 inline 形态
      fireEvent.click(link);
      const errLabel = await screen.findByText("下载失败");
      expect(errLabel.closest("[data-filecard-variant]")).toHaveAttribute("data-filecard-variant", "inline");
      expect(screen.getByRole("button", { name: /继续/ })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "直接下载" })).toBeInTheDocument();
    } finally {
      window.removeEventListener("oc:open-workbench", onOpen);
    }
  });

  test("MediaSignProvider 同轮超过 32 条路径自动拆批签名（不触发 /api/media-sign 400 上限）", async () => {
    const batchSizes: number[] = [];
    const sign = vi.fn(async (paths: string[]) => {
      batchSizes.push(paths.length);
      return Object.fromEntries(paths.map((p, idx) => [p, `/api/media-signed?t=ok-${paths.length}-${idx}`]));
    });

    function Probe({ path }: { path: string }) {
      const { url } = useSignedSrc(path);
      return <span data-testid={`probe-${path}`}>{url ?? "pending"}</span>;
    }

    const paths = Array.from({ length: 40 }, (_, i) => `/api/media/img-${i}.png`);
    render(
      <MediaSignProvider sign={sign}>
        {paths.map((p) => (
          <Probe key={p} path={p} />
        ))}
      </MediaSignProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("probe-/api/media/img-39.png").textContent).toContain("/api/media-signed?t=ok-");
    });
    expect(batchSizes).toEqual([32, 8]);
    expect(screen.getByTestId("probe-/api/media/img-0.png").textContent).toContain("/api/media-signed?t=ok-");
  });
});

describe("切换会话图片不重加载与无灰骨架闪烁", () => {
  test("Media 卸载重挂(即使超过 4min 签名 TTL)→ 零重签、零 fetch、首帧直出同一 blob URL", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const sign = makeSignMock();
    const media: MediaRef[] = [{ kind: "image", url: "/api/media/session-pic.png", filename: "截图.png" }];

    // 首次进入会话 A:签名 1 次 + 拉缩略 1 次
    const first = render(
      <MediaSignProvider sign={sign} authKey="u-1">
        <Media media={media} />
      </MediaSignProvider>,
    );
    const firstImg = (await screen.findByAltText("截图.png")) as HTMLImageElement;
    await waitFor(() => expect(firstImg.getAttribute("src")?.startsWith("blob:")).toBe(true));
    const initialBlobUrl = firstImg.getAttribute("src");
    expect(sign).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);

    // 切换离开会话 A(整树卸载)并经过 6 分钟(旧签名 URL 已过 4min 本地 TTL)
    first.unmount();
    vi.advanceTimersByTime(6 * 60_000);

    // 切回会话 A(整树重挂):零重签、零 fetch、首帧即见同一张图且无「加载中…」骨架
    render(
      <MediaSignProvider sign={sign} authKey="u-1">
        <Media media={media} />
      </MediaSignProvider>,
    );
    const secondImg = screen.getByAltText("截图.png") as HTMLImageElement;
    expect(secondImg.getAttribute("src")).toBe(initialBlobUrl);
    expect(screen.queryByText("加载中…")).not.toBeInTheDocument();
    expect(sign).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  test("刚上传原图写入缓存后(切换会话剥离 localSrc)→ 气泡与查看器零网络直出", async () => {
    const sign = makeSignMock();
    const path = "/api/media/fresh-upload.png";
    const key = byteCacheKey(authScopedImageIdentity("u-1", path), null);
    imageByteCache.set(key, new Blob(["fresh-png-bytes"], { type: "image/png" }));
    const cachedUrl = imageByteCache.getWithObjectUrl(key)!.objectUrl;

    // 切换会话后服务端历史不再带 localSrc,仅剩 url=/api/media/...
    render(
      <MediaSignProvider sign={sign} authKey="u-1">
        <Media media={[{ kind: "image", url: path, filename: "刚发的图.png" }]} />
      </MediaSignProvider>,
    );
    const img = screen.getByAltText("刚发的图.png") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe(cachedUrl);
    expect(screen.queryByText("加载中…")).not.toBeInTheDocument();
    expect(sign).not.toHaveBeenCalled();
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  test("SignedImg(Markdown 行内图)切换会话回访且签名过期 → 零重签、零 fetch、复用同 blob URL", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const sign = makeSignMock();
    const path = "/home/agent/.openclaude/generated/plot.png";

    const first = render(
      <MediaSignProvider sign={sign} authKey="u-1">
        <SignedImg src={path} alt="结果图" />
      </MediaSignProvider>,
    );
    const firstImg = (await screen.findByAltText("结果图")) as HTMLImageElement;
    await waitFor(() => expect(firstImg.getAttribute("src")?.startsWith("blob:")).toBe(true));
    const initialBlobUrl = firstImg.getAttribute("src");
    expect(sign).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);

    first.unmount();
    vi.advanceTimersByTime(6 * 60_000);

    render(
      <MediaSignProvider sign={sign} authKey="u-1">
        <SignedImg src={path} alt="结果图" />
      </MediaSignProvider>,
    );
    const secondImg = screen.getByAltText("结果图") as HTMLImageElement;
    expect(secondImg.getAttribute("src")).toBe(initialBlobUrl);
    expect(screen.queryByText("加载中…")).not.toBeInTheDocument();
    expect(sign).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  test("iOS 坏缓存自愈：<img> onError 驱逐坏 orig 缓存并自动重签回源恢复；二次失败切至「加载失败 · 点击继续」绝不裸露裂图", async () => {
    const disk = createMemoryImageDiskBackend();
    imageDiskCache.setBackendForTest(disk);

    const sign = makeSignMock();
    const path = "/api/media/ios-stale-upload.png";
    const origKey = byteCacheKey(authScopedImageIdentity("u-1", path), null)!;
    // 模拟刚上传后写入 orig 缓存（含内存+磁盘），随后句柄在 iOS Safari 失效
    imageByteCache.set(origKey, new Blob(["stale-ios-file"], { type: "image/png" }));
    await imageDiskCache.flush();
    const staleUrl = imageByteCache.getWithObjectUrl(origKey)!.objectUrl;

    render(
      <MediaSignProvider sign={sign} authKey="u-1">
        <Media media={[{ kind: "image", url: path, filename: "手机截图.png" }]} />
      </MediaSignProvider>,
    );

    const img = screen.getByAltText("手机截图.png") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe(staleUrl);
    expect(sign).not.toHaveBeenCalled();

    // 1. 首次 <img> 解码失败：自动驱逐坏 orig 键，重签并回源拉取新缩略图
    fireEvent.error(img);
    await waitFor(() => {
      const recovered = screen.getByAltText("手机截图.png") as HTMLImageElement;
      expect(recovered.getAttribute("src")).not.toBe(staleUrl);
      expect(recovered.getAttribute("src")?.startsWith("blob:")).toBe(true);
    });
    expect(sign).toHaveBeenCalledTimes(1);
    expect(sign).toHaveBeenCalledWith([path]);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    expect(imageByteCache.get(origKey)).toBeNull();
    expect(await imageDiskCache.get(origKey)).toBeNull();

    // 2. 若回源结果仍解码失败：卸载坏 <img> 并切到「加载失败 · 点击继续」重试态
    fireEvent.error(screen.getByAltText("手机截图.png"));
    expect(await screen.findByRole("alert")).toHaveTextContent("加载失败 · 点击继续");
    expect(screen.queryByAltText("手机截图.png")).not.toBeInTheDocument();

    // 3. 点击重试按钮可重新拉取恢复图片
    fireEvent.click(screen.getByRole("button", { name: /继续加载 手机截图\.png/ }));
    await waitFor(() => {
      const retried = screen.getByAltText("手机截图.png") as HTMLImageElement;
      expect(retried.getAttribute("src")?.startsWith("blob:")).toBe(true);
    });
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
  });
});

describe("窄屏长文件名附件容器与卡片不溢出", () => {
  test("Media 容器锁定 w-full min-w-0 max-w-full，SignedFileCard 与兜底文件卡均具备 min-w-0/max-w-full/truncate", async () => {
    const sign = makeSignMock();
    const longName = "client_secret_987654321098-abcdefghijklmnopqrstuvwxyz1234a6n165r7e9d1e6.apps.googleusercontent.com.json";
    const { container } = render(
      <MediaSignProvider sign={sign}>
        <Media
          className="justify-end"
          media={[
            { kind: "file", url: `/home/agent/.openclaude/uploads/${longName}`, filename: longName },
            { kind: "file", url: `https://example.test/${longName}`, filename: `direct-${longName}` },
            { kind: "file", filename: `none-${longName}` },
          ]}
        />
      </MediaSignProvider>,
    );

    await screen.findByTestId("signed-file-workbench-preview");
    const wrapper = container.firstElementChild as HTMLElement;
    expect(wrapper.className).toContain("w-full");
    expect(wrapper.className).toContain("min-w-0");
    expect(wrapper.className).toContain("max-w-full");
    expect(wrapper.className).toContain("justify-end");

    const signedCard = screen.getByTestId("signed-file-workbench-preview").parentElement as HTMLElement;
    expect(signedCard.className).toContain("min-w-0");
    expect(signedCard.className).toContain("max-w-full");

    const directLink = screen.getByTitle(`direct-${longName}`);
    expect(directLink.className).toContain("min-w-0");
    expect(directLink.className).toContain("max-w-full");
    expect(directLink.querySelector("span.truncate")).toHaveTextContent(`direct-${longName}`);

    const noneSpan = screen.getByTitle(`none-${longName}`);
    expect(noneSpan.className).toContain("min-w-0");
    expect(noneSpan.className).toContain("max-w-full");
    expect(noneSpan.querySelector("span.truncate")).toHaveTextContent(`none-${longName}`);
  });
});

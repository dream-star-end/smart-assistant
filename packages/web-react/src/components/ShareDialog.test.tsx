import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import type { ChatMessage } from "../lib/chat/model";
import { prefetchMarkdownImpl } from "./Markdown";
import { loadBeforeAll } from "../test/moduleLoad";
import { preloadToolBody } from "./tool/lazyToolBody";

// 渲染工具卡展开体的断言要等懒加载的 tool bodies;先在用例窗口外取好(src/test/moduleLoad.ts)。
loadBeforeAll(preloadToolBody);

// 断言渲染后的 Markdown 正文要等懒加载的 MarkdownImpl;先在用例窗口外取好(src/test/moduleLoad.ts)。
loadBeforeAll(prefetchMarkdownImpl);

const renderShareCard = vi.fn();
const saveBlob = vi.fn();
const printHtmlDocument = vi.fn((_html: string) => true);
const createSessionShareMock = vi.fn();
const listSessionSharesMock = vi.fn();
const revokeSessionShareMock = vi.fn();
vi.mock("../lib/chat/shareCard", async (orig) => ({
  ...(await orig<typeof import("../lib/chat/shareCard")>()),
  renderShareCard: (...args: unknown[]) => renderShareCard(...args),
}));
vi.mock("../lib/chat/download", () => ({ saveBlob: (...args: unknown[]) => saveBlob(...args) }));
vi.mock("../lib/chat/exportHtml", async (orig) => ({
  ...(await orig<typeof import("../lib/chat/exportHtml")>()),
  printHtmlDocument: (html: string) => printHtmlDocument(html),
}));
vi.mock("../lib/api/sessionShareApi", () => ({
  createSessionShare: (...args: unknown[]) => createSessionShareMock(...args),
  listSessionShares: (...args: unknown[]) => listSessionSharesMock(...args),
  revokeSessionShare: (...args: unknown[]) => revokeSessionShareMock(...args),
}));

import { ShareDialog } from "./ShareDialog";
import { ToastProvider } from "./ui/Toast";

const realMatchMedia = window.matchMedia;
afterEach(() => {
  cleanup();
  window.matchMedia = realMatchMedia;
  // biome-ignore lint/performance/noDelete: 去掉实例上的桩,回到原型上的 getter
  delete (navigator as { userAgent?: string }).userAgent;
  // biome-ignore lint/performance/noDelete: 同上
  delete (navigator as { share?: unknown }).share;
  // biome-ignore lint/performance/noDelete: 同上
  delete (navigator as { canShare?: unknown }).canShare;
});

/** 模拟触屏 / UA / 系统分享能力。 */
function env({ touch = false, ua, share }: { touch?: boolean; ua?: string; share?: (data: ShareData) => Promise<void> }) {
  window.matchMedia = ((query: string) =>
    ({ matches: touch && query.includes("coarse"), media: query, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList) as typeof window.matchMedia;
  if (ua) Object.defineProperty(navigator, "userAgent", { value: ua, configurable: true });
  if (share) {
    Object.defineProperty(navigator, "share", { value: share, configurable: true });
    Object.defineProperty(navigator, "canShare", { value: () => true, configurable: true });
  }
}

const writeText = vi.fn(async (_text: string) => {});
beforeEach(() => {
  renderShareCard.mockReset();
  saveBlob.mockReset();
  printHtmlDocument.mockClear();
  createSessionShareMock.mockReset();
  listSessionSharesMock.mockReset();
  revokeSessionShareMock.mockReset();
  listSessionSharesMock.mockResolvedValue([]);
  writeText.mockClear();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});

function msg(partial: Partial<ChatMessage> & Pick<ChatMessage, "id" | "role">): ChatMessage {
  return { text: "", ts: 1, ...partial };
}

const MESSAGES = [
  msg({ id: "u1", role: "user", text: "整理客户名单" }),
  msg({ id: "a1", role: "assistant", text: "正在读取 /私有目录/客户名单", _clientMessageId: "u1" }),
  msg({ id: "t1", role: "tool", text: "Read", _clientMessageId: "u1" }),
  msg({ id: "a2", role: "assistant", text: "整理好了，共 12 位。", _clientMessageId: "u1" }),
];

function open(props: Partial<Parameters<typeof ShareDialog>[0]> = {}) {
  return render(
    <ToastProvider>
      <ShareDialog
        open
        onOpenChange={() => {}}
        messages={MESSAGES}
        sending={false}
        title="客户名单"
        agentName="全能助手"
        {...props}
      />
    </ToastProvider>,
  );
}

describe("ShareDialog", () => {
  it.each(["关闭", "卸载"])("%s时取消正在读取的预览图片", async (action) => {
    const read = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (this: FileReader) {
      Object.defineProperty(this, "readyState", { value: FileReader.LOADING, configurable: true });
    });
    const abort = vi.spyOn(FileReader.prototype, "abort").mockImplementation(function (this: FileReader) {
      Object.defineProperty(this, "readyState", { value: FileReader.DONE, configurable: true });
      this.dispatchEvent(new ProgressEvent("abort"));
    });
    renderShareCard.mockResolvedValue({ blob: new Blob(["png"], { type: "image/png" }), layout: {} });
    try {
      const view = open();
      await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      await act(async () => {
        if (action === "卸载") view.unmount();
        else view.rerender(
          <ToastProvider>
            <ShareDialog open={false} onOpenChange={() => {}} messages={MESSAGES} sending={false} title="客户名单" agentName="全能助手" />
          </ToastProvider>,
        );
      });
      expect(abort).toHaveBeenCalledTimes(1);
    } finally {
      read.mockRestore();
      abort.mockRestore();
    }
  });

  it("关闭后绘图才完成时不会再启动图片读取", async () => {
    let finishRender!: (value: { blob: Blob; layout: object }) => void;
    renderShareCard.mockReturnValue(new Promise((resolve) => { finishRender = resolve; }));
    const read = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(() => {});
    try {
      const view = open();
      await waitFor(() => expect(renderShareCard).toHaveBeenCalledTimes(1));
      view.unmount();
      await act(async () => {
        finishRender({ blob: new Blob(["png"], { type: "image/png" }), layout: {} });
      });
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  it("生成长图后显示预览;保存图片用会话标题命名", async () => {
    const blob = new Blob(["png"], { type: "image/png" });
    renderShareCard.mockResolvedValue({ blob, layout: {} });
    open();
    // 预览用 data: URL,内置浏览器长按才存得下来(OCV5-371)。
    expect((await screen.findByRole("img", { name: "分享长图预览" })).getAttribute("src")).toMatch(/^data:image\/png;base64,/);
    const input = renderShareCard.mock.calls[0][0] as { messages: { text: string }[] };
    expect(input.messages.map((m) => m.text)).toEqual(["整理客户名单", "整理好了，共 12 位。"]);
    fireEvent.click(screen.getByRole("button", { name: /保存图片/ }));
    expect(saveBlob).toHaveBeenCalledWith(blob, "客户名单.png");
  });

  it("复制文字只含提问与最终回答,不含过程", async () => {
    renderShareCard.mockResolvedValue({ blob: new Blob(["png"]), layout: {} });
    open();
    await screen.findByRole("img", { name: "分享长图预览" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /复制文字/ }));
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const text = writeText.mock.calls[0][0] as string;
    expect(text).toContain("【客户名单】");
    expect(text).toContain("整理好了，共 12 位。");
    expect(text).not.toContain("/私有目录");
  });

  it("画布不可用时提示并仍可复制文字;保存图片不可点", async () => {
    renderShareCard.mockRejectedValue(new Error("canvas unavailable"));
    open();
    expect(await screen.findByText("当前浏览器无法生成图片，可以复制文字分享。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /保存图片/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /复制文字/ })).toBeEnabled();
  });

  it("没有可分享内容时显示空态,不调用绘制", async () => {
    open({ messages: [] });
    expect(await screen.findByText("这个会话还没有可以分享的内容。")).toBeInTheDocument();
    expect(renderShareCard).not.toHaveBeenCalled();
  });

  it("生成中提示不含进行中的回答", async () => {
    renderShareCard.mockResolvedValue({ blob: new Blob(["png"]), layout: {} });
    open({ sending: true });
    expect(await screen.findByText("这一轮还在生成，分享内容不含进行中的回答。")).toBeInTheDocument();
    await waitFor(() => expect(renderShareCard).toHaveBeenCalled());
    const input = renderShareCard.mock.calls[0][0] as { messages: { text: string }[] };
    expect(input.messages.map((m) => m.text)).toEqual(["整理客户名单"]);
  });

  it("打开后消息数组被就地追加、sending 变化,切换范围仍用打开时的快照(code r1 #4)", async () => {
    renderShareCard.mockResolvedValue({ blob: new Blob(["png"]), layout: {} });
    const live = [...MESSAGES];
    const view = open({ messages: live });
    await screen.findByRole("img", { name: "分享长图预览" });
    live.push(
      msg({ id: "u2", role: "user", text: "再查一下" }),
      msg({ id: "a3", role: "assistant", text: "正在读取 /私有目录/另一份", _clientMessageId: "u2" }),
    );
    live[3].text = "被就地改写";
    view.rerender(
      <ToastProvider>
        <ShareDialog open onOpenChange={() => {}} messages={live} sending title="客户名单" agentName="全能助手" />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole("radio", { name: "全部" }));
    await waitFor(() => expect(renderShareCard.mock.calls.length).toBeGreaterThan(1));
    const last = renderShareCard.mock.calls.at(-1)?.[0] as { messages: { text: string }[] };
    expect(last.messages.map((m) => m.text)).toEqual(["整理客户名单", "整理好了，共 12 位。"]);
  });

  it("默认 Markdown 导出使用实时完整消息和标题,不受图片快照和范围影响", async () => {
    renderShareCard.mockResolvedValue({ blob: new Blob(["png"]), layout: {} });
    const live = [
      msg({ id: "u1", role: "user", text: "第一轮问题" }),
      msg({ id: "a1", role: "assistant", text: "第一轮原回答", _clientMessageId: "u1" }),
      msg({ id: "u2", role: "user", text: "第二轮问题" }),
      msg({ id: "a2", role: "assistant", text: "第二轮回答", _clientMessageId: "u2" }),
      msg({ id: "u3", role: "user", text: "第三轮问题" }),
      msg({ id: "a3", role: "assistant", text: "第三轮回答", _clientMessageId: "u3" }),
    ];
    const view = open({ messages: live });
    await screen.findByRole("img", { name: "分享长图预览" });
    live[1].text = "第一轮更新回答";
    live.push(
      msg({ id: "u4", role: "user", text: "第四轮问题" }),
      msg({ id: "process4", role: "assistant", text: "PRIVATE_PROCESS", _clientMessageId: "u4" }),
      msg({ id: "tool4", role: "tool", text: "PRIVATE_TOOL", _clientMessageId: "u4" }),
      msg({ id: "a4", role: "assistant", text: "第四轮进行中回答", _clientMessageId: "u4" }),
    );
    view.rerender(
      <ToastProvider>
        <ShareDialog open onOpenChange={() => {}} messages={live} sending title="新/标题" agentName="全能助手" />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole("radio", { name: "最近三轮" }));
    await waitFor(() => {
      const image = renderShareCard.mock.calls.at(-1)?.[0] as { messages: { text: string }[] };
      expect(image.messages.map((m) => m.text)).toEqual([
        "第一轮问题", "第一轮原回答", "第二轮问题", "第二轮回答", "第三轮问题", "第三轮回答",
      ]);
    });
    fireEvent.click(screen.getByRole("button", { name: /导出 Markdown/ }));
    await waitFor(() => expect(saveBlob).toHaveBeenCalledTimes(1));
    const [blob, filename] = saveBlob.mock.calls[0] as [Blob, string];
    expect(filename).toBe("新_标题.md");
    expect(blob.type).toBe("text/markdown;charset=utf-8");
    const markdown = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(blob);
    });
    expect(markdown).toContain("第一轮问题");
    expect(markdown).toContain("第一轮更新回答");
    expect(markdown).toContain("第四轮问题");
    expect(markdown).not.toContain("第一轮原回答");
    expect(markdown).toContain("第四轮进行中回答");
    expect(markdown).toContain("## 助手（未完成）");
    expect(markdown).not.toContain("PRIVATE_PROCESS");
    expect(markdown).not.toContain("PRIVATE_TOOL");
  });

  it("桌面浏览器即使支持系统分享也不显示「分享…」,保存图片为主按钮", async () => {
    renderShareCard.mockResolvedValue({ blob: new Blob(["png"], { type: "image/png" }), layout: {} });
    env({ touch: false, share: vi.fn(async () => {}) });
    open();
    await screen.findByRole("img", { name: "分享长图预览" });
    expect(screen.queryByRole("button", { name: /分享…/ })).toBeNull();
    expect(screen.getByRole("button", { name: /保存图片/ })).toBeEnabled();
    expect(screen.queryByText("也可以长按图片直接保存或转发。")).toBeNull();
  });

  it("触屏且支持文件分享时「分享…」把 PNG 文件交给系统分享", async () => {
    const blob = new Blob(["png"], { type: "image/png" });
    renderShareCard.mockResolvedValue({ blob, layout: {} });
    const share = vi.fn(async (_data: ShareData) => {});
    env({ touch: true, share });
    open();
    await screen.findByRole("img", { name: "分享长图预览" });
    expect(screen.getByText("也可以长按图片直接保存或转发。")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /分享…/ }));
    });
    expect(share).toHaveBeenCalledTimes(1);
    const files = share.mock.calls[0][0].files ?? [];
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe("客户名单.png");
    expect(files[0].type).toBe("image/png");
  });

  it("微信内置浏览器:提示长按图片,隐藏保存 / 复制图片,保留复制文字", async () => {
    renderShareCard.mockResolvedValue({ blob: new Blob(["png"], { type: "image/png" }), layout: {} });
    env({
      touch: true,
      ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 MicroMessenger/8.0.50",
      share: vi.fn(async () => {}),
    });
    open();
    await screen.findByRole("img", { name: "分享长图预览" });
    expect(screen.getByText("长按下方图片，选择「保存图片」或「发送给朋友」")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /保存图片/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /复制图片/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /分享…/ })).toBeNull();
    expect(screen.getByRole("button", { name: /复制文字/ })).toBeEnabled();
  });

  it("「导出 Markdown」保留原导出功能,不挤在底部按钮栏里", async () => {
    renderShareCard.mockResolvedValue({ blob: new Blob(["png"]), layout: {} });
    const onExportMarkdown = vi.fn();
    open({ onExportMarkdown });
    const link = screen.getByRole("button", { name: /导出 Markdown/ });
    expect(link).toHaveClass("whitespace-nowrap");
    expect(link.closest("[data-share-body]")).not.toBeNull();
    fireEvent.click(link);
    expect(onExportMarkdown).toHaveBeenCalledTimes(1);
    expect(saveBlob).not.toHaveBeenCalled();
  });

  it("支持「导出 HTML」与「打印 / 另存为 PDF」入口", async () => {
    renderShareCard.mockResolvedValue({ blob: new Blob(["png"]), layout: {} });
    open();
    await screen.findByRole("img", { name: "分享长图预览" });

    fireEvent.click(screen.getByRole("button", { name: /导出 HTML/ }));
    await waitFor(() => expect(saveBlob).toHaveBeenCalledTimes(1));
    const [htmlBlob, htmlName] = saveBlob.mock.calls[0] as [Blob, string];
    expect(htmlName).toBe("客户名单.html");
    expect(htmlBlob.type).toBe("text/html;charset=utf-8");

    fireEvent.click(screen.getByRole("button", { name: /打印 \/ 另存为 PDF/ }));
    await waitFor(() => expect(printHtmlDocument).toHaveBeenCalledTimes(1));
    expect(printHtmlDocument.mock.calls[0]?.[0]).toContain("<!DOCTYPE html>");
  });

  it("传入 auth 与 sessionId 时支持生成公开只读链接、复制与撤销管理", async () => {
    renderShareCard.mockResolvedValue({ blob: new Blob(["png"]), layout: {} });
    const fakeAuth = { snapshot: () => ({ token: "t", epoch: 1 }) } as never;
    const shareItem = {
      id: "share-uuid-1",
      sessionId: "sess-1",
      title: "客户名单",
      expiresAt: "2027-01-10T00:00:00Z",
      createdAt: "2026-12-11T00:00:00Z",
      expired: false,
    };
    listSessionSharesMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([shareItem]);
    createSessionShareMock.mockResolvedValue({
      ...shareItem,
      token: "tok-plain-1234567890",
      url: "/share/tok-plain-1234567890",
    });
    revokeSessionShareMock.mockResolvedValue({
      ok: true,
      id: "share-uuid-1",
      revokedAt: "2026-12-11T01:00:00Z",
    });

    open({ auth: fakeAuth, sessionId: "sess-1" });
    expect(await screen.findByTestId("share-link-panel")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("share-link-create-btn"));
    await waitFor(() => expect(createSessionShareMock).toHaveBeenCalledTimes(1));

    const urlInput = (await screen.findByLabelText("公开分享链接")) as HTMLInputElement;
    expect(urlInput.value).toContain("/share/tok-plain-1234567890");

    fireEvent.click(screen.getByTestId("share-link-copy-btn"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(urlInput.value));

    const revokeBtn = await screen.findByTestId("share-link-revoke-share-uuid-1");
    fireEvent.click(revokeBtn);
    await waitFor(() =>
      expect(revokeSessionShareMock).toHaveBeenCalledWith(fakeAuth, "sess-1", "share-uuid-1"),
    );
  });

  it("切换分享范围会清除旧公开链接，且导出 HTML 与打印仅包含当前选中范围", async () => {
    renderShareCard.mockResolvedValue({ blob: new Blob(["png"]), layout: {} });
    const fakeAuth = { snapshot: () => ({ token: "t", epoch: 1 }) } as never;
    const multiTurn = [
      msg({ id: "u1", role: "user", text: "第一轮敏感提问" }),
      msg({ id: "a1", role: "assistant", text: "第一轮敏感回答", _clientMessageId: "u1" }),
      msg({ id: "u2", role: "user", text: "最新一轮公开提问" }),
      msg({ id: "a2", role: "assistant", text: "最新一轮公开回答", _clientMessageId: "u2" }),
    ];
    listSessionSharesMock.mockResolvedValue([]);
    createSessionShareMock.mockResolvedValue({
      id: "share-all-1",
      sessionId: "sess-multi",
      title: "客户名单",
      expiresAt: "2027-01-10T00:00:00Z",
      createdAt: "2026-12-11T00:00:00Z",
      expired: false,
      token: "tok-all-1234567890",
      url: "/share/tok-all-1234567890",
    });

    open({ messages: multiTurn, auth: fakeAuth, sessionId: "sess-multi" });
    await screen.findByRole("img", { name: "分享长图预览" });

    // 先切到全部并生成公开链接
    fireEvent.click(screen.getByRole("radio", { name: "全部" }));
    fireEvent.click(screen.getByTestId("share-link-create-btn"));
    expect(await screen.findByTestId("share-link-created")).toBeInTheDocument();

    // 再缩小范围回「最近一轮」：旧全量链接预览与复制按钮应立刻清除
    fireEvent.click(screen.getByRole("radio", { name: "最近一轮" }));
    await waitFor(() => expect(screen.queryByTestId("share-link-created")).toBeNull());

    // 导出 HTML 与打印 PDF 均只包含当前选中的「最近一轮」，不泄露第一轮敏感内容
    fireEvent.click(screen.getByRole("button", { name: /导出 HTML/ }));
    await waitFor(() => expect(saveBlob).toHaveBeenCalledTimes(1));
    const [htmlBlob] = saveBlob.mock.calls[0] as [Blob, string];
    const htmlText = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(htmlBlob);
    });
    expect(htmlText).toContain("最新一轮公开提问");
    expect(htmlText).toContain("最新一轮公开回答");
    expect(htmlText).not.toContain("第一轮敏感提问");
    expect(htmlText).not.toContain("第一轮敏感回答");

    fireEvent.click(screen.getByRole("button", { name: /打印 \/ 另存为 PDF/ }));
    await waitFor(() => expect(printHtmlDocument).toHaveBeenCalledTimes(1));
    const printedHtml = printHtmlDocument.mock.calls[0]?.[0] ?? "";
    expect(printedHtml).toContain("最新一轮公开回答");
    expect(printedHtml).not.toContain("第一轮敏感回答");
  });
});

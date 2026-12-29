import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { chatAppsApi, type ChatDelivery } from "../../lib/api/chatApps";
import { createMemoryAuthSession } from "../../lib/authSession";
import { ApiError } from "../../lib/api/http";
import * as office from "../../lib/api/wave4Api";
import type { AuthSession } from "../../lib/types";
import ChatDeliveryDialog from "./ChatDeliveryDialog";
import { MediaSignProvider } from "./media";

const id = "a".repeat(32);
const data: ChatDelivery = {
  files: [
    { path: "/home/agent/.openclaude/generated/12.pdf", filename: "演示报告.pdf" },
    { path: "/home/agent/.openclaude/uploads/x.png", filename: "插图.png" },
  ],
  expiresInMs: 300_000,
};
const sign = vi.fn(async (paths: string[]) =>
  Object.fromEntries(paths.map((p, i) => [p, "/api/media-signed/test-" + i])),
);
function openDialog(getEpoch = () => 1) {
  const auth = { snapshot: () => ({ epoch: getEpoch() }) } as AuthSession;
  window.history.replaceState({ ok: true }, "", "/s/abc?foo=1&delivery=" + id + "#part");
  return render(
    <MediaSignProvider authKey="123" sign={sign}>
      <ChatDeliveryDialog auth={auth} id={id} />
    </MediaSignProvider>,
  );
}

afterEach(() => {
  cleanup();
  window.history.replaceState({}, "", "/");
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sign.mockClear();
});

test("显示原文件名，使用登录后批量签名的文件卡，关闭只清理本次附件定位", async () => {
  const request = vi.spyOn(chatAppsApi, "delivery").mockResolvedValue(data);
  openDialog();
  await waitFor(() => expect(screen.getAllByTestId("signed-file-workbench-preview")).toHaveLength(2));
  expect(screen.getByText("仅本人可查看。链接约 5 分钟内有效。")).toBeVisible();
  expect(screen.getByText("演示报告.pdf")).toBeVisible();
  expect(screen.getByText("插图.png")).toBeVisible();
  expect(sign).toHaveBeenCalledWith(data.files.map((file) => file.path));
  expect(request).toHaveBeenCalledWith(expect.anything(), id, expect.any(AbortSignal));
  fireEvent.click(screen.getByText("关闭"));
  expect(window.location.pathname + window.location.search + window.location.hash).toBe("/s/abc?foo=1#part");
  expect(window.history.state).toEqual({ ok: true });
  await waitFor(() => expect(request.mock.calls[0]![2].aborted).toBe(true));
});

test("过期或非本人不显示附件，也不请求文件签名", async () => {
  vi.spyOn(chatAppsApi, "delivery").mockRejectedValue(new ApiError({ status: 410, message: "gone" }));
  openDialog();
  expect(await screen.findByText(/链接已过期或当前账号无权查看/)).toBeVisible();
  expect(screen.queryByText("重试")).not.toBeInTheDocument();
  expect(sign).not.toHaveBeenCalled();
});

test("读取失败可以重试；临时定位到期后撤下文件列表", async () => {
  const request = vi.spyOn(chatAppsApi, "delivery")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ ...data, expiresInMs: 60_000 });
  openDialog();
  const retry = await screen.findByText("重试");
  vi.useFakeTimers();
  await act(async () => { fireEvent.click(retry); });
  expect(screen.getByText("演示报告.pdf")).toBeVisible();
  expect(request).toHaveBeenCalledTimes(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(60_001); });
  expect(screen.getByText(/链接已过期或当前账号无权查看/)).toBeVisible();
  expect(screen.queryByText("演示报告.pdf")).not.toBeInTheDocument();
});

test("账号变化时丢弃迟到响应，卸载时中止读取", async () => {
  let finish!: (data: ChatDelivery) => void;
  const request = vi.spyOn(chatAppsApi, "delivery").mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  let epoch = 1;
  const dialog = openDialog(() => epoch);
  epoch++;
  await act(async () => { finish(data); });
  expect(screen.queryByText("演示报告.pdf")).not.toBeInTheDocument();
  expect(sign).not.toHaveBeenCalled();
  dialog.unmount();
  expect(request.mock.calls[0]![2].aborted).toBe(true);
});

test("签名缺失时可单件重试，工作台预览不会被附件弹窗挡住", async () => {
  vi.spyOn(chatAppsApi, "delivery").mockResolvedValue(data);
  sign.mockResolvedValueOnce({ [data.files[1]!.path]: "/api/media-signed/test-1" });
  openDialog();
  fireEvent.click(await screen.findByRole("button", { name: "重新加载 演示报告.pdf" }));
  const preview = await screen.findByRole("button", { name: "在右侧工作台预览 演示报告.pdf" });
  expect(sign).toHaveBeenLastCalledWith([data.files[0]!.path]);
  fireEvent.click(preview);
  expect(window.location.search).toBe("?foo=1");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

// Keep the request open after a visible chunk. Deliberately ignore abort in
// the fake reader to verify a late read can never write to the next account.
async function streamingList() {
  const identity = createMemoryAuthSession(() => {}, "fixture");
  const lookup = vi.spyOn(chatAppsApi, "delivery").mockResolvedValue({
    ...data, sessionPath: `/s/im${"2".repeat(28)}`,
    files: [{ path: `/home/agent/.openclaude/.chat-delivery/${id}/0/A.zip`, filename: "A.zip" }, data.files[1]!],
  });
  const signals: AbortSignal[] = [];
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_: string, init: RequestInit) => {
    signals.push(init.signal!);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streams.push(controller);
        controller.enqueue(new Uint8Array(512 * 1024));
      },
    });
    return new Response(body, { headers: { "Content-Length": String(8 * 1024 * 1024) } });
  }));
  const save = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  vi.stubGlobal("URL", Object.assign(class extends URL {}, {
    createObjectURL: () => "blob:fixture",
    revokeObjectURL: () => {},
  }));
  window.history.replaceState({}, "", "/?delivery=" + id);
  const view = render(
    <MediaSignProvider authKey="123" sign={sign}>
      <ChatDeliveryDialog auth={identity} id={id} />
    </MediaSignProvider>,
  );
  fireEvent.click(await screen.findByRole("link", { name: /A\.zip/ }));
  await screen.findByText("6%");
  return { lookup, signals, streams, identity, save, view };
}

test("预览另一份文件后，下载仍在继续；可返回查看原进度并单独取消", async () => {
  const { lookup, signals } = await streamingList();
  fireEvent.click(screen.getByRole("button", { name: /预览 插图/ }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(window.location.search).toBe("");
  expect(signals[0]!.aborted).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: /返回附件清单.*1 项下载中/ }));
  expect(await screen.findByText("6%")).toBeVisible();
  expect(lookup).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "取消下载" }));
  expect(signals[0]!.aborted).toBe(true);
  expect(await screen.findByRole("link", { name: /A\.zip/ })).toBeVisible();
});

test("窄屏关闭全屏预览直接回到原下载进度，手动收起不会自动弹出", async () => {
  const { view, identity, signals, lookup } = await streamingList();
  const sheet = (visible: boolean) => view.rerender(
    <MediaSignProvider authKey="123" sign={sign}>
      <ChatDeliveryDialog auth={identity} id={id} previewSheet={visible} />
    </MediaSignProvider>,
  );
  sheet(false);
  fireEvent.click(screen.getByRole("button", { name: /预览 插图/ }));
  sheet(true);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  sheet(false);
  expect(await screen.findByText("6%")).toBeVisible();
  fireEvent.click(screen.getByText("收起，继续下载"));
  sheet(true);
  sheet(false);
  expect(await screen.findByText(/返回附件清单/)).toBeVisible();
  expect(signals[0]!.aborted).toBe(false);
  expect(lookup).toHaveBeenCalledTimes(1);
});

test("收起清单后可继续保存，下载完成仍可返回领取其他文件", async () => {
  const { signals, streams, save } = await streamingList();
  fireEvent.click(screen.getByText("收起，继续下载"));
  expect(signals[0]!.aborted).toBe(false);
  await act(async () => {
    streams[0]!.enqueue(new Uint8Array(7680 * 1024));
    streams[0]!.close();
  });
  expect(save).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText("返回附件清单"));
  expect(await screen.findByText("插图.png")).toBeVisible();
  expect(screen.getByText(/已交给浏览器/)).toBeVisible();
  expect(screen.queryByText(/已保存/)).toBeNull();
});

test("到期禁止新下载，但不打断已在下载的文件", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { signals, streams, save } = await streamingList();
  vi.advanceTimersByTime(data.expiresInMs + 1);
  fireEvent.click(screen.getByRole("link", { name: /插图/ }));
  expect(screen.queryByText("插图.png")).not.toBeInTheDocument();
  expect(signals).toHaveLength(1);
  expect(signals[0]!.aborted).toBe(false);
  expect(screen.getByText("6%")).toBeVisible();
  await act(async () => {
    streams[0]!.enqueue(new Uint8Array(7680 * 1024));
    streams[0]!.close();
  });
  expect(save).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/链接已过期或当前账号/)).toBeVisible();
});

test("刷新凭据不断流，身份切换立即停止，迟到数据不能再落盘", async () => {
  const { signals, streams, save, identity } = await streamingList();
  fireEvent.click(screen.getByText("收起，继续下载"));
  act(() => { identity.commitToken(identity.snapshot().epoch, "refresh"); });
  expect(signals[0]!.aborted).toBe(false);
  act(() => { identity.beginIdentity(); });
  expect(signals[0]!.aborted).toBe(true);
  expect(screen.queryByText(/返回附件清单/)).toBeNull();
  await act(async () => { streams[0]!.close(); });
  expect(save).not.toHaveBeenCalled();
});

test("离开工作台后所有在途任务停止", async () => {
  const { view, signals } = await streamingList();
  fireEvent.click(screen.getByRole("link", { name: /插图/ }));
  await waitFor(() => expect(signals).toHaveLength(2));
  view.unmount();
  expect(signals.map(s => s.aborted)).toEqual([true, true]);
});

test("领取清单中变化或缺失的原件不签名，其他版本化附件仍可预览", async () => {
  const path = `/home/agent/.openclaude/.chat-delivery/${id}/2/附件.txt`;
  vi.spyOn(chatAppsApi, "delivery").mockResolvedValue({
    ...data, sessionPath: "https://example.invalid/s/not-allowed",
    files: [
      { ...data.files[0]!, unavailable: "changed" },
      { ...data.files[1]!, unavailable: "missing" },
      { path, filename: "附件.txt" },
    ],
  });
  openDialog();
  expect(await screen.findByText(/原件已变化/)).toBeVisible();
  expect(screen.getByText(/原件暂时无法取回/)).toBeVisible();
  expect(await screen.findByRole("link", { name: /附件.txt/ })).toBeVisible();
  expect(sign).toHaveBeenCalledTimes(1);
  expect(sign).toHaveBeenCalledWith([path]);
  expect(screen.queryByRole("link", { name: "回原会话" })).toBeNull();
});

test("签名后发现原件被覆盖时不允许直接下载替代版", async () => {
  const request = vi.fn(async () => new Response(null, { status: 409 }));
  vi.stubGlobal("fetch", request);
  vi.spyOn(chatAppsApi, "delivery").mockResolvedValue({ ...data, sessionPath: "/s/web-assistant-primary" });
  openDialog();
  fireEvent.click(await screen.findByRole("link", { name: /演示报告/ }));
  expect(await screen.findByText(/原件已变化/)).toBeVisible();
  expect(screen.queryByText("直接下载")).toBeNull();
  expect(screen.queryByRole("link", { name: /演示报告/ })).toBeNull();
  expect(screen.getByRole("link", { name: "回原会话" })).toHaveAttribute("href", "/s/web-assistant-primary");
  expect(request).toHaveBeenCalledTimes(1);
});

test.each(["断网", "提前截断"])("收起后%s，保留失败件数、重试与过期后的恢复入口", async (mode) => {
  const { streams, save, lookup, identity } = await streamingList();
  fireEvent.click(screen.getByText("收起，继续下载"));
  await act(async () => {
    if (mode === "断网") streams[0]!.error(new Error("offline"));
    else streams[0]!.close();
  });
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /返回附件清单.*1 项失败/ }));
  expect(await screen.findByText("下载失败")).toBeVisible();
  expect(screen.getByRole("button", { name: "重试" })).toBeEnabled();
  expect(screen.getByRole("link", { name: "回原会话" })).toHaveAttribute("href", `/s/im${"2".repeat(28)}`);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.advanceTimersByTime(data.expiresInMs + 1);
  fireEvent.click(screen.getByRole("link", { name: /插图/ }));
  expect(screen.queryByText("插图.png")).toBeNull();
  expect(screen.getByText("A.zip")).toBeVisible();
  expect(screen.getByText(/下载失败，请重新领取/)).toBeVisible();
  expect(screen.queryByText("直接下载")).toBeNull();
  expect(lookup).toHaveBeenCalledTimes(1);
  act(() => { identity.beginIdentity(); });
  expect(screen.queryByText("A.zip")).toBeNull();
});

test("链接到期后已收起下载才失败，也不会丢失浮条和文件名", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { streams, save } = await streamingList();
  vi.advanceTimersByTime(data.expiresInMs + 1);
  fireEvent.click(screen.getByRole("link", { name: /插图/ }));
  fireEvent.click(screen.getByText("收起，继续下载"));
  await act(async () => { streams[0]!.error(new Error("offline")); });
  fireEvent.click(screen.getByRole("button", { name: /返回附件清单.*1 项失败.*链接已过期/ }));
  expect(screen.getByText("A.zip")).toBeVisible();
  expect(screen.getByText(/下载失败，请重新领取/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  expect(save).not.toHaveBeenCalled();
});

test("带版本的文本预览仅使用签名下载，不按工作台文件名或助手接口读取", async () => {
  const filename = "示例.txt";
  const path = `/home/agent/.openclaude/.chat-delivery/${id}/0/${filename}`;
  const request = vi.fn(async (_url: string) => new Response("这是领取的原件", { headers: { "Content-Type": "text/plain" } }));
  vi.stubGlobal("fetch", request);
  const lookup = vi.spyOn(chatAppsApi, "delivery").mockResolvedValue({ ...data, files: [{ path, filename }] });
  openDialog();
  fireEvent.click(await screen.findByRole("button", { name: /预览原件 示例.txt/ }));
  expect(await screen.findByText(/这是领取的原件/, {}, { timeout: 10000 })).toBeVisible();
  expect(request.mock.calls.map(([url]) => url)).toEqual(["/api/media-signed/test-0"]);
  expect(screen.queryByText(/\.chat-delivery/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "返回附件清单" }));
  expect(await screen.findByRole("link", { name: /示例.txt/ })).toBeVisible();
  expect(lookup).toHaveBeenCalledTimes(1);
});

test("Office 预览透传版本化路径，已变化时不尝试读取同名替代品", async () => {
  const filename = "计划.docx";
  const path = `/home/agent/.openclaude/.chat-delivery/${id}/0/${filename}`;
  const lookup = vi.spyOn(office, "fetchOfficePreview")
    .mockRejectedValue(new ApiError({ status: 409, message: "changed" }));
  vi.spyOn(chatAppsApi, "delivery").mockResolvedValue({ ...data, files: [{ path, filename }] });
  openDialog();
  fireEvent.click(await screen.findByRole("button", { name: /预览原件 计划.docx/ }));
  expect(await screen.findByText(/原件已变化，请回原会话/)).toBeVisible();
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(lookup).toHaveBeenCalledWith(expect.anything(), path, expect.anything());
  expect(screen.queryByText(/\.chat-delivery/)).toBeNull();
});

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { chatAppsApi, type ChatDelivery } from "../../lib/api/chatApps";
import { ApiError } from "../../lib/api/http";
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
  vi.restoreAllMocks();
  sign.mockClear();
});

test("显示原文件名，使用登录后批量签名的文件卡，关闭只清理本次附件定位", async () => {
  const request = vi.spyOn(chatAppsApi, "delivery").mockResolvedValue(data);
  openDialog();
  await waitFor(() => expect(screen.getAllByTestId("signed-file-workbench-preview")).toHaveLength(2));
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

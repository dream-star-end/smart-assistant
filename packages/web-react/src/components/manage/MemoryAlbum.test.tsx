import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, ApiError } from "../../lib/api";
import { type AlbumItem, memoryAlbum } from "../../lib/api/memoryAlbum";
import { createMemoryAuthSession } from "../../lib/authSession";
import { ToastProvider, TooltipProvider } from "../ui";
import MemoryAlbum from "./MemoryAlbum";
import { MemoryWorkspaceView } from "./MemoryWorkspaceView";

const auth = createMemoryAuthSession(() => {}, "tok");
const current: AlbumItem = {
  id: "a".repeat(64), revision: "b".repeat(64), group: "A",
  title: "设计稿", version: "当前版本", task: "优化记忆入口", kind: "image",
  preference: "沿用配色", project: "个人助手", createdAt: 1780000000000, preview: true,
};
const past = { ...current, id: "c".repeat(64), createdAt: 1770000000000, version: "旧版", title: "草图" };
const report: AlbumItem = {
  id: "d".repeat(64), revision: "e".repeat(64), title: "实验结果",
  createdAt: 1770900000000, kind: "document", preview: false,
};
const items = [current, report, past];
const thumbnail = "data:image/webp;base64,dGVzdA==";

function show(workspace = false) {
  return render(<TooltipProvider><ToastProvider>
    {workspace ? <MemoryWorkspaceView auth={auth} embedded /> : <MemoryAlbum auth={auth} />}
  </ToastProvider></TooltipProvider>);
}

beforeEach(() => {
  vi.spyOn(memoryAlbum, "list").mockResolvedValue(items);
  vi.spyOn(memoryAlbum, "previews").mockResolvedValue({ [current.id]: thumbnail });
  vi.spyOn(memoryAlbum, "change").mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("only the supported entry fetches media after the user opens the album", async () => {
  const index = { kind: "index" as const, text: "", mediaSupported: true, files: [] };
  vi.spyOn(api, "getMemoryIndex").mockResolvedValue(index);
  show(true);
  const button = await screen.findByRole("tab", { name: "记忆相册" });
  expect(memoryAlbum.list).not.toHaveBeenCalled();
  expect(memoryAlbum.previews).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(await screen.findByText("设计稿")).toBeVisible();
  // 标题随列表渲染，缩略图由下一次 effect 请求；等当前素材的图片实际回填。
  const card = screen.getByRole("button", { name: /设计稿/ });
  expect(await within(card).findByRole("presentation")).toHaveAttribute("src", thumbnail);
  expect(memoryAlbum.previews).toHaveBeenCalledWith(auth, [current.id, past.id].join(","), expect.any(AbortSignal));
  fireEvent.click(screen.getByLabelText("返回我的记忆"));
  expect(screen.queryByText("设计稿")).not.toBeInTheDocument();
});

test("searches task names, filters by format and links versions only inside the same group", async () => {
  show();
  await screen.findByText("设计稿");
  fireEvent.click(screen.getByRole("button", { name: "文档" }));
  expect(screen.queryByText("设计稿")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "全部" }));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "优化记忆" } });
  expect(screen.queryByText("实验结果")).not.toBeInTheDocument();
  fireEvent.click(screen.getByText("设计稿"));
  const versions = within(await screen.findByLabelText("版本变化"));
  expect(versions.queryByText("实验结果")).not.toBeInTheDocument();
  fireEvent.click(versions.getByText("旧版"));
  const details = within(await screen.findByRole("dialog", { name: "素材详情" }));
  expect(details.getByRole("heading", { name: "草图" })).toBeVisible();
  fireEvent.change(details.getByLabelText("使用说明"), { target: { value: "  仅参考排版  " } });
  fireEvent.click(details.getByText("保存说明"));
  await waitFor(() => expect(memoryAlbum.change).toHaveBeenCalledWith(auth, past, "仅参考排版"));
  await waitFor(() => expect(memoryAlbum.list).toHaveBeenCalledTimes(2));
});

test("asks once before forgetting and removes only the selected source", async () => {
  show();
  fireEvent.click(await screen.findByText("设计稿"));
  fireEvent.click(await screen.findByText("忘记这份素材"));
  expect(memoryAlbum.change).not.toHaveBeenCalled();
  vi.mocked(memoryAlbum.list).mockResolvedValueOnce([report, past]);
  fireEvent.click(await screen.findByRole("button", { name: "确认忘记" }));
  await waitFor(() => expect(memoryAlbum.change).toHaveBeenCalledWith(auth, current, null));
  await waitFor(() => expect(screen.queryByText("设计稿")).not.toBeInTheDocument());
  expect(await screen.findByText("草图")).toBeVisible();
});

test("conflict leaves draft visible, blocks resubmission and does not echo raw errors", async () => {
  vi.mocked(memoryAlbum.change).mockRejectedValue(new ApiError({ status: 409, message: "/secret" }));
  show();
  fireEvent.click(await screen.findByText("设计稿"));
  fireEvent.change(await screen.findByLabelText("使用说明"), { target: { value: "草稿" } });
  fireEvent.click(screen.getByText("保存说明"));
  expect(await screen.findByText(/这条记忆已变化/)).toBeVisible();
  expect(screen.getByLabelText("使用说明")).toHaveValue("草稿");
  expect(screen.queryByText("保存说明")).toBeNull();
  expect(screen.queryByText(/secret/)).toBeNull();
});

test("pagination only fetches matching images; aborted preview response cannot repopulate a later page", async () => {
  const list = Array.from({ length: 13 }, (_, i) => ({ ...current, id: String(i).padStart(64, "0"), title: `图片${i}` }));
  vi.mocked(memoryAlbum.list).mockResolvedValue(list);
  vi.mocked(memoryAlbum.previews).mockImplementationOnce(() => new Promise(() => {}));
  const view = show();
  await screen.findByText("图片0");
  await waitFor(() => expect(memoryAlbum.previews).toHaveBeenCalledTimes(1));
  const [, request, first] = vi.mocked(memoryAlbum.previews).mock.calls[0]!;
  expect(request.split(",")).toHaveLength(12);
  fireEvent.click(screen.getByLabelText("记忆相册·下一页"));
  expect(first.aborted).toBe(true);
  expect(screen.queryByText("图片0")).toBeNull();
  expect(await screen.findByText("图片12")).toBeVisible();
  await waitFor(() => expect(memoryAlbum.previews).toHaveBeenCalledTimes(2));
  view.unmount();
  expect(vi.mocked(memoryAlbum.previews).mock.calls[1]![2].aborted).toBe(true);
});

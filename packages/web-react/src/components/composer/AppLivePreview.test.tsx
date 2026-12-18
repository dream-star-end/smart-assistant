import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { AppLivePreview } from "./AppLivePreview";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function capture(surface = "window") {
  const track = Object.assign(new EventTarget(), {
    stop: vi.fn(), readyState: "live", getSettings: () => ({ displaySurface: surface }),
  });
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  const getDisplayMedia = vi.fn(async () => stream);
  vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia } });
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  return { track, stream, getDisplayMedia, play };
}

test("不自动请求共享；只接收无声单窗口，浏览器停止共享会释放视频", async () => {
  const { track, stream, getDisplayMedia } = capture();
  render(<AppLivePreview />);
  expect(getDisplayMedia).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("选择镜像窗口"));
  await screen.findByText("窗口实时预览 · 无声");
  expect(getDisplayMedia).toHaveBeenCalledWith(expect.objectContaining({ audio: false }));
  const video = screen.getByLabelText("镜像窗口") as HTMLVideoElement;
  expect(video.srcObject).toBe(stream);
  act(() => { track.dispatchEvent(new Event("ended")); });
  expect(track.stop).toHaveBeenCalledOnce();
  expect(video.srcObject).toBeNull();
  expect(screen.queryByText("停止预览")).not.toBeInTheDocument();
});

test.each(["monitor", "browser", "unknown"])("拒绝 %s 来源，不把画面交给播放器", async (source) => {
  const { track, play } = capture(source);
  render(<AppLivePreview />);
  fireEvent.click(screen.getByText("选择镜像窗口"));
  await screen.findByText(/只能预览单个窗口/);
  expect(track.stop).toHaveBeenCalledOnce();
  expect(play).not.toHaveBeenCalled();
});

test("卸载后才获授权的来源也必须立即断开", async () => {
  const { track, play } = capture();
  const view = render(<AppLivePreview />);
  fireEvent.click(screen.getByText("选择镜像窗口"));
  view.unmount();
  await Promise.resolve();
  expect(track.stop).toHaveBeenCalledOnce();
  expect(play).not.toHaveBeenCalled();
});

function frames() {
  vi.useFakeTimers();
  let next = 0;
  const create = vi.fn(() => "blob:frame-" + ++next);
  const revoke = vi.fn();
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = create;
    static revokeObjectURL = revoke;
  });
  const header = new Uint8Array(33);
  header.set([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,1,0,0,0,2,0]);
  const file = { name: "latest.png", size: 123, lastModified: Date.now(), arrayBuffer: async () => header.buffer };
  const getFileHandle = vi.fn(async () => ({ getFile: async () => file }));
  const picker = vi.fn(async () => ({ getFileHandle }));
  vi.stubGlobal("showDirectoryPicker", picker);
  render(<AppLivePreview />);
  fireEvent.click(screen.getByText("选择采集目录"));
  return { create, revoke, picker, getFileHandle, file };
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

test("只读最新帧，文件替换后换图并释放旧帧，过期不再显示", async () => {
  const { file, revoke, picker, getFileHandle } = frames();
  await advance(0);
  expect(picker).toHaveBeenCalledWith({ mode: "read" });
  expect(screen.getByRole("img")).toHaveAttribute("src", "blob:frame-1");
  file.lastModified += 500;
  await advance(500);
  expect(getFileHandle.mock.calls).toEqual([["latest.png"], ["latest.png"]]);
  expect(revoke).toHaveBeenCalledWith("blob:frame-1");
  expect(screen.getByRole("img")).toHaveAttribute("src", "blob:frame-2");
  await advance(6000);
  expect(screen.queryByRole("img")).not.toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent("画面已过期");
  expect(revoke).toHaveBeenCalledWith("blob:frame-2");
});

test("超限文件不能进入图片解码流程", async () => {
  const { file, create } = frames();
  file.size = 16 * 1024 ** 2 + 1;
  await advance(0);
  expect(create).not.toHaveBeenCalled();
  expect(screen.getByRole("status")).toHaveTextContent("不超过 16 MB");
});

test("停止时不保留画面，也不再读取本机目录", async () => {
  const { revoke, getFileHandle } = frames();
  await advance(0);
  fireEvent.click(screen.getByText("停止预览"));
  await advance(2000);
  expect(getFileHandle).toHaveBeenCalledOnce();
  expect(screen.queryByRole("img")).not.toBeInTheDocument();
  expect(revoke).toHaveBeenCalledOnce();
});

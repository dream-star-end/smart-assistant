import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchSignedCappedMock = vi.fn();
const startDownloadMock = vi.fn();

vi.mock("../../lib/chat/outputPreview", async (orig) => {
  const actual = await orig<typeof import("../../lib/chat/outputPreview")>();
  return {
    ...actual,
    fetchSignedCapped: (...args: unknown[]) => fetchSignedCappedMock(...args),
  };
});

const stableGet = async () => "/api/media-signed?p=big.log";
const stableCancel = vi.fn();
const stableDirect = vi.fn();

vi.mock("../../hooks/assets/media", () => ({
  useFreshSignedUrl: () => ({ get: stableGet }),
  useSignedDownload: () => ({
    state: { phase: "idle" },
    start: startDownloadMock,
    cancel: stableCancel,
    direct: stableDirect,
  }),
  SignedAudio: () => null,
  SignedImg: () => null,
  SignedVideo: () => null,
}));

import { TEXT_PREVIEW_CHUNK_BYTES, TEXT_PREVIEW_CLIENT_MAX_BYTES } from "../../lib/chat/outputPreview";
import { FilePreview } from "./OutputPreview";

const enc = (s: string) => new TextEncoder().encode(s);

afterEach(() => {
  cleanup();
});

beforeEach(() => {
  fetchSignedCappedMock.mockReset();
  startDownloadMock.mockReset();
});

describe("FilePreview >1MB chunked text preview", () => {
  it("falls back to 200 KB chunked preview on too-large, loads next chunk at UTF-8 boundary, and triggers full download", async () => {
    // 构造一个尾部被切开的 UTF-8 中文字符（"中" = E4 B8 AD，首片只包含 E4 B8）
    const headBytes = new Uint8Array([...enc("第一片内容-"), 0xe4, 0xb8]);
    const tailBytes = new Uint8Array([0xe4, 0xb8, 0xad, ...enc("-第二片内容")]);
    const totalBytes = 3 * 1024 * 1024;

    fetchSignedCappedMock
      // 初次全量拉取返回 too-large
      .mockResolvedValueOnce({ kind: "too-large", total: totalBytes })
      // 自动拉取第一片（200 KB）
      .mockResolvedValueOnce({
        kind: "ok",
        bytes: headBytes,
        type: "text/plain",
        truncated: true,
        totalBytes,
        hasMore: true,
      })
      // 点击加载下一片
      .mockResolvedValueOnce({
        kind: "ok",
        bytes: tailBytes,
        type: "text/plain",
        truncated: false,
        totalBytes: headBytes.byteLength - 2 + tailBytes.byteLength,
        hasMore: false,
      });

    const onStatusChange = vi.fn();
    render(
      <FilePreview
        path="/workspace/big.log"
        name="big.log"
        kind="text"
        replayed={null}
        view="preview"
        onStatusChange={onStatusChange}
      />,
    );

    expect(await screen.findByTestId("output-preview-chunked")).toBeInTheDocument();
    expect(screen.getByTestId("output-preview-chunk-top")).toHaveTextContent("当前仅显示前");
    expect(screen.getByTestId("output-preview-chunk-top")).toHaveTextContent("共 3.0 MB");
    expect(screen.getByText("第一片内容-")).toBeInTheDocument();
    expect(onStatusChange).toHaveBeenLastCalledWith("ready");

    // 确认首片请求带 truncate: true, offset: 0, cap = 200 KB
    expect(fetchSignedCappedMock.mock.calls[1]?.[1]).toBe(TEXT_PREVIEW_CHUNK_BYTES);
    expect(fetchSignedCappedMock.mock.calls[1]?.[2]).toMatchObject({ truncate: true, offset: 0 });

    // 点击「继续加载下一片（+200 KB）」
    fireEvent.click(screen.getByTestId("output-preview-load-more-top"));

    await waitFor(() => {
      expect(screen.getByText("第一片内容-中-第二片内容")).toBeInTheDocument();
    });
    // 下一片 offset 应精确减去尾部未闭合的 2 字节，确保 "中" 完整解码
    expect(fetchSignedCappedMock.mock.calls[2]?.[2]).toMatchObject({
      truncate: true,
      offset: headBytes.byteLength - 2,
    });

    // 点击「下载完整文件」
    fireEvent.click(screen.getByTestId("output-preview-download-top"));
    expect(startDownloadMock).toHaveBeenCalledTimes(1);
  });

  it("stops loading more once the 2 MB client cap is reached", async () => {
    const bigChunk = new Uint8Array(TEXT_PREVIEW_CLIENT_MAX_BYTES).fill(0x61); // 'a' * 2MB
    fetchSignedCappedMock
      .mockResolvedValueOnce({ kind: "too-large", total: 10 * 1024 * 1024 })
      .mockResolvedValueOnce({
        kind: "ok",
        bytes: bigChunk,
        type: "text/plain",
        truncated: true,
        totalBytes: 10 * 1024 * 1024,
        hasMore: true,
      });

    render(
      <FilePreview
        path="/workspace/huge.log"
        name="huge.log"
        kind="text"
        replayed={null}
        view="preview"
      />,
    );

    expect(await screen.findByTestId("output-preview-chunked")).toBeInTheDocument();
    expect(screen.getByTestId("output-preview-chunk-top")).toHaveTextContent("已达在线预览上限 2 MB");
    expect(screen.queryByTestId("output-preview-load-more-top")).toBeNull();
  });
});

it("HTML 产出复用暗色主题和生成文件桥，不授予同源或顶层导航权限", async () => {
  document.documentElement.classList.add("dark");
  try {
    render(<FilePreview path="/workspace/a.html" name="a.html" kind="html" view="preview"
      replayed={'<img data-oc-src="/home/agent/.openclaude/generated/a.png">'} />);
    const frame = await screen.findByTestId("output-preview-frame");
    expect(frame).toHaveAttribute("sandbox", "allow-scripts allow-downloads");
    expect(frame.getAttribute("srcdoc")).toContain("window.ocFile");
    expect(frame.getAttribute("srcdoc")).toContain('setAttribute("data-theme","dark")');
  } finally {
    document.documentElement.classList.remove("dark");
  }
});

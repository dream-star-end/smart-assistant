import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { SiteItem, SiteRuntimeLogEntry } from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import { SiteLogsTab } from "./SiteLogsTab";

const AUTH: AuthSession = {
  snapshot: () => ({
    token: "tok-w3-logs",
    epoch: 1,
    user: {
      id: "1",
      email: "owner@example.com",
      emailVerified: true,
      role: "user",
      displayName: "Owner",
      avatarUrl: null,
      credits: "500",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  }),
  getAccessGeneration: () => 1,
  subscribeAccessGeneration: () => () => {},
  beginIdentity: () => 1,
  commitToken: () => true,
  expire: () => true,
};

const SERVER_SITE: SiteItem = {
  id: "site-w3-logs",
  slug: "api-monitor",
  url: "https://api-monitor.congjianai.com",
  accessRole: "owner",
  ownerEmail: "owner@example.com",
  ownerDisplayName: "Owner",
  collaboratorCount: 0,
  customDomain: null,
  customDomainStatus: "none",
  customDomainTxtName: null,
  customDomainTxtValue: null,
  originSessionId: "agent:main:webchat:dm:sess-1",
  hasServerApi: true,
  sourceDir: "/workspace/projects/api-monitor",
  title: "接口监控站",
  visibility: "public",
  spaMode: true,
  allowIndexing: true,
  fileCount: 6,
  sizeBytes: 16384,
  contentSha256: "b".repeat(64),
  edgeRevision: 4,
  thumbnailUpdatedAt: null,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  lastPublishedAt: "2026-12-01T00:00:00.000Z",
};

const LOG_ENTRIES: SiteRuntimeLogEntry[] = [
  {
    id: "log-1",
    ts: "2026-12-06T04:10:05.000Z",
    stream: "http",
    level: "error",
    method: "POST",
    path: "/api/orders",
    status: 500,
    durationMs: 42,
    message: "SQLITE_BUSY: database is locked",
  },
  {
    id: "log-2",
    ts: "2026-12-06T04:11:00.000Z",
    stream: "http",
    level: "info",
    method: "GET",
    path: "/api/health",
    status: 200,
    durationMs: 5,
    message: "ok",
  },
];

function okJson(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe("SiteLogsTab P2-4 (copy, export, auto-polling)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("single-row copy copies structured text with 已复制 feedback and supports clipboard fallback", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    fetchMock.mockResolvedValue(okJson({ logs: LOG_ENTRIES }));

    render(<SiteLogsTab auth={AUTH} slug={SERVER_SITE.slug} site={SERVER_SITE} />);
    expect(await screen.findByText("SQLITE_BUSY: database is locked")).toBeInTheDocument();

    const copyButtons = screen.getAllByRole("button", { name: "复制该条日志" });
    expect(copyButtons).toHaveLength(2);

    fireEvent.click(copyButtons[0]!);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    const copiedText = writeText.mock.calls[0]?.[0] as string;
    expect(copiedText).toContain("ERROR");
    expect(copiedText).toContain("POST");
    expect(copiedText).toContain("/api/orders");
    expect(copiedText).toContain("HTTP 500");
    expect(copiedText).toContain("42ms");
    expect(copiedText).toContain("SQLITE_BUSY: database is locked");
    expect(await screen.findByRole("button", { name: "已复制日志" })).toBeInTheDocument();

    // Fallback when navigator.clipboard is unavailable
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });
    const execCommandMock = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", {
      value: execCommandMock,
      configurable: true,
    });

    const secondCopyBtn = screen.getAllByRole("button", { name: "复制该条日志" })[0]!;
    fireEvent.click(secondCopyBtn);
    await waitFor(() => {
      expect(execCommandMock).toHaveBeenCalledWith("copy");
    });
  });

  test("export logs button downloads filtered .log Blob with slug and timestamp and disables when empty", async () => {
    const createObjectUrlSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation(() => "blob:logs-export");
    const revokeObjectUrlSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);

    const createdAnchors: HTMLAnchorElement[] = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tagName: string) => {
      const el = origCreateElement(tagName);
      if (tagName.toLowerCase() === "a") {
        createdAnchors.push(el as HTMLAnchorElement);
      }
      return el;
    });

    fetchMock.mockResolvedValue(okJson({ logs: LOG_ENTRIES }));

    render(<SiteLogsTab auth={AUTH} slug={SERVER_SITE.slug} site={SERVER_SITE} />);
    expect(await screen.findByText("SQLITE_BUSY: database is locked")).toBeInTheDocument();

    const exportBtn = screen.getByRole("button", { name: "导出日志" });
    expect(exportBtn).not.toBeDisabled();

    // Filter down to 1 log entry before exporting
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索运行日志" }), {
      target: { value: "SQLITE_BUSY" },
    });

    fireEvent.click(exportBtn);

    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
    const exportedBlob = createObjectUrlSpy.mock.calls[0]?.[0] as Blob;
    expect(exportedBlob).toBeInstanceOf(Blob);
    const blobText = await exportedBlob.text();
    expect(blobText).toContain("SQLITE_BUSY: database is locked");
    expect(blobText).not.toContain("/api/health");

    expect(createdAnchors[0]?.download).toMatch(/^api-monitor-logs-\d{8}-\d{6}\.log$/);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrlSpy).not.toHaveBeenCalled();

    // When filtered list is empty, export button is disabled
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索运行日志" }), {
      target: { value: "non-existent-keyword" },
    });
    expect(exportBtn).toBeDisabled();
  });

  test("slow foreground and background log loads finish across ticks; user filtering wins", async () => {
    vi.useFakeTimers();
    const pending: Array<(response: ReturnType<typeof okJson>) => void> = [];
    fetchMock.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
    const finish = async (n: number, message: string) => {
      await act(async () => pending[n]!(okJson({ logs: [{ ...LOG_ENTRIES[0], message }] })));
    };
    render(<SiteLogsTab auth={AUTH} slug={SERVER_SITE.slug} site={SERVER_SITE} />);
    fireEvent.click(screen.getByRole("switch", { name: "自动刷新日志" }));
    const tick = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await tick(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await finish(0, "首屏慢结果");
    expect(screen.getByText("首屏慢结果")).toBeVisible();
    expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled();
    await tick(15_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await finish(1, "后台慢结果");
    expect(screen.getByText("后台慢结果")).toBeVisible();
    await tick(5_000);
    fireEvent.click(screen.getByRole("radio", { name: "仅看错误" }));
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await finish(2, "旧筛选结果");
    await tick(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(screen.queryByText("旧筛选结果")).toBeNull();
    await finish(3, "错误筛选结果");
    expect(screen.getByText("错误筛选结果")).toBeVisible();
    expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled();

    await tick(35_000);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    await finish(4, "恢复期间迟到的有效结果");
    expect(screen.getByText("恢复期间迟到的有效结果")).toBeVisible();
    await finish(5, "恢复后的新结果");
    await tick(35_000);
    await finish(7, "先返回的新结果");
    await finish(6, "迟到的过期结果");
    expect(screen.getByText("先返回的新结果")).toBeVisible();
    expect(screen.queryByText("迟到的过期结果")).toBeNull();
  });

  test("auto-refresh toggle defaults off, polls every 5s when visible, skips when document.hidden, and clears interval on off/unmount", async () => {
    vi.useFakeTimers();
    const clearIntervalSpy = vi.spyOn(window, "clearInterval");

    let logCalls = 0;
    fetchMock.mockImplementation(async () => {
      logCalls += 1;
      return okJson({ logs: LOG_ENTRIES });
    });

    const { unmount } = render(
      <SiteLogsTab auth={AUTH} slug={SERVER_SITE.slug} site={SERVER_SITE} />,
    );

    // Flush initial load promise
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(logCalls).toBe(1);

    const switchBtn = screen.getByRole("switch", { name: "自动刷新日志" });
    expect(switchBtn).toHaveAttribute("aria-checked", "false");
    expect(switchBtn).toHaveTextContent("自动刷新");

    // Advance 10s while off -> no extra polls
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(logCalls).toBe(1);

    // Enable auto-refresh
    fireEvent.click(switchBtn);
    expect(switchBtn).toHaveAttribute("aria-checked", "true");
    expect(switchBtn).toHaveTextContent("自动刷新中");

    // Advance 5s -> silent poll fires
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(logCalls).toBe(2);

    // Simulate hidden tab -> skip poll
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
    });
    expect(logCalls).toBe(2);

    // Restore visible -> poll resumes
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(logCalls).toBe(3);

    // Toggle off -> clearInterval called and no more polls
    fireEvent.click(switchBtn);
    expect(switchBtn).toHaveAttribute("aria-checked", "false");
    expect(clearIntervalSpy).toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(logCalls).toBe(3);

    // Re-enable and unmount -> clearInterval called on unmount
    const prevClearCalls = clearIntervalSpy.mock.calls.length;
    fireEvent.click(switchBtn);
    unmount();
    expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(prevClearCalls);
  });
});

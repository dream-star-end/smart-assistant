import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../../lib/api";
import type { AuthSession, ProjectAsset } from "../../lib/types";
import { MediaSignProvider } from "../chat/media";
import { ToastProvider } from "../ui";
import * as libraryUtils from "./libraryUtils";
import {
  buildQuotePrompt,
  classifyAssetCategory,
  groupAssetsByDate,
  LibraryWorkspaceView,
} from "./LibraryWorkspaceView";

const AUTH: AuthSession = {
  snapshot: () => ({
    token: "tok-library-test",
    epoch: 1,
  }),
  getAccessGeneration: () => 1,
  subscribeAccessGeneration: () => () => {},
  beginIdentity: () => 1,
  commitToken: () => true,
  expire: () => true,
};

// Reproduce the runner's local 00:09 boundary: ten minutes ago was yesterday.
const NOW = new Date(2026, 11, 15, 0, 9, 20).getTime();
const TODAY = new Date(2026, 11, 15, 0, 0).getTime();
const YESTERDAY = NOW - 10 * 60_000;
const ONE_DAY = 86_400_000;

const SAMPLE_ASSETS: ProjectAsset[] = [
  {
    id: "asset-pdf",
    projectId: null,
    source: "output",
    sessionId: "sess-report",
    name: "Q4市场调研报告.pdf",
    url: "https://cdn.example.com/report.pdf",
    containerPath: "/workspace/output/Q4市场调研报告.pdf",
    mime: "application/pdf",
    sizeBytes: 245_760,
    excerpt: "2026 Q4 核心竞品与增长策略分析",
    pinned: true,
    createdAt: TODAY,
    updatedAt: TODAY,
  },
  {
    id: "asset-img",
    projectId: "proj-1",
    source: "upload",
    sessionId: null,
    name: "architecture-diagram.png",
    url: "https://cdn.example.com/arch.png",
    containerPath: "/workspace/uploads/architecture-diagram.png",
    mime: "image/png",
    sizeBytes: 120_000,
    excerpt: null,
    pinned: false,
    createdAt: YESTERDAY,
    updatedAt: YESTERDAY,
  },
  {
    id: "asset-code",
    projectId: null,
    source: "output",
    sessionId: "sess-web",
    name: "dashboard.tsx",
    url: "https://cdn.example.com/dashboard.tsx",
    containerPath: "/workspace/src/dashboard.tsx",
    mime: "application/typescript",
    sizeBytes: 8_420,
    excerpt: "React 仪表盘组件源码",
    pinned: false,
    createdAt: NOW - 4 * ONE_DAY,
    updatedAt: NOW - 4 * ONE_DAY,
  },
  {
    id: "asset-csv",
    projectId: null,
    source: "upload",
    sessionId: null,
    name: "revenue-2026.xlsx",
    url: "https://cdn.example.com/revenue.xlsx",
    containerPath: "/workspace/data/revenue-2026.xlsx",
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    sizeBytes: 42_000,
    excerpt: null,
    pinned: false,
    createdAt: NOW - 4 * ONE_DAY,
    updatedAt: NOW - 4 * ONE_DAY,
  },
  {
    id: "asset-video",
    projectId: null,
    source: "output",
    sessionId: "sess-vid",
    name: "product-demo.mp4",
    url: "https://cdn.example.com/demo.mp4",
    containerPath: "/workspace/out/product-demo.mp4",
    mime: "video/mp4",
    sizeBytes: 6_500_000,
    excerpt: null,
    pinned: false,
    createdAt: TODAY,
    updatedAt: TODAY,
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

describe("LibraryWorkspaceView helpers", () => {
  test("classifyAssetCategory classifies assets accurately by MIME and extension", () => {
    expect(classifyAssetCategory({ mime: "application/pdf", name: "a.pdf" })).toBe("document");
    expect(classifyAssetCategory({ mime: null, name: "notes.md" })).toBe("document");
    expect(classifyAssetCategory({ mime: "image/webp", name: "hero.webp" })).toBe("image");
    expect(classifyAssetCategory({ mime: null, name: "index.html" })).toBe("code");
    expect(classifyAssetCategory({ mime: "text/csv", name: "metrics.csv" })).toBe("spreadsheet");
    expect(classifyAssetCategory({ mime: "audio/mpeg", name: "podcast.mp3" })).toBe("media");
    expect(classifyAssetCategory({ mime: "application/zip", name: "bundle.zip" })).toBe("other");
  });

  test("groupAssetsByDate groups into 今天 / 昨天 / M月D日", () => {
    const fixedNow = new Date(2026, 9, 10, 14, 0, 0); // 2026-10-10
    const groups = groupAssetsByDate(
      [
        { ...SAMPLE_ASSETS[0]!, updatedAt: new Date(2026, 9, 10, 9, 30).getTime() },
        { ...SAMPLE_ASSETS[1]!, updatedAt: new Date(2026, 9, 9, 18, 15).getTime() },
        { ...SAMPLE_ASSETS[2]!, updatedAt: new Date(2026, 9, 2, 11, 0).getTime() },
      ],
      fixedNow,
    );
    expect(groups.map((g) => `${g.label} (${g.items.length})`)).toEqual([
      "今天 (1)",
      "昨天 (1)",
      "10月2日 (1)",
    ]);
  });
});

describe("LibraryWorkspaceView", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // Mock Date only; keep real timers for fetch, waitFor and UI interactions.
    vi.setSystemTime(NOW);
    window.localStorage.removeItem("oc:library:view-mode");
    let assetsState = SAMPLE_ASSETS.map((a) => ({ ...a }));
    fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.startsWith("/api/project-assets?") && method === "GET") {
        const qs = new URLSearchParams(url.split("?")[1] ?? "");
        const q = (qs.get("q") ?? "").toLowerCase();
        const source = qs.get("source");
        const projectId = qs.get("projectId");
        const matched = assetsState.filter((item) => {
          if (source && item.source !== source) return false;
          if (projectId === "none" && item.projectId !== null) return false;
          if (projectId && projectId !== "none" && item.projectId !== projectId) return false;
          if (q && !item.name.toLowerCase().includes(q)) return false;
          return true;
        });
        if (source) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        return okJson({ assets: matched });
      }
      if (url.startsWith("/api/project-assets/") && method === "PATCH") {
        const id = decodeURIComponent(url.replace("/api/project-assets/", ""));
        const patch = JSON.parse(String(init?.body ?? "{}")) as Partial<ProjectAsset>;
        assetsState = assetsState.map((item) =>
          item.id === id ? { ...item, ...patch } : item,
        );
        const updated = assetsState.find((item) => item.id === id)!;
        return okJson({ asset: updated });
      }
      if (url.startsWith("/api/project-assets/") && method === "DELETE") {
        const id = decodeURIComponent(url.replace("/api/project-assets/", ""));
        assetsState = assetsState.filter((item) => item.id !== id);
        return okJson({ ok: true }, 204);
      }
      if (url === "/api/project-assets" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          name: string;
          source: "upload" | "output";
          url?: string;
          mime?: string;
          size?: number;
        };
        const created: ProjectAsset = {
          id: `asset-new-${assetsState.length + 1}`,
          projectId: null,
          source: body.source,
          sessionId: null,
          name: body.name,
          url: body.url ?? null,
          containerPath: null,
          mime: body.mime ?? null,
          sizeBytes: body.size ?? null,
          excerpt: null,
          pinned: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        assetsState = [created, ...assetsState];
        return okJson({ asset: created }, 201);
      }
      if (url === "https://cdn.example.com/dashboard.tsx" && method === "GET") {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "text/plain" },
          text: async () => "export function Dashboard() {\n  return <main>Hello</main>;\n}\n",
        };
      }
      if (url === "https://cdn.example.com/huge.txt" && method === "GET") {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "text/plain" },
          text: async () => "A".repeat(210 * 1024),
        };
      }
      return okJson({ error: { message: "not found" } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    Object.assign(navigator, {
      clipboard: {
        writeText: vi.fn(async () => undefined),
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test("renders date-grouped list view by default, filters by category & source, and switches to grid view", async () => {
    const onOpenSession = vi.fn();
    const onStartChatWithPrompt = vi.fn();

    render(
      <ToastProvider>
        <LibraryWorkspaceView
          auth={AUTH}
          sessions={[{ id: "sess-report", title: "Q4 竞品调研任务" }]}
          onOpenSession={onOpenSession}
          onStartChatWithPrompt={onStartChatWithPrompt}
        />
      </ToastProvider>,
    );

    expect(await screen.findByText("Q4市场调研报告.pdf")).toBeInTheDocument();
    expect(screen.getByTestId("library-list-view")).toBeInTheDocument();
    expect(screen.getByText("今天")).toBeInTheDocument();
    expect(screen.getByText("昨天")).toBeInTheDocument();
    const today = within(screen.getByRole("region", { name: "今天 (2)" }));
    const yesterday = within(screen.getByRole("region", { name: "昨天 (1)" }));
    expect(today.getByText("Q4市场调研报告.pdf")).toBeInTheDocument();
    expect(yesterday.getByText("architecture-diagram.png")).toBeInTheDocument();
    expect(screen.getByTestId("library-total-badge")).toHaveTextContent("5");

    // Category filter: 图片
    const categoryTabs = screen.getByRole("tablist", { name: "文件分类筛选" });
    expect(categoryTabs).toHaveAttribute("data-tabs-variant", "underline");
    fireEvent.click(within(categoryTabs).getByRole("tab", { name: /^图片/ }));
    expect(screen.getByText("architecture-diagram.png")).toBeInTheDocument();
    expect(screen.queryByText("Q4市场调研报告.pdf")).not.toBeInTheDocument();

    // Reset category to 全部
    fireEvent.click(within(categoryTabs).getByRole("tab", { name: /^全部/ }));
    expect(screen.getByText("Q4市场调研报告.pdf")).toBeInTheDocument();

    // Source filter: 会话产出 triggers backend query with source=output
    fireEvent.click(screen.getByRole("button", { name: "会话产出" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("source=output"),
        expect.any(Object),
      );
    });
    expect(await screen.findByText("Q4市场调研报告.pdf")).toBeInTheDocument();
    expect(screen.queryByText("architecture-diagram.png")).not.toBeInTheDocument();
    expect(screen.getByTestId("library-total-badge")).toHaveTextContent("3");

    // Switch back to all sources and toggle grid view
    const sourceGroup = screen.getByRole("group", { name: "文件来源筛选" });
    fireEvent.click(sourceGroup.querySelector("button")!);
    expect(await screen.findByText("architecture-diagram.png")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "网格视图" }));
    expect(screen.getByTestId("library-grid-view")).toBeInTheDocument();
    expect(screen.getAllByTestId("library-grid-card")).toHaveLength(5);

    // Quick actions in grid view
    fireEvent.click(screen.getByRole("button", { name: "在对话中引用 Q4市场调研报告.pdf" }));
    expect(onStartChatWithPrompt).toHaveBeenCalledWith(
      expect.stringContaining("Q4市场调研报告.pdf"),
    );

    fireEvent.click(screen.getByRole("button", { name: "定位原会话 Q4市场调研报告.pdf" }));
    expect(onOpenSession).toHaveBeenCalledWith("sess-report");

    // 复制路径默认收进「更多操作」菜单（非开发者模式不突出展示）
    expect(screen.queryByRole("button", { name: "复制路径 Q4市场调研报告.pdf" })).not.toBeInTheDocument();
    const moreTrigger = screen.getByRole("button", { name: "Q4市场调研报告.pdf 更多操作" });
    fireEvent.pointerDown(moreTrigger, { button: 0, ctrlKey: false });
    fireEvent.click(moreTrigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: "复制路径" }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("/workspace/output/Q4市场调研报告.pdf");

    // Toggle pin
    fireEvent.click(screen.getByRole("button", { name: "置顶常用 architecture-diagram.png" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/project-assets/asset-img",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ pinned: true }),
        }),
      );
    });
  });

  test("renders high-taste empty state with 新建会话 CTA when no files exist", async () => {
    fetchMock.mockImplementation(async () => okJson({ assets: [] }));
    const onStartChatWithPrompt = vi.fn();

    render(
      <ToastProvider>
        <LibraryWorkspaceView auth={AUTH} onStartChatWithPrompt={onStartChatWithPrompt} />
      </ToastProvider>,
    );

    expect(await screen.findByTestId("library-empty-state")).toBeInTheDocument();
    expect(screen.getByText("资料库还是空的")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /去对话生成文档/ }));
    expect(onStartChatWithPrompt).toHaveBeenCalledTimes(1);
  });

  test("supports uploading reference files, renaming, and deleting with confirmation", async () => {
    const uploadSpy = vi.spyOn(api, "uploadFile").mockResolvedValue({
      url: "https://cdn.example.com/notes.md",
      size: 512,
      mimeType: "text/markdown",
      digest: "sha256-notes",
    });

    render(
      <ToastProvider>
        <LibraryWorkspaceView auth={AUTH} />
      </ToastProvider>,
    );

    expect(await screen.findByText("Q4市场调研报告.pdf")).toBeInTheDocument();

    // Upload a reference file
    const file = new File(["# 会议纪要"], "notes.md", { type: "text/markdown" });
    const fileInput = screen.getByTestId("library-upload-input");
    fireEvent.change(fileInput, { target: { files: [file] } });

    await waitFor(() =>
      expect(uploadSpy).toHaveBeenCalledWith(
        AUTH,
        file,
        expect.objectContaining({
          signal: expect.any(AbortSignal),
          onProgress: expect.any(Function),
        }),
      ),
    );
    expect(await screen.findByText("notes.md")).toBeInTheDocument();

    // Open preview modal -> rename -> saves via PATCH
    fireEvent.click(screen.getByRole("button", { name: "dashboard.tsx" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByTestId("asset-text-preview")).toHaveTextContent(
      "export function Dashboard()",
    );

    fireEvent.click(within(dialog).getByRole("button", { name: "重命名" }));
    const renameInput = await screen.findByDisplayValue("dashboard.tsx");
    fireEvent.change(renameInput, { target: { value: "dashboard-v2.tsx" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/project-assets/asset-code",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ name: "dashboard-v2.tsx" }),
        }),
      );
    });
    expect((await screen.findAllByText("dashboard-v2.tsx")).length).toBeGreaterThanOrEqual(2);

    // Delete via preview modal -> confirm -> DELETE and removed from list
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "删除" }));
    const confirmDialogs = await screen.findAllByRole("dialog");
    const confirmDialog = confirmDialogs[confirmDialogs.length - 1]!;
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "删除" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/project-assets/asset-code",
        expect.objectContaining({ method: "DELETE" }),
      );
    });
    await waitFor(() => {
      expect(screen.queryByText("dashboard-v2.tsx")).not.toBeInTheDocument();
    });

    uploadSpy.mockRestore();
  });

  test("renders PDF iframe preview and truncates oversized text previews at 200KB", async () => {
    const hugeTxt: ProjectAsset = {
      id: "asset-huge",
      projectId: null,
      source: "output",
      sessionId: null,
      name: "huge.txt",
      url: "https://cdn.example.com/huge.txt",
      containerPath: null,
      mime: "text/plain",
      sizeBytes: 210 * 1024,
      excerpt: null,
      pinned: false,
      createdAt: NOW,
      updatedAt: NOW,
    };
    const origImpl = fetchMock.getMockImplementation() as (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/project-assets?")) {
        return okJson({ assets: [SAMPLE_ASSETS[0]!, hugeTxt] });
      }
      return origImpl(input, init);
    });

    render(
      <ToastProvider>
        <LibraryWorkspaceView auth={AUTH} />
      </ToastProvider>,
    );

    expect(await screen.findByText("Q4市场调研报告.pdf")).toBeInTheDocument();

    // PDF iframe preview
    fireEvent.click(screen.getByRole("button", { name: "Q4市场调研报告.pdf" }));
    const pdfIframe = await screen.findByTestId("asset-pdf-preview");
    expect(pdfIframe.tagName).toBe("IFRAME");
    expect(pdfIframe).toHaveAttribute("src", "https://cdn.example.com/report.pdf");

    // Close and open oversized text asset
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("asset-pdf-preview")).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "huge.txt" }));
    expect(await screen.findByTestId("asset-preview-truncated-notice")).toHaveTextContent("200 KB");
    expect(screen.getByTestId("asset-text-preview")).toBeInTheDocument();
  });

  test("renders white-background semantic file tiles, direct signed image thumbnails in list & gallery & grid, persists grid view, and plays videos in modal", async () => {
    const signMock = vi.fn(async (paths: string[]) =>
      Object.fromEntries(paths.map((p, idx) => [p, `/api/media-signed?t=sig-${idx}`])),
    );
    const signedImageAsset: ProjectAsset = {
      id: "asset-signed-img",
      projectId: null,
      source: "output",
      sessionId: null,
      name: "crane-moon.png",
      url: "/api/media/abc123.png",
      containerPath: "/home/agent/.openclaude/generated/crane-moon.png",
      mime: "image/png",
      sizeBytes: 185_000,
      excerpt: null,
      pinned: false,
      createdAt: NOW,
      updatedAt: NOW,
    };
    const origImpl = fetchMock.getMockImplementation() as (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/project-assets?")) {
        return okJson({ assets: [signedImageAsset, SAMPLE_ASSETS[0]!, SAMPLE_ASSETS[4]!] });
      }
      return origImpl(input, init);
    });

    const { unmount } = render(
      <MediaSignProvider sign={signMock} authKey="u3">
        <ToastProvider>
          <LibraryWorkspaceView auth={AUTH} />
        </ToastProvider>
      </MediaSignProvider>,
    );

    expect(await screen.findByText("crane-moon.png")).toBeInTheDocument();

    // 1) White-background icon tiles for non-image files (PDF, MP4)
    const pdfRow = screen.getByText("Q4市场调研报告.pdf").closest("li")!;
    const pdfTile = pdfRow.querySelector('[data-icon-surface="white"]');
    expect(pdfTile).not.toBeNull();
    expect(pdfTile?.className).toContain("bg-white");

    // 2) Direct image thumbnail directly visible in List View using ?w=640 signed thumbnail
    const imgRow = screen.getByText("crane-moon.png").closest("li")!;
    await waitFor(() => {
      const thumbImg = within(imgRow).getByRole("img", { name: "crane-moon.png" });
      expect(thumbImg).toHaveAttribute("src", "/api/media-signed?t=sig-0&w=640");
    });

    // 3) Switching to 「图片」 tab opens visual gallery grid automatically
    const categoryTabs = screen.getByRole("tablist", { name: "文件分类筛选" });
    fireEvent.click(within(categoryTabs).getByRole("tab", { name: /^图片/ }));
    const galleryGrid = screen.getByTestId("library-grid-view");
    expect(galleryGrid.className).toContain("grid-cols-2");
    expect(within(galleryGrid).getByTestId("library-grid-image-preview")).toHaveAttribute(
      "src",
      "/api/media-signed?t=sig-0&w=640",
    );

    // 4) Switch back to 全部, toggle Grid View -> persisted to localStorage
    fireEvent.click(within(categoryTabs).getByRole("tab", { name: /^全部/ }));
    expect(screen.getByTestId("library-list-view")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "网格视图" }));
    expect(screen.getByTestId("library-grid-view")).toBeInTheDocument();
    expect(window.localStorage.getItem("oc:library:view-mode")).toBe("grid");

    // 5) Clicking video opens playable video preview in modal
    fireEvent.click(screen.getByRole("button", { name: "打开 product-demo.mp4" }));
    const videoEl = await screen.findByTestId("asset-video-preview");
    expect(videoEl.tagName).toBe("VIDEO");
    expect(videoEl).toHaveAttribute("src", "https://cdn.example.com/demo.mp4");

    // 6) Re-mounting restores persisted Grid View
    unmount();
    render(
      <MediaSignProvider sign={signMock} authKey="u3">
        <ToastProvider>
          <LibraryWorkspaceView auth={AUTH} />
        </ToastProvider>
      </MediaSignProvider>,
    );
    expect(await screen.findByTestId("library-grid-view")).toBeInTheDocument();
  });

  test("P0-2: hides secondary grid card actions on mobile (<sm) and provides full touch-friendly More menu", async () => {
    const onOpenSession = vi.fn();
    const onStartChatWithPrompt = vi.fn();

    render(
      <ToastProvider>
        <LibraryWorkspaceView
          auth={AUTH}
          sessions={[{ id: "sess-report", title: "Q4 竞品调研任务" }]}
          onOpenSession={onOpenSession}
          onStartChatWithPrompt={onStartChatWithPrompt}
        />
      </ToastProvider>,
    );

    expect(await screen.findByText("Q4市场调研报告.pdf")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "网格视图" }));

    const pdfCard = screen
      .getAllByTestId("library-grid-card")
      .find((el) => el.getAttribute("data-asset-id") === "asset-pdf")!;

    // On mobile (< sm), secondary quick actions are hidden to prevent overflow in grid-cols-2
    expect(
      within(pdfCard).getByRole("button", { name: "在对话中引用 Q4市场调研报告.pdf" }).className,
    ).toContain("hidden sm:inline-flex");
    expect(
      within(pdfCard).queryByRole("button", { name: "复制路径 Q4市场调研报告.pdf" }),
    ).not.toBeInTheDocument();
    expect(
      within(pdfCard).getByRole("button", { name: "定位原会话 Q4市场调研报告.pdf" }).className,
    ).toContain("hidden sm:inline-flex");
    expect(
      within(pdfCard).getByRole("button", { name: "取消置顶 Q4市场调研报告.pdf" }).className,
    ).toContain("hidden sm:inline-flex");

    // Download & More buttons stay visible on mobile
    expect(
      within(pdfCard).getByRole("button", { name: "下载 Q4市场调研报告.pdf" }).className,
    ).not.toContain("hidden");
    const moreBtn = within(pdfCard).getByRole("button", { name: "Q4市场调研报告.pdf 更多操作" });
    expect(moreBtn.className).not.toContain("hidden");

    // Open More menu -> all actions matching LibraryListRow with touch target class
    fireEvent.pointerDown(moreBtn, { button: 0, ctrlKey: false });
    fireEvent.click(moreBtn);

    const expectedLabels = [
      "预览 / 打开",
      "下载文件",
      "复制路径",
      "在对话中引用",
      "定位原会话",
      "取消置顶常用",
      "重命名",
      "删除文件",
    ];
    for (const label of expectedLabels) {
      const item = await screen.findByRole("menuitem", { name: label });
      expect(item.className).toContain("[@media(hover:none)]:min-h-11");
    }
  });

  test("P0-3: surfaces error toast on download failure in list, grid, and preview modal with retry", async () => {
    const origImpl = fetchMock.getMockImplementation() as (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://cdn.example.com/report.pdf") {
        return okJson({ error: "boom" }, 500) as unknown as Response;
      }
      return origImpl(input, init);
    });

    render(
      <ToastProvider>
        <LibraryWorkspaceView auth={AUTH} />
      </ToastProvider>,
    );

    expect(await screen.findByText("Q4市场调研报告.pdf")).toBeInTheDocument();

    // 1) List row download failure -> toast + retry label
    fireEvent.click(screen.getByRole("button", { name: "下载 Q4市场调研报告.pdf" }));
    expect(await screen.findByText("下载失败，请稍后重试")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "重试下载 Q4市场调研报告.pdf" }),
    ).toBeInTheDocument();

    // 2) Grid card download failure -> retry label
    fireEvent.click(screen.getByRole("button", { name: "网格视图" }));
    const pdfCard = screen
      .getAllByTestId("library-grid-card")
      .find((el) => el.getAttribute("data-asset-id") === "asset-pdf")!;
    fireEvent.click(within(pdfCard).getByRole("button", { name: "下载 Q4市场调研报告.pdf" }));
    expect(
      await within(pdfCard).findByRole("button", { name: "重试下载 Q4市场调研报告.pdf" }),
    ).toBeInTheDocument();

    // 3) Preview modal download failure -> inline error alert + retry button
    fireEvent.click(within(pdfCard).getByRole("button", { name: "Q4市场调研报告.pdf" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "下载" }));
    expect(await within(dialog).findByTestId("asset-preview-download-error")).toBeInTheDocument();
    const retryButtons = within(dialog).getAllByRole("button", { name: "重试下载" });
    expect(retryButtons.length).toBeGreaterThanOrEqual(1);
  });

  test("P0-4: requests limit=200 for list and limit=50 for search, showing truncation notices when capped", async () => {
    const makeBatch = (count: number, prefix: string): ProjectAsset[] =>
      Array.from({ length: count }, (_, idx) => ({
        id: `${prefix}-${idx}`,
        projectId: null,
        source: "output" as const,
        sessionId: null,
        name: `${prefix}-${idx}.md`,
        url: `https://cdn.example.com/${prefix}-${idx}.md`,
        containerPath: `/workspace/out/${prefix}-${idx}.md`,
        mime: "text/markdown",
        sizeBytes: 128,
        excerpt: null,
        pinned: false,
        createdAt: NOW - idx * 1000,
        updatedAt: NOW - idx * 1000,
      }));

    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/project-assets?")) {
        const qs = new URLSearchParams(url.split("?")[1] ?? "");
        const q = qs.get("q") ?? "";
        const limit = Number(qs.get("limit") ?? 0);
        if (q) {
          return okJson({ assets: makeBatch(limit, "hit") });
        }
        return okJson({ assets: makeBatch(limit, "item") });
      }
      return okJson({ error: "not found" }, 404);
    });

    render(
      <ToastProvider>
        <LibraryWorkspaceView auth={AUTH} />
      </ToastProvider>,
    );

    const listNotice = await screen.findByTestId("library-truncation-notice");
    expect(listNotice).toHaveTextContent("当前仅显示最近 200 条文件");
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("limit=200"),
      expect.any(Object),
    );

    // Trigger search -> requests limit=50 and updates truncation notice
    const searchInput = screen.getByRole("searchbox", { name: "搜索文件" });
    fireEvent.change(searchInput, { target: { value: "report" } });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("q=report"),
        expect.any(Object),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("limit=50"),
        expect.any(Object),
      );
    });
    expect(await screen.findByTestId("library-truncation-notice")).toHaveTextContent(
      "当前仅显示前 50 条匹配结果",
    );
  });

  test("W2A-1: filters by projectId (including none) and displays project ownership badges in list & grid views", async () => {
    const projects = [
      { id: "proj-1", name: "架构演进", color: "info" },
      { id: "proj-2", name: "市场增长", color: "success" },
    ];

    render(
      <ToastProvider>
        <LibraryWorkspaceView auth={AUTH} projects={projects} />
      </ToastProvider>,
    );

    expect(await screen.findByText("architecture-diagram.png")).toBeInTheDocument();

    // List row shows project ownership badge for assigned asset and 未归属 for unassigned
    const imgRow = screen.getByText("architecture-diagram.png").closest("li")!;
    expect(within(imgRow).getByTestId("library-asset-project-badge")).toHaveTextContent("架构演进");
    const pdfRow = screen.getByText("Q4市场调研报告.pdf").closest("li")!;
    expect(within(pdfRow).getByTestId("library-asset-project-badge")).toHaveTextContent("未归属");

    // Grid card also displays project ownership badge
    fireEvent.click(screen.getByRole("button", { name: "网格视图" }));
    const imgCard = screen
      .getAllByTestId("library-grid-card")
      .find((el) => el.getAttribute("data-asset-id") === "asset-img")!;
    expect(within(imgCard).getByTestId("library-asset-project-badge")).toHaveTextContent("架构演进");

    // Filter by specific project -> sends projectId=proj-1 and filters list
    const projectSelect = screen.getByTestId("library-project-filter");
    fireEvent.click(projectSelect);
    fireEvent.click(document.querySelector('[role="option"][data-value="proj-1"]')!);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("projectId=proj-1"),
        expect.any(Object),
      );
    });
    expect(await screen.findByText("architecture-diagram.png")).toBeInTheDocument();
    expect(screen.queryByText("Q4市场调研报告.pdf")).not.toBeInTheDocument();
    expect(screen.getByTestId("library-total-badge")).toHaveTextContent("1");

    // Filter by unassigned -> sends projectId=none
    fireEvent.click(projectSelect);
    fireEvent.click(document.querySelector('[role="option"][data-value="none"]')!);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("projectId=none"),
        expect.any(Object),
      );
    });
    expect(await screen.findByText("Q4市场调研报告.pdf")).toBeInTheDocument();
    expect(screen.queryByText("architecture-diagram.png")).not.toBeInTheDocument();
    expect(screen.getByTestId("library-total-badge")).toHaveTextContent("4");
  });

  test("W2A-1b: self-fetches chat projects when projects prop is omitted", async () => {
    const origImpl = fetchMock.getMockImplementation() as (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/chat-projects") {
        return okJson({
          projects: [
            {
              id: "proj-1",
              name: "自拉项目A",
              color: "accent",
              sortOrder: 0,
              createdAt: NOW,
              updatedAt: NOW,
              sessionCount: 2,
            },
          ],
        }) as unknown as Response;
      }
      return origImpl(input, init);
    });

    render(
      <ToastProvider>
        <LibraryWorkspaceView auth={AUTH} />
      </ToastProvider>,
    );

    expect(await screen.findByText("architecture-diagram.png")).toBeInTheDocument();
    const imgRow = screen.getByText("architecture-diagram.png").closest("li")!;
    await waitFor(() => {
      expect(within(imgRow).getByTestId("library-asset-project-badge")).toHaveTextContent("自拉项目A");
    });
    const projectSelect = screen.getByTestId("library-project-filter");
    fireEvent.click(projectSelect);
    expect(screen.getByRole("option", { name: "自拉项目A" })).toBeInTheDocument();
  });

  test("W2A-2: preview modal signs fresh URL on open, auto-resigns on <img>/<video>/<audio> error, and caps retries", async () => {
    let signCounter = 0;
    const signMock = vi.fn(async (paths: string[]) =>
      Object.fromEntries(
        paths.map((p) => {
          signCounter += 1;
          return [p, `/api/media-signed?t=fresh-${signCounter}`];
        }),
      ),
    );
    const signedImage: ProjectAsset = {
      id: "asset-exp-img",
      projectId: null,
      source: "output",
      sessionId: null,
      name: "expired-hero.png",
      url: "/api/media/expired-hero.png",
      containerPath: null,
      mime: "image/png",
      sizeBytes: 64_000,
      excerpt: null,
      pinned: false,
      createdAt: NOW,
      updatedAt: NOW,
    };
    const signedAudio: ProjectAsset = {
      id: "asset-exp-audio",
      projectId: null,
      source: "output",
      sessionId: null,
      name: "voice-note.mp3",
      url: "/api/media/voice-note.mp3",
      containerPath: null,
      mime: "audio/mpeg",
      sizeBytes: 128_000,
      excerpt: null,
      pinned: false,
      createdAt: NOW - 1000,
      updatedAt: NOW - 1000,
    };

    const origImpl = fetchMock.getMockImplementation() as (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/project-assets?")) {
        return okJson({ assets: [signedImage, signedAudio] }) as unknown as Response;
      }
      return origImpl(input, init);
    });

    render(
      <MediaSignProvider sign={signMock} authKey="u3">
        <ToastProvider>
          <LibraryWorkspaceView auth={AUTH} />
        </ToastProvider>
      </MediaSignProvider>,
    );

    expect(await screen.findByText("expired-hero.png")).toBeInTheDocument();
    // Wait for list thumbnail initial sign (fresh-1)
    await waitFor(() => {
      expect(screen.getByRole("img", { name: "expired-hero.png" })).toHaveAttribute(
        "src",
        "/api/media-signed?t=fresh-1&w=640",
      );
    });

    // 1) Open image preview -> MUST force fresh sign (fresh-2), NOT reuse stale mount URL fresh-1
    fireEvent.click(screen.getByRole("button", { name: "expired-hero.png" }));
    const previewImg = await screen.findByTestId("asset-image-preview");
    expect(previewImg).toHaveAttribute("src", "/api/media-signed?t=fresh-2");

    // 2) First onError -> auto-resigns to fresh-3
    fireEvent.error(previewImg);
    await waitFor(() => {
      expect(screen.getByTestId("asset-image-preview")).toHaveAttribute(
        "src",
        "/api/media-signed?t=fresh-3",
      );
    });

    // 3) Second onError -> auto-resigns to fresh-4 (reaches cap=2)
    fireEvent.error(screen.getByTestId("asset-image-preview"));
    await waitFor(() => {
      expect(screen.getByTestId("asset-image-preview")).toHaveAttribute(
        "src",
        "/api/media-signed?t=fresh-4",
      );
    });

    // 4) Third onError -> stops auto-retrying (no infinite loop!) and shows manual reload fallback
    const callsBeforeExhaust = signMock.mock.calls.length;
    fireEvent.error(screen.getByTestId("asset-image-preview"));
    expect(await screen.findByTestId("asset-preview-media-error")).toBeInTheDocument();
    expect(signMock.mock.calls.length).toBe(callsBeforeExhaust);

    // 5) Manual reload resets retry budget and signs fresh-5
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    await waitFor(() => {
      expect(screen.getByTestId("asset-image-preview")).toHaveAttribute(
        "src",
        "/api/media-signed?t=fresh-5",
      );
    });

    // 6) Close and test <audio> onError auto-resign
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("asset-image-preview")).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "voice-note.mp3" }));
    const audioEl = await screen.findByTestId("asset-audio-preview");
    const firstAudioSrc = audioEl.getAttribute("src");
    expect(firstAudioSrc).toMatch(/^\/api\/media-signed\?t=fresh-/);
    fireEvent.error(audioEl);
    await waitFor(() => {
      const updated = screen.getByTestId("asset-audio-preview").getAttribute("src");
      expect(updated).not.toBe(firstAudioSrc);
      expect(updated).toMatch(/^\/api\/media-signed\?t=fresh-/);
    });
  });

  test("W2A-3: large text preview sends Range: bytes=0-204799 and displays truncation notice on 206 Partial Content", async () => {
    const bigCsv: ProjectAsset = {
      id: "asset-big-csv",
      projectId: null,
      source: "output",
      sessionId: null,
      name: "events-30mb.csv",
      url: "https://cdn.example.com/events-30mb.csv",
      containerPath: "/workspace/out/events-30mb.csv",
      mime: "text/csv",
      sizeBytes: 31_457_280,
      excerpt: null,
      pinned: false,
      createdAt: NOW,
      updatedAt: NOW,
    };

    let receivedRangeHeader: string | null = null;
    const origImpl = fetchMock.getMockImplementation() as (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/project-assets?")) {
        return okJson({ assets: [bigCsv] }) as unknown as Response;
      }
      if (url === "https://cdn.example.com/events-30mb.csv") {
        receivedRangeHeader = new Headers(init?.headers).get("Range");
        return new Response("id,name\n1,alpha\n2,beta\n", {
          status: 206,
          headers: {
            "Content-Type": "text/csv",
            "Content-Range": "bytes 0-204799/31457280",
          },
        });
      }
      return origImpl(input, init);
    });

    render(
      <ToastProvider>
        <LibraryWorkspaceView auth={AUTH} />
      </ToastProvider>,
    );

    expect(await screen.findByText("events-30mb.csv")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "events-30mb.csv" }));

    expect(await screen.findByTestId("asset-text-preview")).toHaveTextContent("id,name");
    expect(receivedRangeHeader).toBe("bytes=0-204799");
    const notice = screen.getByTestId("asset-preview-truncated-notice");
    expect(notice).toHaveTextContent("200 KB");
    expect(notice).toHaveTextContent("30.0 MB");
  });

  test("W2A-4: quotes assets as structured file chips into current session by default, with secondary new-chat option", async () => {
    const uploadedOnlyAsset: ProjectAsset = {
      id: "asset-upload-only",
      projectId: "proj-1",
      source: "upload",
      sessionId: null,
      name: "产品需求文档.pdf",
      url: "/api/media/deadbeef1234",
      containerPath: null,
      mime: "application/pdf",
      sizeBytes: 98_304,
      excerpt: null,
      pinned: false,
      createdAt: NOW,
      updatedAt: NOW,
    };
    // Legacy prompt fallback must never leak internal /api/media/... path
    expect(buildQuotePrompt(uploadedOnlyAsset)).not.toContain("/api/media/");

    const origImpl = fetchMock.getMockImplementation() as (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/project-assets?")) {
        return okJson({ assets: [uploadedOnlyAsset, SAMPLE_ASSETS[0]!] }) as unknown as Response;
      }
      return origImpl(input, init);
    });

    const onAttachAssetToChat = vi.fn();
    const onStartChatWithPrompt = vi.fn();

    render(
      <ToastProvider>
        <LibraryWorkspaceView
          auth={AUTH}
          onAttachAssetToChat={onAttachAssetToChat}
          onStartChatWithPrompt={onStartChatWithPrompt}
        />
      </ToastProvider>,
    );

    expect(await screen.findByText("产品需求文档.pdf")).toBeInTheDocument();

    // Primary quick action -> structured LibraryChatFileRef attached to CURRENT session
    fireEvent.click(screen.getByRole("button", { name: "在对话中引用 产品需求文档.pdf" }));
    expect(onStartChatWithPrompt).not.toHaveBeenCalled();
    expect(onAttachAssetToChat).toHaveBeenCalledWith(
      {
        id: "asset-upload-only",
        name: "产品需求文档.pdf",
        url: "/api/media/deadbeef1234",
        mime: "application/pdf",
        source: "upload",
        sizeBytes: 98_304,
      },
      { target: "current" },
    );

    // Secondary action in More menu -> 新建会话并引用 passes target: "new"
    const moreBtn = screen.getByRole("button", { name: "产品需求文档.pdf 更多操作" });
    fireEvent.pointerDown(moreBtn, { button: 0, ctrlKey: false });
    fireEvent.click(moreBtn);
    const newChatQuoteItem = await screen.findByRole("menuitem", { name: "新建会话并引用" });
    fireEvent.click(newChatQuoteItem);
    expect(onAttachAssetToChat).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "asset-upload-only", name: "产品需求文档.pdf" }),
      { target: "new" },
    );
  });

  test("P1-5: shows fallback 来源会话 entry in list/grid when session is uncached, and adds 定位原会话 to AssetPreviewModal", async () => {
    const onOpenSession = vi.fn(async () => {});

    render(
      <ToastProvider>
        <LibraryWorkspaceView
          auth={AUTH}
          sessions={[]}
          onOpenSession={onOpenSession}
        />
      </ToastProvider>,
    );

    expect(await screen.findByText("Q4市场调研报告.pdf")).toBeInTheDocument();

    // List row shows fallback "来源会话" when sessions cache doesn't contain sess-report
    const pdfRow = screen.getByText("Q4市场调研报告.pdf").closest("li")!;
    const rowSessionBtn = within(pdfRow).getByTestId("library-row-session-link");
    expect(rowSessionBtn).toHaveTextContent("来源会话");
    fireEvent.click(rowSessionBtn);
    expect(onOpenSession).toHaveBeenCalledWith("sess-report");

    // Grid card also shows fallback "来源会话"
    fireEvent.click(screen.getByRole("button", { name: "网格视图" }));
    const pdfCard = screen
      .getAllByTestId("library-grid-card")
      .find((el) => el.getAttribute("data-asset-id") === "asset-pdf")!;
    const cardSessionBtn = within(pdfCard).getByTestId("library-card-session-link");
    expect(cardSessionBtn).toHaveTextContent("来源会话");
    fireEvent.click(cardSessionBtn);
    expect(onOpenSession).toHaveBeenCalledWith("sess-report");

    // Preview modal footer includes "定位原会话", closes modal and calls onOpenSession
    fireEvent.click(within(pdfCard).getByRole("button", { name: "Q4市场调研报告.pdf" }));
    const dialog = await screen.findByRole("dialog");
    const modalLocateBtn = within(dialog).getByRole("button", { name: "定位原会话" });
    fireEvent.click(modalLocateBtn);

    expect(onOpenSession).toHaveBeenLastCalledWith("sess-report");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // Asset without sessionId should NOT show 定位原会话 in preview modal
    const imgCard = screen
      .getAllByTestId("library-grid-card")
      .find((el) => el.getAttribute("data-asset-id") === "asset-img")!;
    fireEvent.click(within(imgCard).getByRole("button", { name: "architecture-diagram.png" }));
    const imgDialog = await screen.findByRole("dialog");
    expect(within(imgDialog).queryByRole("button", { name: "定位原会话" })).not.toBeInTheDocument();
  });

  test("P1-6 batch: supports multi-select mode, select-all filtered, batch project assignment, and batch delete with partial failure handling", async () => {
    const projects = [
      { id: "proj-1", name: "架构演进", color: "info" },
      { id: "proj-2", name: "市场增长", color: "success" },
    ];

    render(
      <ToastProvider>
        <LibraryWorkspaceView auth={AUTH} projects={projects} />
      </ToastProvider>,
    );

    expect(await screen.findByText("Q4市场调研报告.pdf")).toBeInTheDocument();

    // Enter multi-select mode
    fireEvent.click(screen.getByTestId("library-batch-toggle"));
    const batchBar = await screen.findByTestId("library-batch-bar");
    expect(within(batchBar).getByTestId("library-batch-count")).toHaveTextContent("已选 0 项");

    // Select two items and batch assign to proj-2
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 Q4市场调研报告.pdf" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 dashboard.tsx" }));
    expect(within(batchBar).getByTestId("library-batch-count")).toHaveTextContent("已选 2 项");

    fireEvent.click(within(batchBar).getByTestId("library-batch-project-select"));
    fireEvent.click(document.querySelector('[role="option"][data-value="proj-2"]')!);
    fireEvent.click(within(batchBar).getByRole("button", { name: "应用归属" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/project-assets/asset-pdf",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ projectId: "proj-2" }),
        }),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/project-assets/asset-code",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ projectId: "proj-2" }),
        }),
      );
    });
    expect(await screen.findByText("已将 2 个文件归属到「市场增长」")).toBeInTheDocument();
    const pdfRow = screen.getByText("Q4市场调研报告.pdf").closest("li")!;
    expect(within(pdfRow).getByTestId("library-asset-project-badge")).toHaveTextContent("市场增长");

    // Filter to 代码与网页 and test select-all filtered -> batch assign to "none" (未归属)
    const categoryTabs = screen.getByRole("tablist", { name: "文件分类筛选" });
    fireEvent.click(within(categoryTabs).getByRole("tab", { name: /^代码与网页/ }));
    fireEvent.click(within(batchBar).getByRole("checkbox", { name: "全选当前" }));
    expect(within(batchBar).getByTestId("library-batch-count")).toHaveTextContent("已选 1 项");

    fireEvent.click(within(batchBar).getByTestId("library-batch-project-select"));
    fireEvent.click(document.querySelector('[role="option"][data-value="none"]')!);
    fireEvent.click(within(batchBar).getByRole("button", { name: "应用归属" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/project-assets/asset-code",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ projectId: null }),
        }),
      );
    });
    expect(await screen.findByText("已取消 1 个文件的项目归属")).toBeInTheDocument();

    // Switch back to 全部, select 2 items, batch delete with confirmation
    fireEvent.click(within(categoryTabs).getByRole("tab", { name: /^全部/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 dashboard.tsx" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 revenue-2026.xlsx" }));
    fireEvent.click(within(batchBar).getByRole("button", { name: "批量删除" }));

    const confirmDialog = await screen.findByRole("dialog");
    expect(confirmDialog).toHaveTextContent("删除选中的 2 个文件");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "删除 (2)" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/project-assets/asset-code",
        expect.objectContaining({ method: "DELETE" }),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/project-assets/asset-csv",
        expect.objectContaining({ method: "DELETE" }),
      );
    });
    expect(await screen.findByText("已删除 2 个文件")).toBeInTheDocument();
    expect(screen.queryByText("dashboard.tsx")).not.toBeInTheDocument();
    expect(screen.queryByText("revenue-2026.xlsx")).not.toBeInTheDocument();
  });

  test("batch copy follows the visible list/grid order, not click order, and keeps hidden selections", async () => {
    render(
      <ToastProvider>
        <LibraryWorkspaceView auth={AUTH} projects={[]} />
      </ToastProvider>,
    );
    await screen.findByText("dashboard.tsx");
    expect(screen.queryByRole("button", { name: "复制清单" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("library-batch-toggle"));
    const bar = screen.getByTestId("library-batch-bar");
    const copy = within(bar).getByRole("button", { name: "复制清单" });
    expect(copy).toBeDisabled();
    fireEvent.click(copy);
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    expect(bar).toHaveClass("min-w-0", "max-w-full", "flex-wrap");
    expect(copy.parentElement).toHaveClass("min-w-0", "max-w-full", "flex-wrap");
    expect(copy).toHaveClass("[@media(hover:none)]:min-h-11");
    expect(copy).not.toHaveClass("hidden");

    fireEvent.click(screen.getByRole("checkbox", { name: "选择 dashboard.tsx" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 architecture-diagram.png" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 product-demo.mp4" }));
    fireEvent.click(screen.getByRole("tab", { name: /^文档与 PDF/ }));
    expect(bar).toHaveTextContent("已选 0 项");
    expect(copy).toBeDisabled();
    fireEvent.click(screen.getByRole("tab", { name: /^全部/ }));
    fireEvent.click(screen.getByRole("button", { name: "会话产出" }));
    expect(copy).toBeDisabled();
    await screen.findByText("dashboard.tsx");
    expect(screen.queryByText("architecture-diagram.png")).not.toBeInTheDocument();
    expect(bar).toHaveTextContent("已选 2 项 · 6.2 MB");

    const header = "名称\t类型\t来源\t大小";
    const video = "product-demo.mp4\tMPEG-4 影片\t会话产出\t6.2 MB";
    const code = "dashboard.tsx\tTSX 代码\t会话产出\t8 KB";
    fireEvent.click(copy);
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith([header, video, code].join("\n"));
    expect(await screen.findByText("已复制 2 个文件的清单")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "网格视图" }));
    expect(screen.getByRole("checkbox", { name: "选择 product-demo.mp4" })).toBeChecked();
    fireEvent.click(copy);
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith([header, code, video].join("\n"));
    fireEvent.click(within(screen.getByRole("group", { name: "文件来源筛选" })).getByRole("button", { name: "全部" }));
    expect(await screen.findByRole("checkbox", { name: "选择 architecture-diagram.png" })).toBeChecked();
    expect(bar).toHaveTextContent("已选 3 项");
  });

  test("batch copy keeps four safe TSV cells, counts unknown sizes separately and allows retry", async () => {
    fetchMock.mockResolvedValueOnce(okJson({ assets: [
      { ...SAMPLE_ASSETS[0]!, name: '=汇总\tQ4\r\n"报价".pdf', sizeBytes: null },
      { ...SAMPLE_ASSETS[1]!, name: "空.png", sizeBytes: 0 },
      { ...SAMPLE_ASSETS[3]!, name: "C:\\private\\财务.xlsx", sizeBytes: 1024, sessionId: "private" },
      { ...SAMPLE_ASSETS[2]!, name: "https://example.test/private.txt?token=secret", mime: "text/plain", sizeBytes: -1 },
    ] }));
    render(
      <ToastProvider>
        <LibraryWorkspaceView auth={AUTH} projects={[]} />
      </ToastProvider>,
    );
    await screen.findByText("空.png");
    fireEvent.click(screen.getByTestId("library-batch-toggle"));
    const bar = screen.getByTestId("library-batch-bar");
    const copy = within(bar).getByRole("button", { name: "复制清单" });
    fireEvent.click(screen.getByRole("checkbox", { name: /^选择 =汇总/ }));
    expect(bar).toHaveTextContent("已选 1 项 · 1 项大小未知");
    fireEvent.click(within(bar).getByRole("checkbox", { name: "全选当前" }));
    expect(bar).toHaveTextContent("已选 4 项 · 已知 1 KB · 2 项大小未知");

    vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new Error("denied"));
    fireEvent.click(copy);
    expect(await screen.findByText("复制清单失败，请检查剪贴板权限")).toBeInTheDocument();
    expect(within(bar).getByRole("checkbox", { name: "全选当前" })).toBeChecked();
    fireEvent.click(copy);
    expect(await screen.findByText("已复制 4 个文件的清单")).toBeInTheDocument();
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith([
      "名称\t类型\t来源\t大小",
      "'=汇总 Q4 \"报价\".pdf\tPDF 文档\t会话产出\t未知",
      "空.png\tPNG 图片\t手动上传\t0 B",
      "财务.xlsx\t表格文档\t对话发送\t1 KB",
      "未命名文件\t纯文本\t会话产出\t未知",
    ].join("\n"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test.each(["list", "grid"])("selecting one %s item need not render other cards", async (mode) => {
    window.localStorage.setItem("oc:library:view-mode", mode);
    render(
      <ToastProvider>
        <LibraryWorkspaceView auth={AUTH} projects={[]} />
      </ToastProvider>,
    );
    await screen.findByText("dashboard.tsx");
    fireEvent.click(screen.getByTestId("library-batch-toggle"));
    const rows = vi.spyOn(libraryUtils, "resolveAssetSrc");
    try {
      fireEvent.click(screen.getByRole("checkbox", { name: "选择 Q4市场调研报告.pdf" }));
      expect(rows.mock.calls.map(([asset]) => asset.id)).toEqual(["asset-pdf"]);
    } finally {
      rows.mockRestore();
    }
  });

  test("P1-6 versions: shows versionCount badge when >1, opens version history modal, and restores historical version", async () => {
    const versionedLatest: ProjectAsset = {
      ...SAMPLE_ASSETS[0]!,
      id: "asset-report-v3",
      versionCount: 3,
      createdAt: NOW - 10_000,
      updatedAt: NOW - 10_000,
    };
    const versionV2: ProjectAsset = {
      ...SAMPLE_ASSETS[0]!,
      id: "asset-report-v2",
      sizeBytes: 210_000,
      createdAt: NOW - 300_000,
      updatedAt: NOW - 300_000,
    };
    const versionV1: ProjectAsset = {
      ...SAMPLE_ASSETS[0]!,
      id: "asset-report-v1",
      sizeBytes: 180_000,
      createdAt: NOW - 600_000,
      updatedAt: NOW - 600_000,
    };
    let versionsList = [versionedLatest, versionV2, versionV1];
    let listCalls = 0;

    const origImpl = fetchMock.getMockImplementation() as (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.startsWith("/api/project-assets?") && method === "GET") {
        listCalls += 1;
        return okJson({ assets: [versionsList[0]!, SAMPLE_ASSETS[1]!] }) as unknown as Response;
      }
      if (url === "/api/project-assets/asset-report-v3/versions" && method === "GET") {
        return okJson({ versions: versionsList }) as unknown as Response;
      }
      if (url === "/api/project-assets/asset-report-v1/restore" && method === "POST") {
        const restored: ProjectAsset = {
          ...versionV1,
          id: "asset-report-v4",
          versionCount: 4,
          createdAt: NOW,
          updatedAt: NOW,
        };
        versionsList = [restored, ...versionsList];
        return okJson({ asset: restored, created: true }) as unknown as Response;
      }
      if (url === "/api/project-assets/asset-report-v4/versions" && method === "GET") {
        return okJson({ versions: versionsList }) as unknown as Response;
      }
      return origImpl(input, init);
    });

    render(
      <ToastProvider>
        <LibraryWorkspaceView
          auth={AUTH}
          sessions={[{ id: "sess-report", title: "Q4 竞品调研任务" }]}
        />
      </ToastProvider>,
    );

    expect(await screen.findByText("Q4市场调研报告.pdf")).toBeInTheDocument();

    // Only asset with versionCount > 1 renders version badge
    const badges = screen.getAllByTestId("library-version-badge");
    expect(badges).toHaveLength(1);
    expect(badges[0]).toHaveTextContent("v3");

    // Click badge -> opens version history modal and fetches /versions
    fireEvent.click(badges[0]!);
    const historyModal = await screen.findByTestId("library-version-history-modal");
    const items = await within(historyModal).findAllByTestId("library-version-item");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent("当前最新");
    expect(within(items[0]!).queryByRole("button", { name: "恢复此版本" })).not.toBeInTheDocument();
    expect(items[2]).toHaveTextContent("v1");

    // Restore v1 -> asks confirmation, then calls POST /restore, shows toast, refreshes list
    const listCallsBeforeRestore = listCalls;
    fireEvent.click(within(items[2]!).getByRole("button", { name: "恢复此版本" }));
    const confirmDialog = await screen.findByRole("dialog", { name: "恢复为 v1 版本？" });
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "确认恢复" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/project-assets/asset-report-v1/restore",
        expect.objectContaining({ method: "POST" }),
      );
    });
    expect(await screen.findByText("已恢复此版本为最新版本")).toBeInTheDocument();
    await waitFor(() => expect(listCalls).toBeGreaterThan(listCallsBeforeRestore));
  });

  test("P1-6 upload: supports drag-and-drop overlay, per-file/overall progress display, and aborting remaining uploads", async () => {
    let abortSignalCaptured: AbortSignal | undefined;
    let resolveFirstUpload!: (val: { url: string; size?: number; mimeType?: string }) => void;

    const uploadSpy = vi.spyOn(api, "uploadFile").mockImplementation(async (_auth, file, opts) => {
      if (file.name === "first.txt") {
        abortSignalCaptured = opts?.signal;
        opts?.onProgress?.(50, 100);
        return new Promise((resolve, reject) => {
          resolveFirstUpload = resolve;
          opts?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      }
      return { url: "https://cdn.example.com/second.txt", size: 100, mimeType: "text/plain" };
    });

    render(
      <ToastProvider>
        <LibraryWorkspaceView auth={AUTH} />
      </ToastProvider>,
    );

    expect(await screen.findByText("Q4市场调研报告.pdf")).toBeInTheDocument();
    const dropzone = screen.getByTestId("library-dropzone");

    // Drag over -> shows drop overlay
    const file1 = new File(["a".repeat(100)], "first.txt", { type: "text/plain" });
    const file2 = new File(["b".repeat(100)], "second.txt", { type: "text/plain" });
    fireEvent.dragEnter(dropzone, { dataTransfer: { types: ["Files"], files: [file1, file2] } });
    expect(screen.getByTestId("library-drop-overlay")).toBeInTheDocument();
    expect(screen.getByText("松开鼠标即可上传")).toBeInTheDocument();

    // Drop -> hides overlay, starts batch upload and shows 第 N/M 个 · XX% progress + cancel button
    fireEvent.drop(dropzone, { dataTransfer: { types: ["Files"], files: [file1, file2] } });
    expect(screen.queryByTestId("library-drop-overlay")).not.toBeInTheDocument();

    const progressBanner = await screen.findByTestId("library-upload-progress");
    expect(progressBanner).toHaveTextContent("第 1/2 个 · 50%");
    expect(progressBanner).toHaveTextContent("正在上传「first.txt」");
    expect(within(progressBanner).getByRole("progressbar")).toBeInTheDocument();

    // Click 取消上传 -> aborts signal and does NOT start second.txt
    fireEvent.click(within(progressBanner).getByRole("button", { name: "取消上传" }));
    expect(abortSignalCaptured?.aborted).toBe(true);
    expect(await screen.findByText("已取消上传")).toBeInTheDocument();
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(typeof resolveFirstUpload).toBe("function");

    uploadSpy.mockRestore();
  });

  test("P2-2: header manual refresh button reloads list, and / + Esc shortcuts manage search focus and query", async () => {
    let listCalls = 0;
    const origImpl = fetchMock.getMockImplementation() as (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/project-assets?")) listCalls += 1;
      return origImpl(input, init);
    });

    render(
      <ToastProvider>
        <LibraryWorkspaceView auth={AUTH} />
      </ToastProvider>,
    );

    expect(await screen.findByText("Q4市场调研报告.pdf")).toBeInTheDocument();
    const initialCalls = listCalls;

    // 1) Manual refresh button in header triggers reload
    const refreshBtn = screen.getByRole("button", { name: "刷新资料库" });
    fireEvent.click(refreshBtn);
    await waitFor(() => expect(listCalls).toBeGreaterThan(initialCalls));
    expect(await screen.findByText("Q4市场调研报告.pdf")).toBeInTheDocument();

    // 2) Pressing "/" when focus is not in editable element focuses desktop search box
    const searchInput = screen.getByRole("searchbox", { name: "搜索文件" }) as HTMLInputElement;
    expect(document.activeElement).not.toBe(searchInput);
    fireEvent.keyDown(window, { key: "/" });
    expect(document.activeElement).toBe(searchInput);

    // 3) Pressing "/" while focused on <select> does NOT steal focus
    const projectSelect = screen.getByTestId("library-project-filter");
    projectSelect.focus();
    expect(document.activeElement).toBe(projectSelect);
    fireEvent.keyDown(projectSelect, { key: "/" });
    expect(document.activeElement).toBe(projectSelect);

    // 4) Pressing "Escape" clears active search query, and second "Escape" blurs search input
    projectSelect.blur();
    fireEvent.keyDown(window, { key: "/" });
    expect(document.activeElement).toBe(searchInput);
    fireEvent.change(searchInput, { target: { value: "报告" } });
    expect(searchInput.value).toBe("报告");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(searchInput.value).toBe("");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement).not.toBe(searchInput);

    // 5) When a modal is open, "/" does not focus search input
    fireEvent.click(screen.getByRole("button", { name: "Q4市场调研报告.pdf" }));
    expect(await screen.findByTestId("asset-pdf-preview")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "/" });
    expect(document.activeElement).not.toBe(searchInput);
  });

  test("P2-3a: image tab auto-grid decouples from persisted global viewMode and restores list mode on return", async () => {
    render(
      <ToastProvider>
        <LibraryWorkspaceView auth={AUTH} />
      </ToastProvider>,
    );

    expect(await screen.findByText("Q4市场调研报告.pdf")).toBeInTheDocument();
    expect(screen.getByTestId("library-list-view")).toBeInTheDocument();
    expect(window.localStorage.getItem("oc:library:view-mode")).toBeNull();

    // Switch to 图片 tab -> auto-enters grid without overwriting persisted viewMode
    const categoryTabs = screen.getByRole("tablist", { name: "文件分类筛选" });
    fireEvent.click(within(categoryTabs).getByRole("tab", { name: /^图片/ }));
    expect(screen.getByTestId("library-grid-view")).toBeInTheDocument();
    expect(window.localStorage.getItem("oc:library:view-mode")).toBeNull();

    // Temporarily toggle list & grid inside 图片 tab -> still does NOT overwrite persisted viewMode
    fireEvent.click(screen.getByRole("button", { name: "列表视图" }));
    expect(screen.getByTestId("library-list-view")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "网格视图" }));
    expect(screen.getByTestId("library-grid-view")).toBeInTheDocument();
    expect(window.localStorage.getItem("oc:library:view-mode")).toBeNull();

    // Switch back to 全部 / 文档 -> automatically restores original list mode
    fireEvent.click(within(categoryTabs).getByRole("tab", { name: /^全部/ }));
    expect(screen.getByTestId("library-list-view")).toBeInTheDocument();
    fireEvent.click(within(categoryTabs).getByRole("tab", { name: /^文档/ }));
    expect(screen.getByTestId("library-list-view")).toBeInTheDocument();
  });

  test("P2-3b: PDF preview modal provides prominent open-in-new-window link for mobile/touch", async () => {
    render(
      <ToastProvider>
        <LibraryWorkspaceView auth={AUTH} />
      </ToastProvider>,
    );

    expect(await screen.findByText("Q4市场调研报告.pdf")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Q4市场调研报告.pdf" }));

    const pdfIframe = await screen.findByTestId("asset-pdf-preview");
    expect(pdfIframe).toHaveAttribute("src", "https://cdn.example.com/report.pdf");

    const openLink = screen.getByTestId("asset-pdf-open-new-window");
    expect(openLink.tagName).toBe("A");
    expect(openLink).toHaveAttribute("href", "https://cdn.example.com/report.pdf");
    expect(openLink).toHaveAttribute("target", "_blank");
    expect(openLink).toHaveAttribute("rel", "noopener noreferrer");
    expect(openLink).toHaveTextContent("在新窗口打开");
  });

  test("OCV5-1097: toolbar controls wrap within mobile viewport without shrink-0 horizontal overflow", async () => {
    render(
      <ToastProvider>
        <LibraryWorkspaceView auth={AUTH} />
      </ToastProvider>,
    );

    expect(await screen.findByText("Q4市场调研报告.pdf")).toBeInTheDocument();

    const controls = screen.getByTestId("library-toolbar-controls");
    expect(controls.className).toContain("flex-wrap");
    expect(controls.className).toContain("min-w-0");
    expect(controls.className).toContain("max-w-full");
    expect(controls.className.split(/\s+/)).not.toContain("shrink-0");

    const dropzone = screen.getByTestId("library-dropzone");
    expect(dropzone.className).toContain("min-w-0");
    expect(dropzone.className).toContain("w-full");

    const listRow = screen.getAllByTestId("library-list-row")[0]!;
    expect(listRow.className).toContain("min-w-0");
  });

  test("OCV5-1135: list quick actions stay visible on touch devices and grid defers 3-col layout to lg", async () => {
    render(
      <ToastProvider>
        <LibraryWorkspaceView auth={AUTH} />
      </ToastProvider>,
    );

    expect(await screen.findByText("Q4市场调研报告.pdf")).toBeInTheDocument();

    const quickActions = screen.getAllByTestId("library-row-quick-actions")[0]!;
    expect(quickActions.className).toContain("[@media(hover:none)]:opacity-100");
    expect(quickActions.className).toContain("sm:flex");

    fireEvent.click(screen.getByRole("button", { name: "网格视图" }));
    const gridView = screen.getByTestId("library-grid-view");
    expect(gridView.className).toContain("lg:grid-cols-3");
    expect(gridView.className).not.toContain("md:grid-cols-3");
    expect(gridView.className).toContain("max-[379px]:gap-2");
  });

  test("OCV5-1178: distinguishes chat-sent upload files from manual uploads and filters via 用户上传", async () => {
    const customAssets: ProjectAsset[] = [
      {
        id: "asset-chat-doc",
        projectId: null,
        source: "upload",
        sessionId: "sess-chat-upload",
        name: "需求说明书.docx",
        url: `/api/media/${"a".repeat(64)}.docx`,
        containerPath: null,
        mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        sizeBytes: 24576,
        excerpt: null,
        pinned: false,
        createdAt: Date.now() - 60_000,
        updatedAt: Date.now() - 60_000,
      },
      {
        id: "asset-manual-doc",
        projectId: null,
        source: "upload",
        sessionId: null,
        name: "参考手册.pdf",
        url: `/api/media/${"b".repeat(64)}.pdf`,
        containerPath: null,
        mime: "application/pdf",
        sizeBytes: 10240,
        excerpt: null,
        pinned: false,
        createdAt: Date.now() - 120_000,
        updatedAt: Date.now() - 120_000,
      },
    ];
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/chat-projects")) return okJson({ projects: [] });
      if (url.startsWith("/api/project-assets")) return okJson({ assets: customAssets });
      return okJson({ error: { message: "not found" } }, 404);
    });

    render(
      <ToastProvider>
        <LibraryWorkspaceView
          auth={AUTH}
          sessions={[{ id: "sess-chat-upload", title: "需求评审对话" }]}
        />
      </ToastProvider>,
    );

    expect(await screen.findByText("需求说明书.docx")).toBeInTheDocument();
    const rows = screen.getAllByTestId("library-list-row");
    const chatRow = rows.find((r) => within(r).queryByText("需求说明书.docx"))!;
    const manualRow = rows.find((r) => within(r).queryByText("参考手册.pdf"))!;
    expect(within(chatRow).getByText("对话发送")).toBeInTheDocument();
    expect(within(chatRow).getByText("需求评审对话")).toBeInTheDocument();
    expect(within(manualRow).getByText("手动上传")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "用户上传" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("source=upload"),
        expect.any(Object),
      );
    });
    expect(await screen.findByText("需求说明书.docx")).toBeInTheDocument();
  });

  test("M-05/M-12: 上传走原生 label htmlFor + sr-only，手机端提供折叠筛选弹层与右侧渐隐提示", async () => {
    render(
      <ToastProvider>
        <LibraryWorkspaceView auth={AUTH} />
      </ToastProvider>,
    );

    expect(await screen.findByText("Q4市场调研报告.pdf")).toBeInTheDocument();

    const fileInput = screen.getByTestId("library-upload-input");
    expect(fileInput).toHaveClass("sr-only");
    expect(fileInput).not.toHaveClass("hidden");
    const uploadTrigger = screen.getByTestId("library-upload-trigger");
    expect(uploadTrigger.tagName).toBe("LABEL");
    expect(uploadTrigger).toHaveAttribute("for", fileInput.id);

    expect(screen.getByTestId("library-tabs-right-fade")).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: "移动端搜索文件" })).toBeInTheDocument();

    const filterBtn = screen.getByTestId("library-mobile-filter-btn");
    expect(filterBtn).toHaveClass("min-h-11");
    fireEvent.click(filterBtn);
    const sheet = await screen.findByTestId("library-mobile-filter-sheet");
    expect(sheet).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "完成" })).toBeInTheDocument();
  });
});

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../../lib/api";
import type { AuthSession, ProjectAsset } from "../../lib/types";
import { MediaSignProvider } from "../chat/media";
import { ToastProvider } from "../ui";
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

const NOW = Date.now();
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
    createdAt: NOW - 10 * 60_000,
    updatedAt: NOW - 10 * 60_000,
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
    createdAt: NOW - ONE_DAY - 60_000,
    updatedAt: NOW - ONE_DAY - 60_000,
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
    createdAt: NOW - 10 * 60_000,
    updatedAt: NOW - 10 * 60_000,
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
    expect(screen.queryByText("architecture-diagram.png")).not.toBeInTheDocument();
    expect(screen.getByText("Q4市场调研报告.pdf")).toBeInTheDocument();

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

    fireEvent.click(screen.getByRole("button", { name: "复制路径 Q4市场调研报告.pdf" }));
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

    fireEvent.click(screen.getByRole("button", { name: /新建会话/ }));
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

    await waitFor(() => expect(uploadSpy).toHaveBeenCalledWith(AUTH, file));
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
      within(pdfCard).getByRole("button", { name: "复制路径 Q4市场调研报告.pdf" }).className,
    ).toContain("hidden sm:inline-flex");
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
    fireEvent.change(projectSelect, { target: { value: "proj-1" } });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("projectId=proj-1"),
        expect.any(Object),
      );
    });
    expect(screen.getByText("architecture-diagram.png")).toBeInTheDocument();
    expect(screen.queryByText("Q4市场调研报告.pdf")).not.toBeInTheDocument();
    expect(screen.getByTestId("library-total-badge")).toHaveTextContent("1");

    // Filter by unassigned -> sends projectId=none
    fireEvent.change(projectSelect, { target: { value: "none" } });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("projectId=none"),
        expect.any(Object),
      );
    });
    expect(screen.getByText("Q4市场调研报告.pdf")).toBeInTheDocument();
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
    expect(within(projectSelect).getByRole("option", { name: "自拉项目A" })).toBeInTheDocument();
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
});

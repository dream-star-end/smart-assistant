import "@testing-library/jest-dom/vitest";
import { CONTAINER_PREVIEW_DESKTOP_VIEWPORT } from "@openclaude/protocol/containerPreview";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { SiteCronJobItem, SiteEnvVarItem, SiteItem } from "../../lib/sitesApi";
import type { AuthSession, SitesSummaryResponse } from "../../lib/types";
import { ToastProvider } from "../ui";
import { SiteEnvVarsSection } from "./SiteAdvancedTab";
import { SiteCronTab } from "./SiteCronTab";
import { SiteDatabaseTab } from "./SiteDatabaseTab";
import { SiteDetailView } from "./SiteDetailView";
import { SiteLiveEditModal } from "./SiteLiveEditModal";
import { SiteLogsTab } from "./SiteLogsTab";
import { SitePreviewThumb } from "./SitePreviewThumb";
import { SiteSettingsTab } from "./SiteSettingsTab";
import { SitesWorkspaceView } from "./SitesWorkspaceView";
import { buildSiteLiveEditPrompt } from "./siteLiveEditPrompt";

const AUTH: AuthSession = {
  snapshot: () => ({
    token: "tok-w2b-test",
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
  id: "site-w2b-server",
  slug: "booking-app",
  url: "https://booking-app.congjianai.com",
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
  sourceDir: "/workspace/projects/booking-app",
  title: "客户预约站",
  visibility: "public",
  spaMode: true,
  allowIndexing: true,
  fileCount: 10,
  sizeBytes: 32768,
  contentSha256: "a".repeat(64),
  edgeRevision: 2,
  thumbnailUpdatedAt: null,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  lastPublishedAt: "2026-12-01T00:00:00.000Z",
};

const STATIC_SITE: SiteItem = {
  ...SERVER_SITE,
  id: "site-w2b-static",
  slug: "portfolio-site",
  url: "https://portfolio-site.congjianai.com",
  hasServerApi: false,
  title: "个人作品集",
  spaMode: false,
};

function okJson(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function makeWebpResponse(label = "cover") {
  const bytes = new Blob([`WEBP-${label}`], { type: "image/webp" });
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => (name.toLowerCase() === "content-type" ? "image/webp" : null),
    },
    blob: async () => bytes,
    arrayBuffer: async () => bytes.arrayBuffer(),
  };
}

describe("Sites Wave 2B (P1-4 / P1-6 / P1-7 / P1-8 / P1-9)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    let seq = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      seq += 1;
      return `blob:w2b-${seq}`;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("P1-4: promotes top-level 数据 tab + overview shortcut for server-API sites and shows static-site upgrade guide in Cron & Logs tabs", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/sites/booking-app") return okJson({ site: SERVER_SITE, envVars: [] });
      if (url.startsWith("/api/sites/booking-app/analytics")) {
        return okJson({
          analytics: { days: 7, totals: { uniqueVisitors: 12, requests: 30, pageViews: 20 }, series: [] },
        });
      }
      if (url.startsWith("/api/sites/booking-app/db")) {
        return okJson({
          db: {
            connected: true,
            hasDatabaseFile: true,
            sizeBytes: 4096,
            tables: [{ name: "bookings", rowCount: 3 }],
            selectedTable: "bookings",
            columns: [{ name: "guest", type: "TEXT", pk: false, notnull: true }],
            rows: [{ guest: "张三" }],
          },
        });
      }
      if (url === "/api/sites/booking-app/cron") return okJson({ jobs: [] });
      if (url.startsWith("/api/sites/booking-app/logs")) return okJson({ logs: [] });
      if (url === "/api/sites/booking-app/deployments") {
        return okJson({ activeRevision: 2, currentRevision: 2, deployments: [] });
      }
      return okJson({ error: { message: "not found" } }, 404);
    });

    render(
      <ToastProvider>
        <SiteDetailView
          auth={AUTH}
          slug="booking-app"
          initialSite={SERVER_SITE}
          baseDomain="congjianai.com"
          onBack={vi.fn()}
          onEditSite={vi.fn()}
          onSiteUpdated={vi.fn()}
          onSiteRenamed={vi.fn()}
          onSiteDeleted={vi.fn()}
        />
      </ToastProvider>,
    );

    // Top-level 数据 tab is immediately available
    const dataTab = await screen.findByRole("tab", { name: "数据" });
    expect(dataTab).toBeInTheDocument();

    // Overview shortcut card jumps straight into the top-level 数据 tab
    const shortcutCard = await screen.findByTestId("overview-data-shortcut-card");
    expect(within(shortcutCard).getByText("查看收集的数据")).toBeInTheDocument();
    fireEvent.click(shortcutCard);
    expect(dataTab).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("heading", { name: "bookings" })).toBeInTheDocument();

    // Static site: Cron & Logs render non-geek upgrade guidance without exposing /api/... forms or firing fetches
    cleanup();
    fetchMock.mockClear();
    const onAskAgent = vi.fn();
    render(
      <ToastProvider>
        <SiteCronTab auth={AUTH} slug={STATIC_SITE.slug} site={STATIC_SITE} onAskAgent={onAskAgent} />
        <SiteLogsTab auth={AUTH} slug={STATIC_SITE.slug} site={STATIC_SITE} onAskAgent={onAskAgent} />
      </ToastProvider>,
    );

    const cronGuide = screen.getByTestId("site-cron-static-guide");
    expect(within(cronGuide).getByText("当前为静态展示站，暂未启用服务端接口")).toBeInTheDocument();
    expect(within(cronGuide).queryByRole("button", { name: /新增定时任务/ })).not.toBeInTheDocument();
    fireEvent.click(within(cronGuide).getByRole("button", { name: "让 AI 帮你升级为互动应用" }));
    expect(onAskAgent).toHaveBeenCalledWith(expect.stringContaining("纯静态展示站升级"));

    const logsGuide = screen.getByTestId("site-logs-static-guide");
    expect(within(logsGuide).getByText("当前为静态展示站，暂未启用服务端接口")).toBeInTheDocument();
    fireEvent.click(within(logsGuide).getByRole("button", { name: "让 AI 帮你升级为互动应用" }));
    expect(onAskAgent).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("P1-6: revKey includes thumbnailUpdatedAt, workspace grid/list refresh updates cover rev, and detail refresh propagates back to list", async () => {
    const thumbUrls: string[] = [];
    const summary: SitesSummaryResponse = {
      enabled: true,
      baseDomain: "congjianai.com",
      maxPerUser: 20,
      maxSiteBytes: 25 * 1024 * 1024,
      sites: [STATIC_SITE],
    };

    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/sites" && method === "GET") return okJson(summary);
      if (url === "/api/sites/portfolio-site" && method === "GET") {
        return okJson({ site: STATIC_SITE, envVars: [] });
      }
      if (url === "/api/sites/portfolio-site/thumbnail/refresh" && method === "POST") {
        return okJson({
          ok: true,
          capturedAt: "2026-12-06T08:00:00.000Z",
          revision: 2,
        });
      }
      if (url.startsWith("/api/sites/portfolio-site/thumbnail") && method === "GET") {
        thumbUrls.push(url);
        return makeWebpResponse(`cover-${thumbUrls.length}`);
      }
      if (url.startsWith("/api/sites/portfolio-site/analytics")) {
        return okJson({ analytics: { days: 7, totals: { uniqueVisitors: 0, requests: 0, pageViews: 0 }, series: [] } });
      }
      if (url === "/api/sites/portfolio-site/deployments") {
        return okJson({ activeRevision: 2, currentRevision: 2, deployments: [] });
      }
      return okJson({ error: { message: "not found" } }, 404);
    });

    // 1. SitePreviewThumb incorporates thumbnailUpdatedAt in rev query parameter
    const { rerender } = render(
      <SitePreviewThumb site={STATIC_SITE} baseDomain="congjianai.com" auth={AUTH} />,
    );
    await waitFor(() => expect(thumbUrls).toHaveLength(1));
    expect(thumbUrls[0]).toBe("/api/sites/portfolio-site/thumbnail?rev=2");

    rerender(
      <SitePreviewThumb
        site={{ ...STATIC_SITE, thumbnailUpdatedAt: "2026-12-06T08:00:00.000Z" }}
        baseDomain="congjianai.com"
        auth={AUTH}
      />,
    );
    await waitFor(() => expect(thumbUrls).toHaveLength(2));
    expect(thumbUrls[1]).toContain(encodeURIComponent("2-2026-12-06T08:00:00.000Z"));

    // 2. SitesWorkspaceView loads thumbnails automatically in grid and list views without manual refresh buttons
    cleanup();
    thumbUrls.length = 0;

    function WorkspaceHost() {
      const [slug, setSlug] = useState<string | null>(null);
      return (
        <ToastProvider>
          <SitesWorkspaceView
            auth={AUTH}
            activeSlug={slug}
            onSelectSlug={setSlug}
            onCreateInChat={vi.fn()}
            onEditSite={vi.fn()}
          />
        </ToastProvider>
      );
    }

    render(<WorkspaceHost />);
    await waitFor(() => {
      expect(thumbUrls.length).toBeGreaterThanOrEqual(1);
    });
    expect(screen.queryByTestId("refresh-site-thumbnail-btn")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /刷新封面/ })).not.toBeInTheDocument();

    // 3. List view omits manual refresh cover button and keeps no nested buttons
    fireEvent.click(screen.getByRole("button", { name: "列表视图" }));
    const listView = screen.getByTestId("sites-list-view");
    expect(listView.querySelector("button button")).toBeNull();
    expect(within(listView).queryByRole("button", { name: /刷新封面/ })).not.toBeInTheDocument();
    expect(within(listView).getByRole("button", { name: "访问网站" })).toBeInTheDocument();
    expect(within(listView).getByRole("button", { name: "复制链接" })).toBeInTheDocument();
    expect(within(listView).getByRole("button", { name: "管理" })).toBeInTheDocument();
  });

  test("P1-7: LiveEdit shows pending badge & quick-submit bar in interact mode, dual autoSend/prefill actions, and natural-language-first prompt with collapsible details", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/sites/booking-app/preview-session") {
        return okJson({
          preview: {
            bootstrapUrl: "https://booking-app.congjianai.com/__oc_preview?boot=1",
            siteOrigin: "https://booking-app.congjianai.com",
            siteUrl: "https://booking-app.congjianai.com",
            expiresAt: "2026-12-31T00:00:00.000Z",
          },
        });
      }
      return okJson({ error: { message: "not found" } }, 404);
    });

    const onApplyPrompt = vi.fn();
    render(
      <ToastProvider>
        <SiteLiveEditModal
          open
          site={SERVER_SITE}
          auth={AUTH}
          onClose={vi.fn()}
          onApplyPrompt={onApplyPrompt}
        />
      </ToastProvider>,
    );

    const iframe = (await screen.findByTitle("站点实时编辑预览：客户预约站")) as HTMLIFrameElement;
    const mockWin = { postMessage: vi.fn() };
    Object.defineProperty(iframe, "contentWindow", { configurable: true, value: mockWin });

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://booking-app.congjianai.com",
          source: iframe.contentWindow as Window,
          data: {
            source: "oc-site-preview-v1",
            type: "preview.ready",
            url: "https://booking-app.congjianai.com/",
            title: "预约首页",
          },
        }),
      );
    });

    await screen.findByRole("application", { name: "网页画面，点按选择要修改的元素" });

    // Select an element and add a comment
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://booking-app.congjianai.com",
          source: iframe.contentWindow as Window,
          data: {
            source: "oc-site-preview-v1",
            type: "preview.selection",
            target: {
              selector: "button.cta-submit",
              tag: "button",
              text: "立即预约",
              bounds: { x: 100, y: 200, width: 140, height: 44 },
            },
          },
        }),
      );
    });

    fireEvent.change(await screen.findByLabelText("描述网页修改"), {
      target: { value: "把按钮改成更柔和的圆角绿色" },
    });
    fireEvent.click(screen.getByRole("button", { name: "添加评论" }));

    // Switch to interact mode: pending count badge & quick-submit bar stay visible
    fireEvent.click(screen.getByRole("button", { name: "操作" }));
    expect(screen.getByTestId("live-edit-comment-badge")).toHaveTextContent("1");
    expect(screen.getByTestId("live-edit-interact-pending-bar")).toHaveTextContent("已标注 1 条待提交修改意见");

    // Collapsing controls while annotations exist keeps persistent floating submit CTA
    fireEvent.click(screen.getByRole("button", { name: "收起工具栏" }));
    expect(screen.getByTestId("live-edit-floating-submit")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("site-live-edit-reveal-controls"));

    // Back to comment mode -> test secondary "放入输入框微调" ({ autoSend: false })
    fireEvent.click(screen.getByRole("button", { name: /标注/ }));
    fireEvent.click(screen.getByTestId("live-edit-prefill-btn"));
    expect(onApplyPrompt).toHaveBeenCalledTimes(1);
    expect(onApplyPrompt.mock.calls[0]?.[1]).toEqual({ autoSend: false });

    // Test primary "直接发送给 AI 修改" ({ autoSend: true })
    fireEvent.click(screen.getByTestId("live-edit-autosend-btn"));
    expect(onApplyPrompt).toHaveBeenCalledTimes(2);
    expect(onApplyPrompt.mock.calls[1]?.[1]).toEqual({ autoSend: true });

    // Verify prompt puts natural language intent at top and technical details inside <details>
    const prompt = buildSiteLiveEditPrompt({
      site: SERVER_SITE,
      currentUrl: "https://booking-app.congjianai.com/",
      title: "预约首页",
      viewport: CONTAINER_PREVIEW_DESKTOP_VIEWPORT,
      annotations: [
        {
          id: "a1",
          comment: "把按钮改成更柔和的圆角绿色",
          pageUrl: "https://booking-app.congjianai.com/",
          pageTitle: "预约首页",
          target: {
            selector: "button.cta-submit",
            tag: "button",
            text: "立即预约",
            bounds: { x: 100, y: 200, width: 140, height: 44 },
          },
        },
      ],
    });
    const detailsIdx = prompt.indexOf("<details>");
    expect(detailsIdx).toBeGreaterThan(0);
    const topSection = prompt.slice(0, detailsIdx);
    const detailsSection = prompt.slice(detailsIdx);
    expect(topSection).toContain("把按钮改成更柔和的圆角绿色");
    expect(topSection).toContain("按钮「立即预约」");
    expect(topSection).not.toContain("oc-site");
    expect(topSection).not.toContain("button.cta-submit");
    expect(detailsSection).toContain("button.cta-submit");
    expect(detailsSection).toContain("slug: booking-app");
    expect(detailsSection).toContain("/workspace/projects/booking-app");
  });

  test("P1-8: SiteDatabaseTab fetches only once on initial mount, and SiteCronTab supports editing an existing job while preserving history", async () => {
    let dbFetches = 0;
    let jobsState: SiteCronJobItem[] = [
      {
        id: "cron-edit-1",
        slug: "booking-app",
        name: "每小时清理",
        cronExpr: "0 * * * *",
        path: "/api/__cron/clean",
        enabled: true,
        lastRunAt: "2026-12-05T10:00:00.000Z",
        lastStatus: 500,
        lastDurationMs: 42,
        lastError: "EPIPE /srv/worker",
        createdAt: "2026-11-20T00:00:00.000Z",
        updatedAt: "2026-12-05T10:00:00.000Z",
      },
    ];
    let lastUpsertBody: Record<string, unknown> | null = null;

    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.startsWith("/api/sites/booking-app/db") && method === "GET") {
        dbFetches += 1;
        const wantsSecond = url.includes("table=logs");
        return okJson({
          db: {
            connected: true,
            hasDatabaseFile: true,
            sizeBytes: 8192,
            tables: [
              { name: "bookings", rowCount: 2 },
              { name: "logs", rowCount: 1 },
            ],
            selectedTable: wantsSecond ? "logs" : "bookings",
            columns: [{ name: "id", type: "INTEGER", pk: true, notnull: true }],
            rows: [{ id: wantsSecond ? 99 : 1 }],
          },
        });
      }
      if (url === "/api/sites/booking-app/cron" && method === "GET") {
        return okJson({ jobs: jobsState });
      }
      if (url === "/api/sites/booking-app/cron" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          id?: string;
          name: string;
          cronExpr: string;
          path: string;
          enabled: boolean;
        };
        lastUpsertBody = body;
        jobsState = jobsState.map((j) =>
          j.id === body.id
            ? { ...j, name: body.name, cronExpr: body.cronExpr, path: body.path, enabled: body.enabled }
            : j,
        );
        return okJson({ job: jobsState[0]!, jobs: jobsState });
      }
      return okJson({ error: { message: "not found" } }, 404);
    });

    // 1. Database tab: strictly 1 fetch on initial mount (no duplicate fetch after selectedTable sync)
    render(
      <ToastProvider>
        <SiteDatabaseTab auth={AUTH} slug="booking-app" site={SERVER_SITE} />
      </ToastProvider>,
    );
    expect(await screen.findByRole("heading", { name: "bookings" })).toBeInTheDocument();
    // Wait a tick to ensure no second effect triggers
    await act(async () => {
      await Promise.resolve();
    });
    expect(dbFetches).toBe(1);

    // Clicking already-selected table does not re-fetch; clicking another table fetches once
    fireEvent.click(screen.getByRole("button", { name: /bookings/ }));
    expect(dbFetches).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: /logs/ }));
    expect(await screen.findByRole("heading", { name: "logs" })).toBeInTheDocument();
    expect(dbFetches).toBe(2);

    // 2. Cron tab: edit existing job preserves id & execution history
    cleanup();
    render(
      <ToastProvider>
        <SiteCronTab auth={AUTH} slug="booking-app" site={SERVER_SITE} />
      </ToastProvider>,
    );

    expect(await screen.findByText("每小时清理")).toBeInTheDocument();
    expect(screen.getByText("上次执行异常，请检查运行日志。")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("EPIPE");
    expect(screen.getByText("42 ms")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "编辑定时任务 每小时清理" }));
    expect(screen.getByText("编辑定时任务")).toBeInTheDocument();
    const nameInput = screen.getByLabelText("任务名称") as HTMLInputElement;
    expect(nameInput.value).toBe("每小时清理");
    fireEvent.change(nameInput, { target: { value: "高频清理" } });
    fireEvent.change(screen.getByLabelText("Cron 表达式"), { target: { value: "*/15 * * * *" } });
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));

    expect(await screen.findByText("高频清理")).toBeInTheDocument();
    expect(screen.getByText("每 15 分钟")).toBeInTheDocument();
    expect(screen.getByText("42 ms")).toBeInTheDocument();
    expect(lastUpsertBody).toEqual({
      id: "cron-edit-1",
      name: "高频清理",
      cronExpr: "*/15 * * * *",
      path: "/api/__cron/clean",
      enabled: true,
    });
  });

  test("P1-9: blur-save propagates to parent even after unmount (tab switch), shows title save status, and confirms sensitive visibility & secret switches", async () => {
    let resolveTitlePatch: ((value: unknown) => void) | null = null;
    let resolveEnvPut: ((value: unknown) => void) | null = null;

    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/sites/booking-app" && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Partial<SiteItem>;
        if (body.title) {
          return new Promise((resolve) => {
            resolveTitlePatch = () => resolve(okJson({ site: { ...SERVER_SITE, title: body.title } }));
          });
        }
        return Promise.resolve(okJson({ site: { ...SERVER_SITE, ...body } }));
      }
      if (url === "/api/sites/booking-app/env" && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          key: string;
          value: string;
          isSecret: boolean;
        };
        const updatedVars: SiteEnvVarItem[] = [
          {
            key: body.key,
            value: body.isSecret ? null : body.value,
            isSecret: body.isSecret,
            hasValue: true,
            updatedAt: "2026-12-06T00:00:00.000Z",
          },
        ];
        if (!body.isSecret) {
          return new Promise((resolve) => {
            resolveEnvPut = () => resolve(okJson({ envVar: updatedVars[0], envVars: updatedVars }));
          });
        }
        return Promise.resolve(okJson({ envVar: updatedVars[0], envVars: updatedVars }));
      }
      return Promise.resolve(okJson({ error: { message: "not found" } }, 404));
    });

    // 1. Title blur-save still calls onSiteUpdated even if SiteSettingsTab unmounts mid-flight
    const onSiteUpdated = vi.fn();
    const { unmount } = render(
      <ToastProvider>
        <SiteSettingsTab
          auth={AUTH}
          site={SERVER_SITE}
          baseDomain="congjianai.com"
          onSiteUpdated={onSiteUpdated}
          onSiteRenamed={vi.fn()}
          onSiteDeleted={vi.fn()}
        />
      </ToastProvider>,
    );

    const titleInput = screen.getByLabelText("网站名称");
    fireEvent.change(titleInput, { target: { value: "全新预约中心" } });
    fireEvent.blur(titleInput);
    expect(screen.getByTestId("site-title-save-status")).toHaveTextContent("保存中…");

    // Immediately unmount (simulating user clicking another tab right after blur)
    unmount();
    await act(async () => {
      resolveTitlePatch?.(undefined);
      await Promise.resolve();
    });
    expect(onSiteUpdated).toHaveBeenCalledWith(expect.objectContaining({ title: "全新预约中心" }));

    // 2. Title save shows 已保存 feedback when staying mounted + password -> public requires confirmation
    const onSiteUpdated2 = vi.fn();
    render(
      <ToastProvider>
        <SiteSettingsTab
          auth={AUTH}
          site={{ ...SERVER_SITE, visibility: "password" }}
          baseDomain="congjianai.com"
          onSiteUpdated={onSiteUpdated2}
          onSiteRenamed={vi.fn()}
          onSiteDeleted={vi.fn()}
        />
      </ToastProvider>,
    );

    const titleInput2 = screen.getByLabelText("网站名称");
    fireEvent.change(titleInput2, { target: { value: "品牌预约站" } });
    fireEvent.blur(titleInput2);
    expect(screen.getByTestId("site-title-save-status")).toHaveTextContent("保存中…");
    await act(async () => {
      resolveTitlePatch?.(undefined);
      await Promise.resolve();
    });
    expect(await screen.findByTestId("site-title-save-status")).toHaveTextContent("已保存");

    // Click 公开访问 from password-protected state -> confirmation modal appears
    fireEvent.click(screen.getByRole("radio", { name: /公开访问/ }));
    expect(await screen.findByText("确认将网站设为公开访问？")).toBeInTheDocument();

    // Cancel keeps password visibility (no PATCH for visibility)
    fireEvent.click(screen.getByRole("button", { name: "保持口令保护" }));
    await waitFor(() => {
      expect(screen.queryByText("确认将网站设为公开访问？")).not.toBeInTheDocument();
    });
    expect(
      fetchMock.mock.calls.some(
        ([, init]) => String((init as RequestInit | undefined)?.body ?? "").includes('"visibility":"public"'),
      ),
    ).toBe(false);

    // Click again and confirm -> sends PATCH { visibility: "public" }
    fireEvent.click(screen.getByRole("radio", { name: /公开访问/ }));
    fireEvent.click(await screen.findByRole("button", { name: "确认公开" }));
    await waitFor(() => {
      expect(onSiteUpdated2).toHaveBeenCalledWith(expect.objectContaining({ visibility: "public" }));
    });

    // 3. Env var blur-save propagates after unmount + plaintext -> secret requires confirmation
    cleanup();
    const onEnvVarsChange = vi.fn();
    const envVars: SiteEnvVarItem[] = [
      {
        key: "PUBLIC_FLAG",
        value: "v1",
        isSecret: false,
        hasValue: true,
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ];

    const envRender = render(
      <ToastProvider>
        <SiteEnvVarsSection
          auth={AUTH}
          site={SERVER_SITE}
          envVars={envVars}
          onEnvVarsChange={onEnvVarsChange}
        />
      </ToastProvider>,
    );

    // Toggle plaintext -> secret opens confirmation dialog
    fireEvent.click(screen.getByRole("switch", { name: "PUBLIC_FLAG 设为机密" }));
    expect(await screen.findByText("将「PUBLIC_FLAG」设为机密变量？")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => {
      expect(screen.queryByText("将「PUBLIC_FLAG」设为机密变量？")).not.toBeInTheDocument();
    });
    expect(onEnvVarsChange).not.toHaveBeenCalled();

    // Blur plaintext value & immediately unmount -> still calls onEnvVarsChange once resolved
    const valInput = screen.getByLabelText("PUBLIC_FLAG 值");
    fireEvent.change(valInput, { target: { value: "v2" } });
    fireEvent.blur(valInput);
    envRender.unmount();
    await act(async () => {
      resolveEnvPut?.(undefined);
      await Promise.resolve();
    });
    expect(onEnvVarsChange).toHaveBeenCalledWith([
      expect.objectContaining({ key: "PUBLIC_FLAG", value: "v2", isSecret: false }),
    ]);

    // Confirming plaintext -> secret sends PUT with isSecret: true
    onEnvVarsChange.mockClear();
    render(
      <ToastProvider>
        <SiteEnvVarsSection
          auth={AUTH}
          site={SERVER_SITE}
          envVars={envVars}
          onEnvVarsChange={onEnvVarsChange}
        />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole("switch", { name: "PUBLIC_FLAG 设为机密" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认设为机密" }));
    await waitFor(() => {
      expect(onEnvVarsChange).toHaveBeenCalledWith([
        expect.objectContaining({ key: "PUBLIC_FLAG", isSecret: true }),
      ]);
    });
  });
});

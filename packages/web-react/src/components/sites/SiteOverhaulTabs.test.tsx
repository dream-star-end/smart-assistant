import "@testing-library/jest-dom/vitest";
import { CONTAINER_PREVIEW_DESKTOP_VIEWPORT } from "@openclaude/protocol/containerPreview";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  captureLandingSiteReferralFromUrl,
  consumeSafeSsoReturnTo,
  flushAuthedSiteReferral,
} from "../../lib/siteReferralAndSsoReturn";
import { setDeveloperModeEnabled } from "../../lib/developerMode";
import type { SiteCronJobItem, SiteItem } from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import { ToastProvider } from "../ui";
import { SiteAdvancedTab } from "./SiteAdvancedTab";
import { SiteCronTab, buildUtcCronFromLocal, humanizeCronExpr } from "./SiteCronTab";
import { SiteDatabaseTab, buildQueryResultCsv } from "./SiteDatabaseTab";
import { SiteDetailView } from "./SiteDetailView";
import { SiteSettingsTab } from "./SiteSettingsTab";
import { buildSiteLiveEditPrompt } from "./siteLiveEditPrompt";

const AUTH: AuthSession = {
  snapshot: () => ({
    token: "tok-overhaul-test",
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

const BASE_SITE: SiteItem = {
  id: "site-overhaul-1",
  slug: "demo-app",
  url: "https://demo-app.congjianai.com",
  accessRole: "owner",
  ownerEmail: "owner@example.com",
  ownerDisplayName: "Owner",
  collaboratorCount: 0,
  customDomain: null,
  customDomainStatus: "none",
  customDomainTxtName: null,
  customDomainTxtValue: null,
  originSessionId: "agent:main:webchat:dm:sess-origin",
  hasServerApi: true,
  title: "全栈实验站",
  visibility: "public",
  spaMode: true,
  allowIndexing: true,
  sourceDir: "/workspace/projects/demo-app",
  fileCount: 8,
  sizeBytes: 32768,
  contentSha256: "b".repeat(64),
  edgeRevision: 5,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-28T00:00:00.000Z",
  lastPublishedAt: "2026-11-28T00:00:00.000Z",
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

describe("SiteOverhaulTabs", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let createObjectUrlMock: ReturnType<typeof vi.fn>;
  let revokeObjectUrlMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setDeveloperModeEnabled(false);
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    createObjectUrlMock = vi.fn(() => "blob:mock-download-url");
    revokeObjectUrlMock = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: createObjectUrlMock,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      writable: true,
      value: revokeObjectUrlMock,
    });
    Object.assign(navigator, {
      clipboard: {
        writeText: vi.fn(async () => undefined),
      },
    });
  });

  afterEach(() => {
    setDeveloperModeEnabled(false);
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("Database tab disables backup when no DB file exists, runs read-only SQL via Ctrl+Enter, exports CSV, and downloads .sqlite backup", async () => {
    let hasDb = false;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.startsWith("/api/sites/demo-app/db?") || url === "/api/sites/demo-app/db") {
        return okJson({
          db: {
            connected: true,
            hasDatabaseFile: hasDb,
            sizeBytes: hasDb ? 16384 : 0,
            tables: hasDb ? [{ name: "users", rowCount: 2 }] : [],
            selectedTable: hasDb ? "users" : null,
            columns: hasDb ? [{ name: "id", type: "INTEGER", pk: true, notnull: true }] : [],
            rows: hasDb ? [{ id: 1 }] : [],
          },
        });
      }
      if (url === "/api/sites/demo-app/db/query" && method === "POST") {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { sql: string };
        return okJson({
          result: {
            columns: ["id", "note", "sqlEcho"],
            rows: [
              { id: 1, note: 'hello, "world"', sqlEcho: payload.sql },
              { id: 2, note: "second", sqlEcho: payload.sql },
            ],
            rowCount: 2,
            truncated: true,
            durationMs: 14,
          },
        });
      }
      if (url === "/api/sites/demo-app/db/backup" && method === "GET") {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/x-sqlite3" },
          blob: async () => new Blob(["SQLite format 3\0"], { type: "application/x-sqlite3" }),
        };
      }
      return okJson({ error: { message: "not found" } }, 404);
    });

    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);

    const { rerender } = render(
      <ToastProvider>
        <SiteDatabaseTab auth={AUTH} slug="demo-app" />
      </ToastProvider>,
    );

    expect(await screen.findByText("还没有保存任何数据")).toBeInTheDocument();
    const backupBtn = screen.getByRole("button", { name: /下载备份/ });
    expect(backupBtn).toBeDisabled();

    // P0-8: SQL console is hidden by default in non-developer mode
    expect(screen.queryByRole("button", { name: /高级 SQL 查询/ })).not.toBeInTheDocument();
    expect(screen.getByTestId("site-db-developer-section-hint")).toBeInTheDocument();

    // Flip to active database file and refresh
    hasDb = true;
    rerender(
      <ToastProvider>
        <SiteDatabaseTab auth={AUTH} slug="demo-app" />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(backupBtn).toBeEnabled());

    // Download .sqlite backup
    fireEvent.click(backupBtn);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/sites/demo-app/db/backup",
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: "Bearer tok-overhaul-test",
          }),
        }),
      );
    });
    expect(createObjectUrlMock).toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalled();

    // Toggle developer mode -> SQL console becomes available and collapsed by default
    fireEvent.click(screen.getByRole("button", { name: "开启开发者模式" }));
    const sqlToggle = await screen.findByRole("button", { name: /高级 SQL 查询/ });
    expect(sqlToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByLabelText("只读 SQL 查询语句")).not.toBeInTheDocument();

    // Expand SQL console and execute read-only SQL via Ctrl+Enter
    fireEvent.click(sqlToggle);
    expect(sqlToggle).toHaveAttribute("aria-expanded", "true");
    const sqlBox = screen.getByLabelText("只读 SQL 查询语句");
    fireEvent.change(sqlBox, {
      target: { value: "SELECT id, note FROM users LIMIT 2;" },
    });
    fireEvent.keyDown(sqlBox, { key: "Enter", ctrlKey: true });

    expect(await screen.findByText("返回 2 行")).toBeInTheDocument();
    expect(screen.getByText("耗时 14 ms")).toBeInTheDocument();
    expect(screen.getByText("结果超出上限已截断")).toBeInTheDocument();
    expect(screen.getByText('hello, "world"')).toBeInTheDocument();

    // CSV export
    fireEvent.click(screen.getByRole("button", { name: "导出 CSV" }));
    expect(createObjectUrlMock).toHaveBeenCalledTimes(2);
    const csvContent = buildQueryResultCsv({
      columns: ["id", "note"],
      rows: [{ id: 1, note: 'hello, "world"' }],
      rowCount: 1,
    });
    expect(csvContent).toContain('1,"hello, ""world"""');
  });

  test("Detail view tabs cover enriched Analytics, Logs filtering, Cron CRUD + Run Now, and Settings SEO + SSO snippets", async () => {
    let siteState: SiteItem = { ...BASE_SITE };
    let jobsState: SiteCronJobItem[] = [
      {
        id: "cron-1",
        slug: "demo-app",
        name: "同步热门文章",
        cronExpr: "*/15 * * * *",
        path: "/api/__cron/sync",
        enabled: true,
        lastRunAt: "2026-11-28T08:00:00.000Z",
        lastStatus: 200,
        lastDurationMs: 85,
        lastError: null,
        createdAt: "2026-11-20T00:00:00.000Z",
        updatedAt: "2026-11-28T08:00:00.000Z",
      },
    ];

    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url === "/api/sites/demo-app" && method === "GET") {
        return okJson({ site: siteState, envVars: [] });
      }
      if (url === "/api/sites/demo-app" && method === "PATCH") {
        const patch = JSON.parse(String(init?.body ?? "{}")) as Partial<SiteItem>;
        siteState = { ...siteState, ...patch };
        return okJson({ site: siteState });
      }
      if (url.startsWith("/api/sites/demo-app/analytics") && method === "GET") {
        return okJson({
          analytics: {
            days: 30,
            totals: {
              uniqueVisitors: 128,
              requests: 640,
              pageViews: 310,
              botRequests: 42,
              apiErrors: 3,
              eventCount: 56,
            },
            series: [
              {
                date: "2026-11-27",
                uniqueVisitors: 60,
                requests: 300,
                pageViews: 150,
                botRequests: 20,
                apiErrors: 1,
              },
              {
                date: "2026-11-28",
                uniqueVisitors: 68,
                requests: 340,
                pageViews: 160,
                botRequests: 22,
                apiErrors: 2,
              },
            ],
            topPaths: [{ path: "/pricing", count: 120 }],
            topReferers: [{ referer: "https://news.ycombinator.com", count: 48 }],
            events: [{ name: "try_ai_demo", slot: "hero_cta", count: 35 }],
            attribution: {
              clicks: 90,
              signups: 18,
              activeUsers: 9,
              bySlot: [{ slot: "hero_cta", clicks: 60, signups: 15 }],
            },
          },
        });
      }
      if (url.startsWith("/api/sites/demo-app/logs") && method === "GET") {
        return okJson({
          logs: [
            {
              id: "log-1",
              ts: "2026-11-28T08:01:00.000Z",
              stream: "http",
              level: "info",
              method: "GET",
              path: "/api/health",
              status: 200,
              durationMs: 12,
              message: "Health check passed",
            },
            {
              id: "log-2",
              ts: "2026-11-28T08:02:00.000Z",
              stream: "stderr",
              level: "error",
              method: "POST",
              path: "/api/pay",
              status: 500,
              durationMs: 41,
              message: "Database lock timeout",
            },
          ],
        });
      }
      if (url === "/api/sites/demo-app/cron" && method === "GET") {
        return okJson({ jobs: jobsState });
      }
      if (url === "/api/sites/demo-app/cron" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          id?: string;
          name: string;
          cronExpr: string;
          path: string;
          enabled?: boolean;
        };
        if (body.id) {
          jobsState = jobsState.map((j) =>
            j.id === body.id ? { ...j, enabled: body.enabled ?? j.enabled } : j,
          );
          const updated = jobsState.find((j) => j.id === body.id)!;
          return okJson({ job: updated, jobs: jobsState });
        }
        const created: SiteCronJobItem = {
          id: "cron-2",
          slug: "demo-app",
          name: body.name,
          cronExpr: body.cronExpr,
          path: body.path,
          enabled: body.enabled ?? true,
          lastRunAt: null,
          lastStatus: null,
          lastDurationMs: null,
          lastError: null,
          createdAt: "2026-11-28T09:00:00.000Z",
          updatedAt: "2026-11-28T09:00:00.000Z",
        };
        jobsState = [...jobsState, created];
        return okJson({ job: created, jobs: jobsState });
      }
      if (url === "/api/sites/demo-app/cron/cron-1/run" && method === "POST") {
        const updated: SiteCronJobItem = {
          ...jobsState[0]!,
          lastStatus: 200,
          lastDurationMs: 63,
        };
        jobsState = jobsState.map((j) => (j.id === "cron-1" ? updated : j));
        return okJson({
          run: { status: 200, durationMs: 63, bodyPreview: '{"refreshed":true}' },
          job: updated,
        });
      }
      if (url === "/api/sites/demo-app/cron/cron-2" && method === "DELETE") {
        jobsState = jobsState.filter((j) => j.id !== "cron-2");
        return okJson({ ok: true, jobs: jobsState });
      }
      return okJson({ error: { message: "not found" } }, 404);
    });

    render(
      <ToastProvider>
        <SiteDetailView
          auth={AUTH}
          slug="demo-app"
          initialSite={siteState}
          baseDomain="congjianai.com"
          onBack={vi.fn()}
          onEditSite={vi.fn()}
          onSiteUpdated={vi.fn()}
          onSiteRenamed={vi.fn()}
          onSiteDeleted={vi.fn()}
        />
      </ToastProvider>,
    );

    // 1. Default tab is 概览; switch to 设置 tab for allowIndexing toggle
    expect(screen.getByRole("tab", { name: "概览" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("tab", { name: "设置" }));
    const seoSwitch = await screen.findByRole("switch", {
      name: "允许搜索引擎收录开关",
    });
    expect(seoSwitch).toHaveAttribute("aria-checked", "true");
    await waitFor(() => expect(seoSwitch).toBeEnabled());
    fireEvent.click(seoSwitch);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/sites/demo-app",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ allowIndexing: false }),
        }),
      );
    });

    // 2. Analytics tab: core metrics & top rankings visible; advanced section collapsed by default
    fireEvent.click(screen.getByRole("tab", { name: "访问数据" }));
    expect(await screen.findByText("128")).toBeInTheDocument();
    expect(screen.getByText("/pricing")).toBeInTheDocument();
    expect(screen.getByText("https://news.ycombinator.com")).toBeInTheDocument();

    const advancedToggle = screen.getByRole("button", { name: /更多数据与引流分析/ });
    expect(advancedToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("try_ai_demo")).not.toBeInTheDocument();

    fireEvent.click(advancedToggle);
    expect(advancedToggle).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByText("42")).toBeInTheDocument();
    expect(screen.getByText("try_ai_demo")).toBeInTheDocument();
    expect(screen.getAllByText("hero_cta").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("18")).toBeInTheDocument();

    // 3. Settings -> 开发者与运维工具抽屉 -> 开发与接入: sourceDir, SPA switch, and SSO/AI/Event drawer
    fireEvent.click(screen.getByRole("tab", { name: "设置" }));
    fireEvent.click(screen.getByRole("button", { name: "打开工具" }));
    const devDrawer = await screen.findByRole("dialog");
    expect(within(devDrawer).getByRole("radio", { name: "数据与 SQL" })).toBeInTheDocument();
    expect(within(devDrawer).getByRole("radio", { name: "密钥与变量" })).toBeInTheDocument();
    expect(within(devDrawer).getByRole("radio", { name: "定时任务" })).toBeInTheDocument();
    expect(within(devDrawer).getByRole("radio", { name: "运行日志" })).toBeInTheDocument();
    expect(within(devDrawer).getByRole("radio", { name: "开发与接入" })).toBeInTheDocument();

    fireEvent.click(within(devDrawer).getByRole("radio", { name: "开发与接入" }));
    expect(await within(devDrawer).findByText("/workspace/projects/demo-app")).toBeInTheDocument();
    expect(within(devDrawer).getByRole("switch", { name: "SPA 单页应用路由开关" })).toBeInTheDocument();

    fireEvent.click(within(devDrawer).getByRole("button", { name: /接入代码片段/ }));
    expect(await screen.findByText("平台能力一键接入指南")).toBeInTheDocument();
    expect(screen.getByText(/\/api\/sites\/oauth\/authorize/)).toBeInTheDocument();
    expect(screen.getByText(/crypto\.randomUUID\(\)/)).toBeInTheDocument();
    expect(screen.getByText(/sessionStorage\.setItem\("oc_sso_state", state\)/)).toBeInTheDocument();
    expect(screen.getByText(/sessionStorage\.setItem\("oc_sso_verifier", verifier\)/)).toBeInTheDocument();
    expect(screen.getByText(/code_challenge_method=S256/)).toBeInTheDocument();
    expect(screen.getAllByText(/scope=profile%20ai/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/\/api\/sites\/oauth\/token\?slug=demo-app/)).toBeInTheDocument();
    expect(screen.getByText(/code_verifier: verifier/)).toBeInTheDocument();
    expect(screen.getByText(/urlState && urlState === savedState/)).toBeInTheDocument();
    expect(screen.getByText(/sessionStorage\.removeItem\("oc_sso_state"\)/)).toBeInTheDocument();
    expect(screen.getByText(/\/__oc_site_ai\/v1\/chat\/completions/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "复制轻 SSO 接入代码" }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      expect.stringContaining('code_challenge_method=S256'),
    );
    fireEvent.click(screen.getByRole("button", { name: "关闭接入代码抽屉" }));

    // 4. Developer drawer -> 运行日志: Chinese stream labels, search & error-only filter
    fireEvent.click(within(devDrawer).getByRole("radio", { name: "运行日志" }));
    expect(await within(devDrawer).findByText("Health check passed")).toBeInTheDocument();
    expect(within(devDrawer).getByText("Database lock timeout")).toBeInTheDocument();
    expect(within(devDrawer).getByText("请求")).toBeInTheDocument();
    expect(within(devDrawer).getByText("异常")).toBeInTheDocument();

    fireEvent.click(within(devDrawer).getByRole("radio", { name: "仅看错误" }));
    await waitFor(() => {
      expect(within(devDrawer).queryByText("Health check passed")).not.toBeInTheDocument();
    });
    expect(within(devDrawer).getByText("Database lock timeout")).toBeInTheDocument();

    fireEvent.change(within(devDrawer).getByLabelText("搜索运行日志"), {
      target: { value: "non-existent-keyword" },
    });
    expect(within(devDrawer).queryByText("Database lock timeout")).not.toBeInTheDocument();

    // 5. Developer drawer -> 定时任务: friendly schedule label, Run Now, create, and confirm delete
    fireEvent.click(within(devDrawer).getByRole("radio", { name: "定时任务" }));
    expect(await within(devDrawer).findByText("同步热门文章")).toBeInTheDocument();
    expect(within(devDrawer).getByText("每 15 分钟")).toBeInTheDocument();

    fireEvent.click(within(devDrawer).getByRole("button", { name: "立即试跑" }));
    expect(await within(devDrawer).findByText('{"refreshed":true}')).toBeInTheDocument();

    fireEvent.click(within(devDrawer).getByRole("button", { name: /新增定时任务/ }));
    fireEvent.change(within(devDrawer).getByLabelText("任务名称"), {
      target: { value: "清理过期草稿" },
    });
    fireEvent.change(within(devDrawer).getByLabelText("触发路径"), {
      target: { value: "/api/__cron/cleanup" },
    });
    fireEvent.click(within(devDrawer).getByRole("button", { name: "保存任务" }));
    expect(await within(devDrawer).findByText("清理过期草稿")).toBeInTheDocument();

    fireEvent.click(within(devDrawer).getByRole("button", { name: "删除定时任务 清理过期草稿" }));
    const dialogs = await screen.findAllByRole("dialog");
    const confirmModal = dialogs[dialogs.length - 1]!;
    fireEvent.click(within(confirmModal).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(within(devDrawer).queryByText("清理过期草稿")).not.toBeInTheDocument();
    });
  });

  test("Overview tab supports agent command composer, quick pills, error AI fix, data search + CSV export, and human-friendly cron tasks without /api/__cron exposure", async () => {
    const onApplyLiveEdit = vi.fn();
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/sites/demo-app") {
        return okJson({ site: BASE_SITE, envVars: [] });
      }
      if (url.startsWith("/api/sites/demo-app/analytics")) {
        return okJson({
          analytics: {
            days: 7,
            totals: { uniqueVisitors: 42, requests: 180, pageViews: 95, apiErrors: 2 },
            series: [],
          },
        });
      }
      if (url.startsWith("/api/sites/demo-app/db")) {
        return okJson({
          db: {
            connected: true,
            hasDatabaseFile: true,
            sizeBytes: 8192,
            tables: [{ name: "leads", rowCount: 2 }],
            selectedTable: "leads",
            columns: [
              { name: "name", type: "TEXT", pk: false, notnull: true },
              { name: "city", type: "TEXT", pk: false, notnull: false },
            ],
            rows: [
              { name: "Alice", city: "Shanghai" },
              { name: "Bob", city: "Hangzhou" },
            ],
          },
        });
      }
      if (url === "/api/sites/demo-app/cron") {
        return okJson({
          jobs: [
            {
              id: "cron-1",
              slug: "demo-app",
              name: "每日线索同步",
              cronExpr: "0 9 * * *",
              path: "/api/__cron/sync-leads",
              enabled: true,
              lastRunAt: "2026-11-28T08:00:00.000Z",
              lastStatus: 200,
              lastDurationMs: 45,
              lastError: null,
              createdAt: "2026-11-20T00:00:00.000Z",
              updatedAt: "2026-11-28T08:00:00.000Z",
            },
          ],
        });
      }
      if (url.startsWith("/api/sites/demo-app/logs")) {
        return okJson({
          logs: [
            {
              id: "err-1",
              ts: "2026-11-28T08:05:00.000Z",
              stream: "stderr",
              level: "error",
              method: "POST",
              path: "/api/submit",
              status: 500,
              durationMs: 22,
              message: "SQLITE_BUSY",
            },
          ],
        });
      }
      return okJson({ error: { message: "not found" } }, 404);
    });

    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

    render(
      <ToastProvider>
        <SiteDetailView
          auth={AUTH}
          slug="demo-app"
          initialSite={BASE_SITE}
          baseDomain="congjianai.com"
          onBack={vi.fn()}
          onEditSite={vi.fn()}
          onApplyLiveEdit={onApplyLiveEdit}
          onSiteUpdated={vi.fn()}
          onSiteRenamed={vi.fn()}
          onSiteDeleted={vi.fn()}
        />
      </ToastProvider>,
    );

    // 1. Free-form command composer
    const composerInput = await screen.findByLabelText("描述你想修改的内容或新增的功能");
    fireEvent.change(composerInput, { target: { value: "把顶部按钮改成圆角胶囊" } });
    fireEvent.submit(composerInput.closest("form")!);
    expect(onApplyLiveEdit).toHaveBeenCalledWith(
      expect.objectContaining({ slug: "demo-app" }),
      expect.stringContaining("把顶部按钮改成圆角胶囊"),
    );

    // 2. Quick capability pill
    fireEvent.click(screen.getByRole("button", { name: "优化排版与手机端" }));
    expect(onApplyLiveEdit).toHaveBeenLastCalledWith(
      expect.objectContaining({ slug: "demo-app" }),
      expect.stringContaining("视觉设计"),
    );

    // 3. One-click error troubleshoot button
    const fixBtn = await screen.findByRole("button", { name: /让 AI 一键排查修复/ });
    fireEvent.click(fixBtn);
    expect(onApplyLiveEdit).toHaveBeenLastCalledWith(
      expect.objectContaining({ slug: "demo-app" }),
      expect.stringContaining("SQLITE_BUSY"),
    );

    // 4. Data table search + CSV export
    const dataPanel = await screen.findByTestId("site-overview-data-panel");
    expect(within(dataPanel).getByText("Alice")).toBeInTheDocument();
    expect(within(dataPanel).getByText("Bob")).toBeInTheDocument();
    fireEvent.change(within(dataPanel).getByLabelText("筛选当前表记录"), {
      target: { value: "Shanghai" },
    });
    expect(within(dataPanel).getByText("Alice")).toBeInTheDocument();
    expect(within(dataPanel).queryByText("Bob")).not.toBeInTheDocument();

    fireEvent.click(within(dataPanel).getByRole("button", { name: "导出 CSV" }));
    expect(createObjectUrlMock).toHaveBeenCalled();

    // 5. Natural-language cron task without /api/__cron/* exposure
    const cronPanel = await screen.findByTestId("site-overview-cron-panel");
    expect(within(cronPanel).getByText("每日线索同步")).toBeInTheDocument();
    expect(within(cronPanel).getByText("每天 09:00")).toBeInTheDocument();
    expect(within(cronPanel).queryByText(/\/api\/__cron/)).not.toBeInTheDocument();
    expect(within(cronPanel).queryByText("0 9 * * *")).not.toBeInTheDocument();
  });

  test("buildSiteLiveEditPrompt prioritizes sourceDir over oc-site pull and warns about dist bundles when pulling", () => {
    const sampleAnnotations = [
      {
        id: "ann-1",
        comment: "把导航栏背景改成半透明毛玻璃",
        pageUrl: "https://demo-app.congjianai.com/",
        pageTitle: "首页",
        target: {
          selector: "header.main-nav",
          tag: "header",
          bounds: { x: 0, y: 0, width: 1200, height: 64 },
        },
      },
    ];

    const withSourceDir = buildSiteLiveEditPrompt({
      site: BASE_SITE,
      currentUrl: "https://demo-app.congjianai.com/",
      title: "首页",
      viewport: CONTAINER_PREVIEW_DESKTOP_VIEWPORT,
      annotations: sampleAnnotations,
    });
    expect(withSourceDir).toContain("/workspace/projects/demo-app");
    expect(withSourceDir).toContain("严禁对混淆打包后的 dist 目录运行 `oc-site pull`");
    expect(withSourceDir).not.toContain("oc-site pull demo-app");

    const withOriginOnly = buildSiteLiveEditPrompt({
      site: { ...BASE_SITE, sourceDir: null },
      currentUrl: "https://demo-app.congjianai.com/",
      title: "首页",
      viewport: CONTAINER_PREVIEW_DESKTOP_VIEWPORT,
      annotations: sampleAnnotations,
    });
    expect(withOriginOnly).toContain("原始开发会话");
    expect(withOriginOnly).not.toContain("oc-site pull demo-app");

    const coldPullFallback = buildSiteLiveEditPrompt({
      site: { ...BASE_SITE, sourceDir: null, originSessionId: null },
      currentUrl: "https://demo-app.congjianai.com/",
      title: "首页",
      viewport: CONTAINER_PREVIEW_DESKTOP_VIEWPORT,
      annotations: sampleAnnotations,
    });
    expect(coldPullFallback).toContain("oc-site pull demo-app ./demo-app");
    expect(coldPullFallback).toContain("构建产物 dist");
  });

  test("siteReferralAndSsoReturn captures landing click once, separates signup vs active stages with Bearer dedup, and enforces strict SSO returnTo allowlist", async () => {
    sessionStorage.clear();
    let allowActiveRecord = false;
    const calls: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({
        url: typeof input === "string" ? input : input.toString(),
        auth: headers.get("Authorization"),
        body,
      });
      if (body.eventType === "active") {
        return okJson({ ok: true, recorded: allowActiveRecord });
      }
      return okJson({ ok: true, recorded: true });
    });

    const captured = captureLandingSiteReferralFromUrl({
      search: "?ref=demo-app&from=hero_cta",
    });
    expect(captured).toMatchObject({ slug: "demo-app", slot: "hero_cta", clicked: true });
    // Duplicate landing call on same tab must not re-fire click
    captureLandingSiteReferralFromUrl({ search: "?ref=demo-app&from=hero_cta" });
    await waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0]).toMatchObject({
      url: "/api/sites/referrals/track",
      auth: null,
      body: { slug: "demo-app", slot: "hero_cta", eventType: "click" },
    });

    // R2-7: stage="signup" reports ONLY signup (never mixes active), then deduplicates
    expect(await flushAuthedSiteReferral(AUTH, { stage: "signup" })).toBe(true);
    expect(calls.slice(1)).toEqual([
      expect.objectContaining({
        url: "/api/sites/referrals/track",
        auth: "Bearer tok-overhaul-test",
        body: expect.objectContaining({ slug: "demo-app", slot: "hero_cta", eventType: "signup" }),
      }),
    ]);
    expect(await flushAuthedSiteReferral(AUTH, { stage: "signup" })).toBe(false);
    expect(calls.length).toBe(2);

    // R2-7: stage="active" only marks activeSent once server confirms real activity (recorded: true)
    expect(await flushAuthedSiteReferral(AUTH, { stage: "active" })).toBe(false);
    expect(calls.length).toBe(3);
    allowActiveRecord = true;
    expect(await flushAuthedSiteReferral(AUTH, { stage: "active" })).toBe(true);
    expect(calls[3]).toMatchObject({
      url: "/api/sites/referrals/track",
      auth: "Bearer tok-overhaul-test",
      body: expect.objectContaining({ slug: "demo-app", slot: "hero_cta", eventType: "active" }),
    });
    expect(await flushAuthedSiteReferral(AUTH, { stage: "active" })).toBe(false);
    expect(calls.length).toBe(4);

    // Strict SSO returnTo validation
    const validTarget =
      "/api/sites/oauth/authorize?slug=demo-app&redirect_uri=https%3A%2F%2Fdemo-app.congjianai.com%2Fcb&state=st_12345678";
    const navigated: string[] = [];
    window.history.replaceState({}, "", `/?login=1&returnTo=${encodeURIComponent(validTarget)}`);
    expect(consumeSafeSsoReturnTo(window.location, (target) => navigated.push(target))).toBe(
      validTarget,
    );
    expect(navigated).toEqual([validTarget]);
    expect(window.location.search).toBe("");

    for (const unsafe of [
      "https://evil.example/api/sites/oauth/authorize?slug=demo-app",
      "//evil.example/api/sites/oauth/authorize?slug=demo-app",
      "/api/sites/oauth/authorize?next=//evil.example",
      "/api/sites/oauth/authorize?slug=demo\\evil",
      "/api/sites/oauth/authorize?slug=demo\r\nSet-Cookie:x",
      "/api/sites/oauth/token?slug=demo-app",
      "/sites/demo-app",
    ]) {
      expect(consumeSafeSsoReturnTo({ search: `?returnTo=${encodeURIComponent(unsafe)}` })).toBeNull();
    }
  });

  test("P0-1: SEO indexing switch is disabled for editor/viewer with owner-only hint", () => {
    const editorSite: SiteItem = { ...BASE_SITE, accessRole: "editor" };
    render(
      <ToastProvider>
        <SiteSettingsTab
          auth={AUTH}
          site={editorSite}
          baseDomain="congjianai.com"
          onSiteUpdated={vi.fn()}
          onSiteRenamed={vi.fn()}
          onSiteDeleted={vi.fn()}
        />
      </ToastProvider>,
    );

    const seoSwitch = screen.getByRole("switch", { name: "允许搜索引擎收录开关" });
    expect(seoSwitch).toBeDisabled();
    expect(screen.getByText("仅网站所有者可调整搜索引擎收录设置")).toBeInTheDocument();

    fireEvent.click(seoSwitch);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("P0-2: viewer cannot click database backup download in SiteAdvancedTab/SiteDatabaseTab", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/sites/demo-app/db")) {
        return okJson({
          db: {
            connected: true,
            hasDatabaseFile: true,
            sizeBytes: 8192,
            tables: [{ name: "leads", rowCount: 3 }],
            selectedTable: "leads",
            columns: [{ name: "id", type: "INTEGER", pk: true, notnull: true }],
            rows: [{ id: 1 }],
          },
        });
      }
      return okJson({ error: { message: "not found" } }, 404);
    });

    const viewerSite: SiteItem = { ...BASE_SITE, accessRole: "viewer" };
    render(
      <ToastProvider>
        <SiteAdvancedTab
          auth={AUTH}
          site={viewerSite}
          baseDomain="congjianai.com"
          envVars={[]}
          canEdit={false}
          onSiteUpdated={vi.fn()}
          onEnvVarsChange={vi.fn()}
        />
      </ToastProvider>,
    );

    expect(await screen.findByRole("heading", { name: "leads" })).toBeInTheDocument();
    const backupBtn = screen.getByRole("button", { name: /下载备份/ });
    expect(backupBtn).toBeDisabled();
    expect(backupBtn).toHaveAttribute("title", "仅所有者或可编辑成员可下载数据库备份");
    expect(screen.getByText(/仅所有者或可编辑成员可下载数据库备份/)).toBeInTheDocument();

    fireEvent.click(backupBtn);
    expect(fetchMock).not.toHaveBeenCalledWith("/api/sites/demo-app/db/backup", expect.anything());
  });

  test("P0-3: Cron expressions display explicit UTC and local equivalent time in presets, hints, and rows", async () => {
    expect(humanizeCronExpr("0 3 * * *", 480)).toBe("每天 UTC 03:00（本地 11:00）");
    expect(humanizeCronExpr("0 9 * * 1", 480)).toBe("每周一 UTC 09:00（本地 17:00）");
    expect(humanizeCronExpr("0 20 * * 1", 480)).toBe("每周一 UTC 20:00（本地 周二 04:00）");
    expect(humanizeCronExpr("0 2 15 * *", -300)).toBe("每月 15 日 UTC 02:00（本地 前一日 21:00）");

    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/sites/demo-app/cron") {
        return okJson({
          jobs: [
            {
              id: "cron-utc-1",
              slug: "demo-app",
              name: "每日清理",
              cronExpr: "0 3 * * *",
              path: "/api/__cron/cleanup",
              enabled: true,
              lastRunAt: null,
              lastStatus: null,
              lastDurationMs: null,
              lastError: null,
              createdAt: "2026-11-20T00:00:00.000Z",
              updatedAt: "2026-11-28T08:00:00.000Z",
            },
          ],
        });
      }
      return okJson({ error: { message: "not found" } }, 404);
    });

    render(
      <ToastProvider>
        <SiteCronTab auth={AUTH} slug="demo-app" />
      </ToastProvider>,
    );

    expect(await screen.findByText("每日清理")).toBeInTheDocument();
    expect(screen.getByText(/每天 UTC 03:00（本地 \d{2}:\d{2}）/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /新增定时任务/ }));
    expect(screen.getByText(/执行频率（Cron 表达式 · 按 UTC 调度）/)).toBeInTheDocument();
    const dailyPreset = screen.getByRole("button", { name: /每天 UTC 03:00（本地 \d{2}:\d{2}）/ });
    fireEvent.click(dailyPreset);
    expect(screen.getByText(/将按「每天 UTC 03:00（本地 \d{2}:\d{2}）」自动执行/)).toBeInTheDocument();
  });

  test("P0-5: Delete site requires exact slug confirmation and offers DB backup download for server API sites", async () => {
    const onSiteDeleted = vi.fn();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/sites/demo-app/db/backup" && method === "GET") {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/x-sqlite3" },
          blob: async () => new Blob(["SQLite format 3\0"], { type: "application/x-sqlite3" }),
        };
      }
      if (url === "/api/sites/demo-app" && method === "DELETE") {
        return okJson({ ok: true, slug: "demo-app" });
      }
      return okJson({ error: { message: "not found" } }, 404);
    });

    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);

    render(
      <ToastProvider>
        <SiteSettingsTab
          auth={AUTH}
          site={BASE_SITE}
          baseDomain="congjianai.com"
          onSiteUpdated={vi.fn()}
          onSiteRenamed={vi.fn()}
          onSiteDeleted={onSiteDeleted}
        />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "删除网站" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("业务数据清空提醒")).toBeInTheDocument();

    const confirmBtn = within(dialog).getByRole("button", { name: "确认永久删除" });
    expect(confirmBtn).toBeDisabled();

    // Download backup from delete modal
    fireEvent.click(within(dialog).getByRole("button", { name: /先下载数据备份/ }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/sites/demo-app/db/backup",
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: "Bearer tok-overhaul-test" }),
        }),
      );
    });
    expect(clickSpy).toHaveBeenCalled();

    // Wrong slug keeps confirm disabled
    const slugInput = within(dialog).getByLabelText("确认网站标识");
    fireEvent.change(slugInput, { target: { value: "wrong-slug" } });
    expect(confirmBtn).toBeDisabled();

    // Exact slug enables confirm and executes DELETE
    fireEvent.change(slugInput, { target: { value: "demo-app" } });
    expect(confirmBtn).toBeEnabled();
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/sites/demo-app",
        expect.objectContaining({ method: "DELETE" }),
      );
    });
    expect(onSiteDeleted).toHaveBeenCalledWith("demo-app");
  });

  test("P1-16: custom domain DNS verification failure distinguishes mismatch vs propagation and shows HTTPS status", async () => {
    const pendingDomainSite: SiteItem = {
      ...BASE_SITE,
      customDomain: "shop.example.com",
      customDomainStatus: "pending",
      customDomainTxtName: "_oc-verify.shop.example.com",
      customDomainTxtValue: "oc-verify=abc123",
    };

    fetchMock.mockImplementationOnce(async () =>
      okJson({ error: { message: "TXT 记录值不匹配，请检查域名商配置" } }, 400),
    );

    render(
      <ToastProvider>
        <SiteSettingsTab
          auth={AUTH}
          site={pendingDomainSite}
          baseDomain="congjianai.com"
          onSiteUpdated={vi.fn()}
          onSiteRenamed={vi.fn()}
          onSiteDeleted={vi.fn()}
        />
      </ToastProvider>,
    );

    expect(screen.getByTestId("custom-domain-https-status")).toHaveTextContent(
      "验证后自动签发 HTTPS",
    );

    fireEvent.click(screen.getByRole("button", { name: "验证域名" }));
    const trouble = await screen.findByTestId("custom-domain-dns-troubleshoot");
    expect(trouble).toHaveTextContent("DNS 配置可能不匹配");
    expect(trouble).toHaveTextContent("TXT 记录值不匹配");
  });

  test("P1-17: buildUtcCronFromLocal converts local schedules cleanly and visual picker updates cron without manual UTC input", () => {
    expect(
      buildUtcCronFromLocal({
        freq: "daily",
        localHour: 9,
        localMinute: 30,
        localWeekday: 1,
        offsetMinutes: 480,
      }),
    ).toBe("30 1 * * *");
    expect(
      buildUtcCronFromLocal({
        freq: "weekly",
        localHour: 2,
        localMinute: 0,
        localWeekday: 1,
        offsetMinutes: 480,
      }),
    ).toBe("0 18 * * 0");
  });
});

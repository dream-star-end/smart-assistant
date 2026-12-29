import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { SiteItem } from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import { ToastProvider } from "../ui";
import { SITE_DB_RESTORE_MAX_BYTES } from "./SiteDbRestoreControl";
import { SiteOverviewTab } from "./SiteOverviewTab";

const AUTH: AuthSession = {
  snapshot: () => ({
    token: "tok-restore-test",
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
  id: "site-restore-1",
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

function okJson(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe("SiteOverviewTab SQLite backup restore UI", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let dbState: {
    rows: Array<Record<string, unknown>>;
    restoreCalls: Array<{ url: string; method: string; contentType: string | null }>;
    restoreFailMsg: string | null;
  };

  beforeEach(() => {
    dbState = {
      rows: [{ guest: "旧记录" }],
      restoreCalls: [],
      restoreFailMsg: null,
    };
    fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.startsWith("/api/sites/booking-app/analytics")) {
        return okJson({
          analytics: { days: 7, totals: { uniqueVisitors: 5, requests: 10, pageViews: 8 }, series: [] },
        });
      }
      if (url === "/api/sites/booking-app/db/restore" && method === "POST") {
        const hdrs = init?.headers as Record<string, string> | undefined;
        dbState.restoreCalls.push({
          url,
          method,
          contentType: hdrs?.["Content-Type"] ?? null,
        });
        if (dbState.restoreFailMsg) {
          return okJson({ error: { code: "INVALID_INPUT", message: dbState.restoreFailMsg } }, 400);
        }
        dbState.rows = [{ guest: "已恢复记录" }];
        return okJson({ ok: true, sizeBytes: 8192, pageCount: 2, tableCount: 1 });
      }
      if (url.startsWith("/api/sites/booking-app/db")) {
        return okJson({
          db: {
            connected: true,
            hasDatabaseFile: true,
            sizeBytes: 4096,
            tables: [{ name: "bookings", rowCount: dbState.rows.length }],
            selectedTable: "bookings",
            columns: [{ name: "guest", type: "TEXT", pk: false, notnull: true }],
            rows: dbState.rows,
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
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function renderOverview(canEdit = true) {
    return render(
      <ToastProvider>
        <SiteOverviewTab
          auth={AUTH}
          site={SERVER_SITE}
          baseDomain="congjianai.com"
          canEdit={canEdit}
          onAskAgent={vi.fn()}
          onOpenLiveEdit={vi.fn()}
          onNavigateTab={vi.fn()}
        />
      </ToastProvider>,
    );
  }

  test("renders 恢复备份 beside 下载备份 for editors, hides for viewers, validates extension & size", async () => {
    renderOverview(true);

    expect(await screen.findByRole("button", { name: /下载备份/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /恢复备份/ })).toBeInTheDocument();
    const fileInput = screen.getByTestId("site-db-restore-input") as HTMLInputElement;
    expect(fileInput.accept).toBe(".sqlite,.db");

    // 1. Invalid extension rejected without calling backend
    const badFile = new File(["hello"], "notes.txt", { type: "text/plain" });
    fireEvent.change(fileInput, { target: { files: [badFile] } });
    expect(await screen.findByText(/仅支持上传 \.sqlite 或 \.db/)).toBeInTheDocument();
    expect(dbState.restoreCalls).toHaveLength(0);

    // 2. Oversized file (> 256 MiB) rejected client-side
    const hugeFile = new File(["x"], "huge.sqlite", { type: "application/x-sqlite3" });
    Object.defineProperty(hugeFile, "size", { value: SITE_DB_RESTORE_MAX_BYTES + 1 });
    fireEvent.change(fileInput, { target: { files: [hugeFile] } });
    expect(await screen.findByText(/超出 256 MiB 大小限制/)).toBeInTheDocument();
    expect(dbState.restoreCalls).toHaveLength(0);

    // 3. Viewer (canEdit=false) does not see 恢复备份
    cleanup();
    renderOverview(false);
    expect(await screen.findByRole("button", { name: /下载备份/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /恢复备份/ })).not.toBeInTheDocument();
  });

  test("requires irreversible confirmation, uploads valid .sqlite backup, refreshes table, and surfaces server errors", async () => {
    renderOverview(true);
    expect(await screen.findByText("旧记录")).toBeInTheDocument();
    const fileInput = screen.getByTestId("site-db-restore-input") as HTMLInputElement;

    // Select valid .sqlite file -> opens confirmation modal; cancelling aborts upload
    const validFile = new File([new Uint8Array(128)], "backup.sqlite", {
      type: "application/x-sqlite3",
    });
    fireEvent.change(fileInput, { target: { files: [validFile] } });
    expect(await screen.findByText("确认覆盖恢复数据库？")).toBeInTheDocument();
    expect(screen.getByText(/此操作不可逆/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByText("确认覆盖恢复数据库？")).not.toBeInTheDocument());
    expect(dbState.restoreCalls).toHaveLength(0);

    // Confirming executes POST /api/sites/booking-app/db/restore and refreshes table data
    fireEvent.change(fileInput, { target: { files: [validFile] } });
    expect(await screen.findByText("确认覆盖恢复数据库？")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "确认覆盖恢复" }));

    await waitFor(() => expect(dbState.restoreCalls).toHaveLength(1));
    expect(dbState.restoreCalls[0]).toEqual({
      url: "/api/sites/booking-app/db/restore",
      method: "POST",
      contentType: "application/x-sqlite3",
    });
    expect(await screen.findByText(/数据库备份已恢复/)).toBeInTheDocument();
    expect(await screen.findByText("已恢复记录")).toBeInTheDocument();

    // Backend validation failure displays error toast
    dbState.restoreFailMsg = "文件头魔数校验失败";
    fireEvent.change(fileInput, { target: { files: [validFile] } });
    fireEvent.click(await screen.findByRole("button", { name: "确认覆盖恢复" }));
    expect(await screen.findByText(/文件头魔数校验失败/)).toBeInTheDocument();
  });

  test("P0-10: shows upload/restore progress bar, do-not-close hint, and beforeunload guard while restoring", async () => {
    let resolveRestore!: (val: ReturnType<typeof okJson>) => void;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/sites/booking-app/db/restore" && method === "POST") {
        return new Promise((resolve) => {
          resolveRestore = resolve;
        });
      }
      if (url.startsWith("/api/sites/booking-app/analytics")) {
        return okJson({
          analytics: { days: 7, totals: { uniqueVisitors: 5, requests: 10, pageViews: 8 }, series: [] },
        });
      }
      if (url.startsWith("/api/sites/booking-app/db")) {
        return okJson({
          db: {
            connected: true,
            hasDatabaseFile: true,
            sizeBytes: 4096,
            tables: [{ name: "bookings", rowCount: 1 }],
            selectedTable: "bookings",
            columns: [{ name: "guest", type: "TEXT", pk: false, notnull: true }],
            rows: [{ guest: "旧记录" }],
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

    renderOverview(true);
    expect(await screen.findByText("旧记录")).toBeInTheDocument();
    const fileInput = screen.getByTestId("site-db-restore-input") as HTMLInputElement;
    const validFile = new File([new Uint8Array(256)], "large-backup.sqlite", {
      type: "application/x-sqlite3",
    });

    fireEvent.change(fileInput, { target: { files: [validFile] } });
    fireEvent.click(await screen.findByRole("button", { name: "确认覆盖恢复" }));

    expect(await screen.findByTestId("site-db-restore-progress")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "数据库备份恢复进度" })).toBeInTheDocument();
    expect(screen.getByText(/恢复期间请勿关闭或刷新页面/)).toBeInTheDocument();

    // beforeunload guard active while restoring
    const unloadEv = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unloadEv);
    expect(unloadEv.defaultPrevented).toBe(true);

    resolveRestore(okJson({ ok: true, sizeBytes: 8192, pageCount: 2, tableCount: 1 }));
    await waitFor(() =>
      expect(screen.queryByTestId("site-db-restore-progress")).not.toBeInTheDocument(),
    );

    // beforeunload guard released once complete
    const unloadAfter = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unloadAfter);
    expect(unloadAfter.defaultPrevented).toBe(false);
  });
});

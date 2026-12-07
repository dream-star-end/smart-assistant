import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { SiteDeploymentItem, SiteItem } from "../../lib/sitesApi";
import type { AuthSession, SitesSummaryResponse } from "../../lib/types";
import { ToastProvider } from "../ui";
import { SiteDeploymentsSection } from "./SiteDeploymentsSection";
import { SiteDetailView } from "./SiteDetailView";
import { SiteLiveEditModal } from "./SiteLiveEditModal";
import { SitesWorkspaceView } from "./SitesWorkspaceView";

const AUTH: AuthSession = {
  snapshot: () => ({
    token: "tok-w2a-test",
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
  id: "site-w2a-1",
  slug: "studio-demo",
  url: "https://studio-demo.congjianai.com",
  accessRole: "owner",
  ownerEmail: "owner@example.com",
  ownerDisplayName: "Owner",
  collaboratorCount: 0,
  customDomain: null,
  customDomainStatus: "none",
  customDomainTxtName: null,
  customDomainTxtValue: null,
  originSessionId: "agent:main:webchat:dm:sess-1",
  hasServerApi: false,
  title: "超长品牌工作室展示站点名称测试",
  visibility: "public",
  spaMode: true,
  allowIndexing: true,
  fileCount: 6,
  sizeBytes: 18432,
  contentSha256: "a".repeat(64),
  edgeRevision: 3,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-28T00:00:00.000Z",
  lastPublishedAt: "2026-11-28T00:00:00.000Z",
};

const SAMPLE_DEPLOYMENTS: SiteDeploymentItem[] = [
  {
    revision: 3,
    contentSha256: "3".repeat(64),
    fileCount: 6,
    sizeBytes: 18432,
    hasServerApi: false,
    publishedAt: "2026-11-28T10:00:00.000Z",
    actorUserId: 1,
    actorLabel: "Owner",
    note: null,
    rollbackFromRevision: null,
    isCurrent: true,
    canRollback: false,
    rollbackBlockedReason: null,
  },
  {
    revision: 2,
    contentSha256: "2".repeat(64),
    fileCount: 5,
    sizeBytes: 15200,
    hasServerApi: false,
    publishedAt: "2026-11-28T09:00:00.000Z",
    actorUserId: 1,
    actorLabel: "Owner",
    note: null,
    rollbackFromRevision: null,
    isCurrent: false,
    canRollback: true,
    rollbackBlockedReason: null,
  },
  {
    revision: 1,
    contentSha256: "1".repeat(64),
    fileCount: 4,
    sizeBytes: 10240,
    hasServerApi: false,
    publishedAt: "2026-11-28T08:00:00.000Z",
    actorUserId: 1,
    actorLabel: "Owner",
    note: null,
    rollbackFromRevision: null,
    isCurrent: false,
    canRollback: true,
    rollbackBlockedReason: null,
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

describe("Sites Wave 2A: LiveEdit, Deployments Rollback, Current Chat Publish, Mobile Header", () => {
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

  test("1. LiveEdit defaults to annotation mode (comment), never auto-hides after 3s, and supports manual collapse/expand", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/sites/studio-demo/preview-session") {
        return okJson({
          preview: {
            bootstrapUrl: "https://studio-demo.congjianai.com/__oc_preview?boot=1",
            siteOrigin: "https://studio-demo.congjianai.com",
            siteUrl: "https://studio-demo.congjianai.com",
            expiresAt: "2026-12-31T00:00:00.000Z",
          },
        });
      }
      return okJson({ error: { message: "not found" } }, 404);
    });

    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(
      <ToastProvider>
        <SiteLiveEditModal
          open
          site={BASE_SITE}
          auth={AUTH}
          onClose={vi.fn()}
          onApplyPrompt={vi.fn()}
        />
      </ToastProvider>,
    );

    const modal = await screen.findByTestId("site-live-edit-modal");
    expect(modal).toHaveAttribute("data-mode", "comment");
    expect(modal).toHaveAttribute("data-controls-visible", "true");
    expect(
      screen.getByText("加载完成后，直接点按页面任意位置即可写下修改想法，交给 AI 处理"),
    ).toBeInTheDocument();

    // Simulate iframe preview.ready
    const iframe = await waitFor(() => {
      const el = document.querySelector("iframe");
      expect(el).not.toBeNull();
      return el as HTMLIFrameElement;
    });
    const postMessageSpy = vi.fn();
    Object.defineProperty(iframe, "contentWindow", {
      configurable: true,
      value: { postMessage: postMessageSpy },
    });

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://studio-demo.congjianai.com",
          source: iframe.contentWindow as Window,
          data: {
            source: "oc-site-preview-v1",
            type: "preview.ready",
            url: "https://studio-demo.congjianai.com/",
            title: BASE_SITE.title,
          },
        }),
      );
    });

    // Click-to-annotate overlay is immediately active without switching modes
    const overlay = await screen.findByRole("application", { name: "网页画面，点按选择要修改的元素" });
    expect(overlay).toBeInTheDocument();

    // Advance 5s (> old 3s auto-hide): toolbar stays visible in both comment and interact modes
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(modal).toHaveAttribute("data-controls-visible", "true");

    fireEvent.click(screen.getByRole("button", { name: "操作" }));
    expect(modal).toHaveAttribute("data-mode", "interact");
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(modal).toHaveAttribute("data-controls-visible", "true");

    // Manual collapse and reveal
    fireEvent.click(screen.getByRole("button", { name: "收起工具栏" }));
    expect(modal).toHaveAttribute("data-controls-visible", "false");
    const revealBtn = screen.getByTestId("site-live-edit-reveal-controls");
    fireEvent.click(revealBtn);
    expect(modal).toHaveAttribute("data-controls-visible", "true");

    // Switch back to annotation mode
    fireEvent.click(screen.getByRole("button", { name: "标注" }));
    expect(modal).toHaveAttribute("data-mode", "comment");
  });

  test("2. SiteDeploymentsSection lists snapshots, enforces secondary confirmation before rollback, and enforces role states", async () => {
    const onSiteUpdated = vi.fn();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/sites/studio-demo/deployments" && method === "GET") {
        return okJson({
          activeRevision: 3,
          currentRevision: 3,
          deployments: SAMPLE_DEPLOYMENTS,
        });
      }
      if (url === "/api/sites/studio-demo/deployments/rollback" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          revision: number;
          expectedRevision: number;
        };
        expect(body).toEqual({ revision: 1, expectedRevision: 3 });
        return okJson({
          site: { ...BASE_SITE, edgeRevision: 4, contentSha256: "1".repeat(64) },
          rolledBackFromRevision: 1,
          deployments: [
            {
              ...SAMPLE_DEPLOYMENTS[2],
              revision: 4,
              isCurrent: true,
              canRollback: false,
              rollbackFromRevision: 1,
            },
            { ...SAMPLE_DEPLOYMENTS[0], isCurrent: false, canRollback: true },
            SAMPLE_DEPLOYMENTS[1],
            SAMPLE_DEPLOYMENTS[2],
          ],
        });
      }
      return okJson({ error: { message: "not found" } }, 404);
    });

    render(
      <ToastProvider>
        <SiteDeploymentsSection
          auth={AUTH}
          site={BASE_SITE}
          canEdit
          onSiteUpdated={onSiteUpdated}
        />
      </ToastProvider>,
    );

    expect(await screen.findByTestId("site-deployments-list")).toBeInTheDocument();
    expect(within(screen.getByTestId("site-deployment-row-3")).getByText("当前线上")).toBeInTheDocument();
    expect(screen.queryByTestId("site-deployment-rollback-3")).not.toBeInTheDocument();

    // Clicking rollback opens confirmation modal first
    fireEvent.click(screen.getByTestId("site-deployment-rollback-1"));
    expect(await screen.findByText("恢复到历史版本 v1？")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/sites/studio-demo/deployments/rollback",
      expect.anything(),
    );

    // Confirm rollback
    fireEvent.click(screen.getByRole("button", { name: "确认恢复" }));
    await waitFor(() => {
      expect(onSiteUpdated).toHaveBeenCalledWith(expect.objectContaining({ edgeRevision: 4 }));
    });
    expect(await screen.findByText("回滚自 v1")).toBeInTheDocument();

    // Viewer mode hides rollback buttons
    cleanup();
    fetchMock.mockImplementation(async () =>
      okJson({
        activeRevision: 3,
        currentRevision: 3,
        deployments: SAMPLE_DEPLOYMENTS.map((d) => ({ ...d, canRollback: false })),
      }),
    );
    render(
      <ToastProvider>
        <SiteDeploymentsSection auth={AUTH} site={{ ...BASE_SITE, accessRole: "viewer" }} canEdit={false} />
      </ToastProvider>,
    );
    expect(await screen.findByTestId("site-deployments-list")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /恢复此版本/ })).not.toBeInTheDocument();
  });

  test("3. SitesWorkspaceView '发布当前工作区项目' reuses current chat via onSendToCurrentChat without calling onCreateInChat", async () => {
    const summary: SitesSummaryResponse = {
      enabled: true,
      baseDomain: "congjianai.com",
      maxPerUser: 20,
      maxSiteBytes: 25 * 1024 * 1024,
      sites: [BASE_SITE],
    };
    fetchMock.mockImplementation(async () => okJson(summary));

    const onCreateInChat = vi.fn();
    const onSendToCurrentChat = vi.fn();

    render(
      <ToastProvider>
        <SitesWorkspaceView
          auth={AUTH}
          activeSlug={null}
          onSelectSlug={vi.fn()}
          onCreateInChat={onCreateInChat}
          onSendToCurrentChat={onSendToCurrentChat}
          onEditSite={vi.fn()}
        />
      </ToastProvider>,
    );

    expect(await screen.findByText(BASE_SITE.title)).toBeInTheDocument();
    const newBtn = screen.getByRole("button", { name: /新建网站/ });
    fireEvent.pointerDown(newBtn, { button: 0, ctrlKey: false });
    fireEvent.click(newBtn);

    const publishItem = await screen.findByText("发布当前工作区项目");
    fireEvent.click(publishItem);

    expect(onSendToCurrentChat).toHaveBeenCalledTimes(1);
    expect(onSendToCurrentChat).toHaveBeenCalledWith(expect.stringContaining("当前工作区"));
    expect(onCreateInChat).not.toHaveBeenCalled();
  });

  test("4. SiteDetailView mobile 375px header preserves readable site title and compacts secondary text labels", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/sites/studio-demo") return okJson({ site: BASE_SITE, envVars: [] });
      if (url.startsWith("/api/sites/studio-demo/analytics")) {
        return okJson({
          analytics: { days: 7, totals: { uniqueVisitors: 0, requests: 0, pageViews: 0 }, series: [] },
        });
      }
      if (url === "/api/sites/studio-demo/deployments") {
        return okJson({ activeRevision: 3, currentRevision: 3, deployments: SAMPLE_DEPLOYMENTS });
      }
      return okJson({ error: { message: "not found" } }, 404);
    });

    render(
      <ToastProvider>
        <SiteDetailView
          auth={AUTH}
          slug="studio-demo"
          initialSite={BASE_SITE}
          baseDomain="congjianai.com"
          onBack={vi.fn()}
          onEditSite={vi.fn()}
          onSiteUpdated={vi.fn()}
          onSiteRenamed={vi.fn()}
          onSiteDeleted={vi.fn()}
          onOpenMobileNav={vi.fn()}
        />
      </ToastProvider>,
    );

    const headerLeft = await screen.findByTestId("site-detail-header-left");
    const headerTitle = screen.getByTestId("site-detail-header-title");
    expect(headerLeft.className).toContain("min-w-0");
    expect(headerLeft.className).toContain("flex-1");
    expect(headerTitle).toHaveTextContent(BASE_SITE.title);
    expect(headerTitle.className).toContain("truncate");
    expect(headerTitle.parentElement?.className).not.toContain("hidden");

    const actions = screen.getByTestId("site-detail-header-actions");
    const openLink = within(actions).getByRole("link", { name: "打开网站" });
    expect(within(openLink).getByText("打开网站").className).toContain("hidden");
    expect(within(openLink).getByText("打开网站").className).toContain("sm:inline");
    expect(within(actions).getByTestId("site-detail-header-live-edit").className).toContain("hidden");
    expect(within(actions).getByTestId("site-detail-header-live-edit").className).toContain("sm:inline-flex");
  });
});

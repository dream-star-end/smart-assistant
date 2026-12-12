import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  SITE_TEMPLATE_IFRAME_SANDBOX,
  SITE_TEMPLATES,
} from "../../lib/siteTemplates";
import type { AuthSession, SitesSummaryResponse, UserSiteItem } from "../../lib/types";
import { ToastProvider } from "../ui";
import { SitesWorkspaceView } from "./SitesWorkspaceView";

const AUTH: AuthSession = {
  snapshot: () => ({
    token: "tok-test",
    epoch: 1,
    user: {
      id: "1",
      email: "user@example.com",
      emailVerified: true,
      role: "user",
      displayName: "Tester",
      avatarUrl: null,
      credits: "100",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  }),
  getAccessGeneration: () => 1,
  subscribeAccessGeneration: () => () => {},
  beginIdentity: () => 1,
  commitToken: () => true,
  expire: () => true,
};

const SITE_PUBLIC: UserSiteItem = {
  id: "site-1",
  slug: "demo-app",
  url: "https://demo-app.congjianai.com",
  customDomain: null,
  customDomainStatus: "none",
  customDomainTxtName: null,
  customDomainTxtValue: null,
  originSessionId: "agent:main:webchat:dm:sess-origin",
  hasServerApi: true,
  title: "知行实验室",
  visibility: "public",
  spaMode: true,
  fileCount: 4,
  sizeBytes: 12040,
  contentSha256: "a".repeat(64),
  edgeRevision: 3,
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-21T00:00:00.000Z",
  lastPublishedAt: "2026-10-21T00:00:00.000Z",
};

const SITE_PRIVATE: UserSiteItem = {
  ...SITE_PUBLIC,
  id: "site-2",
  slug: "vip-notes",
  url: "https://vip-notes.congjianai.com",
  customDomain: "notes.example.com",
  customDomainStatus: "pending",
  customDomainTxtName: "_oc-site-verify.notes.example.com",
  customDomainTxtValue: "oc-site-verify=site-2.tok",
  title: "私人笔记站",
  visibility: "password",
  hasServerApi: false,
};

const SUMMARY: SitesSummaryResponse = {
  enabled: true,
  baseDomain: "congjianai.com",
  maxPerUser: 20,
  maxSiteBytes: 25 * 1024 * 1024,
  sites: [SITE_PUBLIC, SITE_PRIVATE],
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

describe("SitesWorkspaceView", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    Object.assign(navigator, {
      clipboard: {
        writeText: vi.fn(async () => undefined),
      },
    });
    fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/sites" && method === "GET") return okJson(SUMMARY);
      if (url === "/api/sites/vip-notes" && method === "GET") {
        return okJson({ site: SITE_PRIVATE, envVars: [] });
      }
      if (url === "/api/sites/vip-notes/verify-domain" && method === "POST") {
        return okJson({ site: { ...SITE_PRIVATE, customDomainStatus: "verified" } });
      }
      if ((url === "/api/sites/demo-app" || url === "/api/sites/demo-app-v2") && method === "GET") {
        const isV2 = url.endsWith("demo-app-v2");
        return okJson({
          site: isV2
            ? { ...SITE_PUBLIC, slug: "demo-app-v2", url: "https://demo-app-v2.congjianai.com" }
            : SITE_PUBLIC,
          envVars: [
            {
              key: "AI_ENABLED",
              value: "true",
              isSecret: false,
              hasValue: true,
              updatedAt: "2026-10-21T00:00:00.000Z",
            },
            {
              key: "DEEPSEEK_API_KEY",
              value: null,
              isSecret: true,
              hasValue: true,
              updatedAt: "2026-10-21T00:00:00.000Z",
            },
          ],
        });
      }
      if (url === "/api/sites/demo-app/env" && method === "PUT") {
        return okJson({
          envVar: {
            key: "DEEPSEEK_API_KEY",
            value: null,
            isSecret: true,
            hasValue: true,
            updatedAt: "2026-10-21T01:00:00.000Z",
          },
          envVars: [
            {
              key: "AI_ENABLED",
              value: "true",
              isSecret: false,
              hasValue: true,
              updatedAt: "2026-10-21T00:00:00.000Z",
            },
            {
              key: "DEEPSEEK_API_KEY",
              value: null,
              isSecret: true,
              hasValue: true,
              updatedAt: "2026-10-21T01:00:00.000Z",
            },
          ],
        });
      }
      if (url === "/api/sites/demo-app" && method === "PATCH") {
        const patch = JSON.parse(String(init?.body ?? "{}")) as Partial<UserSiteItem>;
        return okJson({ site: { ...SITE_PUBLIC, ...patch } });
      }
      if (url === "/api/sites/demo-app/rename" && method === "POST") {
        return okJson({
          site: { ...SITE_PUBLIC, slug: "demo-app-v2", url: "https://demo-app-v2.congjianai.com" },
        });
      }
      if (
        (url.startsWith("/api/sites/demo-app/analytics") ||
          url.startsWith("/api/sites/demo-app-v2/analytics")) &&
        method === "GET"
      ) {
        const is7 = url.includes("days=7");
        return okJson({
          analytics: {
            days: is7 ? 7 : 30,
            totals: { uniqueVisitors: is7 ? 3 : 6, requests: is7 ? 15 : 33, pageViews: is7 ? 5 : 12 },
            series: [
              { date: "2026-10-20", uniqueVisitors: 2, requests: 8, pageViews: 3 },
              { date: "2026-10-21", uniqueVisitors: 1, requests: 7, pageViews: 2 },
            ],
          },
        });
      }
      if (
        (url.startsWith("/api/sites/demo-app/db") ||
          url.startsWith("/api/sites/demo-app-v2/db")) &&
        method === "GET"
      ) {
        const wantsNotes = url.includes("table=notes");
        return okJson({
          db: {
            connected: true,
            hasDatabaseFile: true,
            sizeBytes: 12288,
            tables: [
              { name: "ai_requests", rowCount: 2 },
              { name: "notes", rowCount: 1 },
            ],
            selectedTable: wantsNotes ? "notes" : "ai_requests",
            columns: wantsNotes
              ? [{ name: "title", type: "TEXT", pk: false, notnull: true }]
              : [{ name: "id", type: "TEXT", pk: true, notnull: true }],
            rows: wantsNotes ? [{ title: "First note" }] : [{ id: "req-1" }],
          },
        });
      }
      return okJson({ error: { message: "not found" } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function renderWorkspace(overrides: Partial<Parameters<typeof SitesWorkspaceView>[0]> = {}) {
    return render(
      <ToastProvider>
        <SitesWorkspaceView
          auth={AUTH}
          activeSlug={null}
          onSelectSlug={vi.fn()}
          onCreateInChat={vi.fn()}
          onEditSite={vi.fn()}
          {...overrides}
        />
      </ToastProvider>,
    );
  }

  test("renders list/grid, filters by visibility & search, and selects a site", async () => {
    const onSelectSlug = vi.fn();
    renderWorkspace({ onSelectSlug });

    expect(await screen.findByText("知行实验室")).toBeInTheDocument();
    expect(screen.getByText("私人笔记站")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "口令保护" }));
    expect(screen.queryByText("知行实验室")).not.toBeInTheDocument();
    expect(screen.getByText("私人笔记站")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "全部" }));
    fireEvent.change(screen.getByPlaceholderText("搜索网站…"), { target: { value: "demo" } });
    expect(screen.getByText("知行实验室")).toBeInTheDocument();
    expect(screen.queryByText("私人笔记站")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "网格视图" }));
    fireEvent.click(screen.getByText("知行实验室"));
    expect(onSelectSlug).toHaveBeenCalledWith("demo-app");
  });

  test("detail view covers 4 tabs (default 概览, no 高级), overview copy link, inline visibility, developer drawer env vars & DB tables, slug rename, and analytics", async () => {
    const onSelectSlug = vi.fn();
    const onEditSite = vi.fn();
    function StatefulHost() {
      const [slug, setSlug] = useState<string | null>("demo-app");
      return (
        <ToastProvider>
          <SitesWorkspaceView
            auth={AUTH}
            activeSlug={slug}
            onSelectSlug={(next) => {
              onSelectSlug(next);
              setSlug(next);
            }}
            onCreateInChat={vi.fn()}
            onEditSite={onEditSite}
          />
        </ToastProvider>
      );
    }
    render(<StatefulHost />);

    expect(await screen.findByRole("heading", { name: "知行实验室" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "网站" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "打开网站" })).toBeInTheDocument();
    expect(screen.getByTestId("site-detail-header-live-edit")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("site-detail-hero-chat-edit"));
    expect(onEditSite).toHaveBeenCalledWith(expect.objectContaining({ slug: "demo-app" }));

    // Hero one-click copy link
    fireEvent.click(screen.getByRole("button", { name: "复制链接" }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("https://demo-app.congjianai.com");
    expect(await screen.findByRole("button", { name: "已复制" })).toBeInTheDocument();

    // 4 main tabs (default 概览, no top-level 高级 tab)
    const overviewTab = screen.getByRole("tab", { name: "概览" });
    expect(overviewTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "访问数据" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "协作者" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "设置" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "高级" })).not.toBeInTheDocument();

    // Inline visibility switching on Settings tab (公开访问 / 口令保护 / 暂不公开)
    fireEvent.click(screen.getByRole("tab", { name: "设置" }));
    fireEvent.click(screen.getByRole("radio", { name: /口令保护/ }));
    expect(screen.getByLabelText("访问口令")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: /暂不公开/ }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/sites/demo-app",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ visibility: "disabled" }),
        }),
      );
    });
    const publicRadio = screen.getByRole("radio", { name: /公开访问/ });
    await waitFor(() => expect(publicRadio).toBeEnabled());
    fireEvent.click(publicRadio);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/sites/demo-app",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ visibility: "public" }),
        }),
      );
    });

    // Rename slug via 修改网址 modal on Settings tab
    fireEvent.click(screen.getByRole("button", { name: "修改网址" }));
    const renameDialog = await screen.findByRole("dialog");
    fireEvent.change(within(renameDialog).getByPlaceholderText("my-awesome-site"), {
      target: { value: "demo-app-v2" },
    });
    fireEvent.click(within(renameDialog).getByRole("button", { name: "确认修改" }));
    await waitFor(() => {
      expect(onSelectSlug).toHaveBeenCalledWith("demo-app-v2");
    });

    // Slug rename resets detail view to 概览; switch back to 设置 to open developer drawer
    fireEvent.click(screen.getByRole("tab", { name: "设置" }));
    fireEvent.click(screen.getByRole("button", { name: "打开工具" }));
    const drawer = await screen.findByRole("dialog");
    fireEvent.click(within(drawer).getByRole("radio", { name: "密钥与变量" }));
    expect(within(drawer).getByDisplayValue("DEEPSEEK_API_KEY")).toBeInTheDocument();
    expect(within(drawer).getByDisplayValue("true")).toBeInTheDocument();
    fireEvent.click(within(drawer).getByRole("button", { name: "替换密钥" }));
    fireEvent.change(within(drawer).getByLabelText("DEEPSEEK_API_KEY 新密钥"), {
      target: { value: "sk-new-key-123" },
    });
    fireEvent.click(within(drawer).getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/sites/demo-app-v2/env",
        expect.objectContaining({ method: "PUT" }),
      );
    });

    // Developer drawer -> 数据与 SQL + table switching
    fireEvent.click(within(drawer).getByRole("radio", { name: "数据与 SQL" }));
    expect(await within(drawer).findByText("req-1")).toBeInTheDocument();
    fireEvent.click(within(drawer).getByRole("button", { name: /notes/ }));
    expect(await within(drawer).findByText("First note")).toBeInTheDocument();
    fireEvent.keyDown(drawer, { key: "Escape" });

    // Analytics tab + 7-day toggle
    fireEvent.click(screen.getByRole("tab", { name: "访问数据" }));
    expect(await screen.findByText("33")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "7 天" }));
    expect(await screen.findByText("15")).toBeInTheDocument();
  });

  test("switching activeSlug unmounts drafts/modals cleanly (P1 #17) and triggers custom domain DNS verify + AI DNS guide", async () => {
    const onApplyLiveEdit = vi.fn();
    function SwitchHost() {
      const [slug, setSlug] = useState<string | null>("demo-app");
      return (
        <ToastProvider>
          <button type="button" onClick={() => setSlug("vip-notes")}>
            switch-to-vip
          </button>
          <SitesWorkspaceView
            auth={AUTH}
            activeSlug={slug}
            onSelectSlug={setSlug}
            onCreateInChat={vi.fn()}
            onEditSite={vi.fn()}
            onApplyLiveEdit={onApplyLiveEdit}
          />
        </ToastProvider>
      );
    }
    render(<SwitchHost />);
    expect(await screen.findByRole("heading", { name: "知行实验室" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "设置" }));
    fireEvent.click(screen.getByRole("button", { name: "打开工具" }));
    const drawer = await screen.findByRole("dialog");
    fireEvent.click(within(drawer).getByRole("radio", { name: "密钥与变量" }));
    fireEvent.click(within(drawer).getByRole("button", { name: "添加变量" }));
    fireEvent.change(within(drawer).getByLabelText("新环境变量名"), { target: { value: "LEAK_KEY" } });
    fireEvent.change(within(drawer).getByLabelText("新环境变量值"), { target: { value: "secret-a" } });

    fireEvent.click(screen.getByRole("button", { name: "switch-to-vip", hidden: true }));
    expect(await screen.findByRole("heading", { name: "私人笔记站" })).toBeInTheDocument();
    expect(screen.queryByLabelText("新环境变量名")).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue("LEAK_KEY")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "设置" }));
    expect(screen.getByText("待验证")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /让 AI 一步步教我配 DNS/ }));
    expect(onApplyLiveEdit).toHaveBeenCalledWith(
      expect.objectContaining({ slug: "vip-notes" }),
      expect.stringContaining("notes.example.com"),
    );

    const verifyBtn = screen.getByRole("button", { name: "验证域名" });
    await waitFor(() => expect(verifyBtn).toBeEnabled());
    fireEvent.click(verifyBtn);
    expect(await screen.findByText("已启用")).toBeInTheDocument();
  });

  test("supports shared-with-me filter, Share tab (email + invite links), and Live Edit modal annotations", async () => {
    const sharedSite: UserSiteItem = {
      ...SITE_PUBLIC,
      id: "site-3",
      slug: "shared-portal",
      url: "https://shared-portal.congjianai.com",
      title: "团队协作站",
      accessRole: "editor",
      ownerEmail: "boss@example.com",
      ownerDisplayName: "Boss",
      collaboratorCount: 1,
    };
    const collaborators = [
      {
        userId: 2,
        email: "dev@example.com",
        displayName: "Dev",
        role: "editor" as const,
        createdAt: "2026-11-01T00:00:00.000Z",
        updatedAt: "2026-11-01T00:00:00.000Z",
      },
    ];
    let invites: Array<{
      id: string;
      role: "editor" | "viewer";
      maxUses: number | null;
      useCount: number;
      expiresAt: string | null;
      createdAt: string;
    }> = [];

    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/sites" && method === "GET") {
        return okJson({ ...SUMMARY, sites: [SITE_PUBLIC, sharedSite] });
      }
      if (url === "/api/sites/demo-app" && method === "GET") {
        return okJson({ site: SITE_PUBLIC, envVars: [] });
      }
      if (url === "/api/sites/demo-app/sharing" && method === "GET") {
        return okJson({ site: SITE_PUBLIC, collaborators, invites });
      }
      if (url === "/api/sites/demo-app/collaborators" && method === "POST") {
        const added = {
          userId: 3,
          email: "newbie@example.com",
          displayName: "Newbie",
          role: "editor" as const,
          createdAt: "2026-11-19T00:00:00.000Z",
          updatedAt: "2026-11-19T00:00:00.000Z",
        };
        collaborators.push(added);
        return okJson({ collaborator: added, collaborators: [...collaborators] });
      }
      if (url === "/api/sites/demo-app/invites" && method === "POST") {
        const created = {
          id: "inv-1",
          role: "editor" as const,
          maxUses: null,
          useCount: 0,
          expiresAt: "2026-11-26T00:00:00.000Z",
          createdAt: "2026-11-19T00:00:00.000Z",
        };
        invites = [created];
        return okJson({ invite: created, token: "invite-token-xyz-123456", invites });
      }
      if (url === "/api/sites/demo-app/invites/inv-1" && method === "DELETE") {
        invites = [];
        return okJson({ ok: true, invites });
      }
      if (url === "/api/sites/demo-app/preview-session" && method === "POST") {
        return okJson({
          preview: {
            bootstrapUrl: "https://demo-app.congjianai.com/__oc_site_preview_bootstrap?code=abc",
            siteOrigin: "https://demo-app.congjianai.com",
            siteUrl: "https://demo-app.congjianai.com",
            expiresAt: "2026-11-19T13:30:00.000Z",
          },
        });
      }
      return okJson({ error: { message: "not found" } }, 404);
    });

    const onApplyLiveEdit = vi.fn();
    function Host() {
      const [slug, setSlug] = useState<string | null>(null);
      return (
        <ToastProvider>
          <SitesWorkspaceView
            auth={AUTH}
            activeSlug={slug}
            onSelectSlug={setSlug}
            onCreateInChat={vi.fn()}
            onEditSite={vi.fn()}
            onApplyLiveEdit={onApplyLiveEdit}
          />
        </ToastProvider>
      );
    }
    render(<Host />);

    // Shared-with-me filter shows only shared sites
    expect(await screen.findByText("团队协作站")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /共享给我/ }));
    expect(screen.getByText("团队协作站")).toBeInTheDocument();
    expect(screen.queryByText("知行实验室")).not.toBeInTheDocument();

    // Open owned site -> Share tab -> add collaborator + create/revoke invite link
    fireEvent.click(screen.getByRole("button", { name: "全部" }));
    fireEvent.click(screen.getByText("知行实验室"));
    expect(await screen.findByRole("heading", { name: "知行实验室" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "协作者" }));
    expect(await screen.findByText("dev@example.com")).toBeInTheDocument();
    expect(screen.getAllByText("可编辑").length).toBeGreaterThanOrEqual(1);

    // 协作者 tab不再展示 CLI 命令
    expect(screen.queryByRole("button", { name: /开发者终端命令/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/oc-site pull demo-app/)).not.toBeInTheDocument();

    // 可展开自定义权限与有效期
    const customRulesToggle = screen.getByRole("button", { name: /自定义权限与有效期/ });
    expect(customRulesToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(customRulesToggle);
    expect(customRulesToggle).toHaveAttribute("aria-expanded", "true");

    fireEvent.change(screen.getByLabelText("协作者邮箱"), {
      target: { value: "newbie@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "添加协作者" }));
    expect(await screen.findByText("newbie@example.com")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "生成邀请链接" }));
    const linkInput = (await screen.findByLabelText("生成的邀请链接")) as HTMLInputElement;
    expect(linkInput.value).toContain("siteInvite=invite-token-xyz-123456");

    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/sites/demo-app/invites/inv-1",
        expect.objectContaining({ method: "DELETE" }),
      );
    });

    // Open Live Edit modal -> simulate iframe ready & element selection -> add comment -> apply to chat!
    fireEvent.click(screen.getByTestId("site-detail-header-live-edit"));
    const iframe = (await screen.findByTitle("站点实时编辑预览：知行实验室")) as HTMLIFrameElement;

    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "https://demo-app.congjianai.com",
        source: iframe.contentWindow,
        data: {
          source: "oc-site-preview-v1",
          type: "preview.ready",
          url: "https://demo-app.congjianai.com/",
          title: "知行实验室首页",
        },
      }),
    );

    // Default mode is annotation ("标注"), so click-to-select overlay is immediately active on preview.ready
    expect(
      await screen.findByRole("application", { name: "网页画面，点按选择要修改的元素" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "标注" })).toHaveAttribute("aria-pressed", "true");

    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "https://demo-app.congjianai.com",
        source: iframe.contentWindow,
        data: {
          source: "oc-site-preview-v1",
          type: "preview.selection",
          target: {
            selector: "#hero-title",
            tag: "h1",
            text: "欢迎来到知行实验室",
            bounds: { x: 40, y: 80, width: 320, height: 48 },
          },
        },
      }),
    );

    expect(await screen.findByText("欢迎来到知行实验室")).toBeInTheDocument();
    expect(screen.getByText("标题")).toBeInTheDocument();
    fireEvent.change(await screen.findByLabelText("描述网页修改"), {
      target: { value: "把标题改成更醒目的渐变色" },
    });
    fireEvent.click(screen.getByRole("button", { name: "添加评论" }));
    fireEvent.click(screen.getByRole("button", { name: "直接发送给 AI 修改" }));

    expect(onApplyLiveEdit).toHaveBeenCalledWith(
      expect.objectContaining({ slug: "demo-app" }),
      expect.stringContaining("#hero-title"),
      { autoSend: true },
    );
    expect(onApplyLiveEdit.mock.calls[0]?.[1]).toContain("把标题改成更醒目的渐变色");
  });

  test("allows editor collaborator to toggle SPA mode independently while hiding owner-only settings", async () => {
    const editorSite: UserSiteItem = {
      ...SITE_PUBLIC,
      id: "site-editor-1",
      slug: "team-app",
      url: "https://team-app.congjianai.com",
      title: "协作站点",
      spaMode: true,
      accessRole: "editor",
      ownerEmail: "owner@example.com",
      ownerDisplayName: "Owner",
      collaboratorCount: 1,
    };
    let currentSite = editorSite;

    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/sites" && method === "GET") {
        return okJson({ ...SUMMARY, sites: [currentSite] });
      }
      if (url === "/api/sites/team-app" && method === "GET") {
        return okJson({ site: currentSite, envVars: [] });
      }
      if (url === "/api/sites/team-app" && method === "PATCH") {
        const patch = JSON.parse(String(init?.body ?? "{}")) as Partial<UserSiteItem>;
        currentSite = { ...currentSite, ...patch };
        return okJson({ site: currentSite });
      }
      return okJson({ error: { message: "not found" } }, 404);
    });

    render(
      <ToastProvider>
        <SitesWorkspaceView
          auth={AUTH}
          activeSlug="team-app"
          onSelectSlug={vi.fn()}
          onCreateInChat={vi.fn()}
          onEditSite={vi.fn()}
        />
      </ToastProvider>,
    );

    expect(await screen.findByRole("heading", { name: "协作站点" })).toBeInTheDocument();
    // Back button uses unified "网站" terminology and thumb mounts zero iframes
    expect(screen.getByRole("button", { name: "网站" })).toBeInTheDocument();
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    // Owner-only controls must be hidden for editor
    expect(screen.queryByRole("button", { name: "删除网站" })).not.toBeInTheDocument();

    // 设置 -> 开发者与运维工具抽屉 -> 密钥与变量 hides owner-only add env button
    fireEvent.click(screen.getByRole("tab", { name: "设置" }));
    fireEvent.click(screen.getByRole("button", { name: "打开工具" }));
    const drawer = await screen.findByRole("dialog");
    fireEvent.click(within(drawer).getByRole("radio", { name: "密钥与变量" }));
    expect(within(drawer).queryByRole("button", { name: "添加变量" })).not.toBeInTheDocument();

    // Editor can switch to 开发与接入 and toggle SPA mode independently
    fireEvent.click(within(drawer).getByRole("radio", { name: "开发与接入" }));
    const spaSwitch = within(drawer).getByRole("switch", { name: "SPA 单页应用路由开关" });
    expect(spaSwitch).not.toBeDisabled();
    fireEvent.click(spaSwitch);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/sites/team-app",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ spaMode: false }),
        }),
      );
    });
  });

  test("defaults to grid gallery with Manus-style create composer, quick prompt pills, structured preview thumbs, quick actions, and 9 real-cover template cards", async () => {
    const onCreateInChat = vi.fn();
    const onSelectSlug = vi.fn();
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    Object.assign(navigator, {
      clipboard: {
        writeText: vi.fn(async () => undefined),
      },
    });

    renderWorkspace({ onCreateInChat, onSelectSlug });

    // Default view is grid with zero iframes
    expect(await screen.findByTestId("sites-grid-view")).toBeInTheDocument();
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "网格视图" })).toHaveAttribute("aria-pressed", "true");

    // Compact Manus-style create composer when sites exist + submit + quick prompt pill
    expect(screen.getByRole("heading", { level: 1, name: "网站" })).toBeInTheDocument();
    const composer = screen.getByTestId("sites-create-composer");
    expect(composer).toHaveAttribute("data-mode", "compact");

    const composerInput = within(composer).getByPlaceholderText(
      /描述你想做的网站/,
    );
    fireEvent.change(composerInput, { target: { value: "帮我做一个极简播客官网" } });
    fireEvent.submit(composerInput.closest("form")!);
    expect(onCreateInChat).toHaveBeenCalledWith(expect.stringContaining("帮我做一个极简播客官网"));

    fireEvent.click(screen.getByTestId("site-quick-prompt-portfolio"));
    expect(onCreateInChat).toHaveBeenCalledWith(expect.stringContaining("个人作品集"));

    // Structured preview thumb & quick actions (visit / copy / manage)
    const cards = screen.getAllByTestId("site-grid-card");
    expect(cards).toHaveLength(2);
    expect(within(cards[0]!).getByTestId("site-preview-thumb")).toHaveAttribute(
      "data-site-kind",
      "fullstack",
    );
    fireEvent.click(within(cards[0]!).getByRole("button", { name: "访问网站" }));
    expect(openSpy).toHaveBeenCalledWith(
      "https://demo-app.congjianai.com",
      "_blank",
      "noopener,noreferrer",
    );
    expect(onSelectSlug).not.toHaveBeenCalled();

    fireEvent.click(within(cards[0]!).getByRole("button", { name: "复制链接" }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("https://demo-app.congjianai.com");

    fireEvent.click(within(cards[0]!).getByRole("button", { name: "管理" }));
    expect(onSelectSlug).toHaveBeenCalledWith("demo-app");

    // Switch to list view and test parity quick actions (without nested <button>)
    onSelectSlug.mockClear();
    openSpy.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "列表视图" }));
    const listView = screen.getByTestId("sites-list-view");
    expect(listView).toBeInTheDocument();
    expect(listView.querySelector("button button")).toBeNull();

    const listRows = within(listView).getAllByTestId("site-list-row");
    expect(listRows).toHaveLength(2);
    fireEvent.click(within(listRows[0]!).getByRole("button", { name: "访问网站" }));
    expect(openSpy).toHaveBeenCalledWith(
      "https://demo-app.congjianai.com",
      "_blank",
      "noopener,noreferrer",
    );
    expect(onSelectSlug).not.toHaveBeenCalled();

    fireEvent.click(within(listRows[0]!).getByRole("button", { name: /复制链接|已复制/ }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("https://demo-app.congjianai.com");
    expect(await within(listRows[0]!).findByRole("button", { name: "已复制" })).toBeInTheDocument();

    fireEvent.click(within(listRows[0]!).getByRole("button", { name: "管理" }));
    expect(onSelectSlug).toHaveBeenCalledWith("demo-app");

    // 9 real-cover template cards with zero nested buttons; clicking 「做个同款」 triggers onCreateInChat
    const templatesGrid = screen.getByTestId("sites-templates-grid");
    expect(templatesGrid.querySelector("button button")).toBeNull();
    const templateCards = within(templatesGrid).getAllByRole("article");
    expect(templateCards).toHaveLength(9);
    for (const tpl of SITE_TEMPLATES) {
      const card = screen.getByTestId(`site-template-${tpl.id}`);
      const img = within(card).getByRole("img", { name: `${tpl.title} 实景预览` });
      expect(img).toHaveAttribute("src", `/site-templates/${tpl.id}/cover.webp`);
    }

    const dashboardCard = screen.getByTestId("site-template-shadcn-admin");
    fireEvent.click(within(dashboardCard).getByRole("button", { name: "做个同款" }));
    expect(onCreateInChat).toHaveBeenLastCalledWith(expect.stringContaining("星云中台"));

    openSpy.mockRestore();
  });

  test("OCV5-1221: template gallery filters categories, opens live sandboxed preview modal with viewport toggle, and forwards custom note into prompt", async () => {
    const onCreateInChat = vi.fn();
    renderWorkspace({ onCreateInChat });

    const templatesGrid = await screen.findByTestId("sites-templates-grid");
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    expect(templatesGrid.querySelector("button button")).toBeNull();
    expect(within(templatesGrid).getAllByRole("article")).toHaveLength(9);

    // Category filter: 商业与品牌 -> 3 cards
    const brandFilterBtn = screen.getByTestId("site-template-category-brand");
    expect(brandFilterBtn).toHaveTextContent("商业与品牌");
    expect(brandFilterBtn).toHaveTextContent("3");
    fireEvent.click(brandFilterBtn);
    expect(brandFilterBtn).toHaveAttribute("aria-pressed", "true");
    expect(within(templatesGrid).getAllByRole("article")).toHaveLength(3);
    expect(screen.getByTestId("site-template-vetra-ai-saas")).toBeInTheDocument();
    expect(screen.getByTestId("site-template-positivus-agency")).toBeInTheDocument();
    expect(screen.getByTestId("site-template-nearme-arch-studio")).toBeInTheDocument();
    expect(screen.queryByTestId("site-template-shadcn-admin")).not.toBeInTheDocument();

    // Switch back to 全部 -> 9 cards
    fireEvent.click(screen.getByTestId("site-template-category-all"));
    expect(within(templatesGrid).getAllByRole("article")).toHaveLength(9);

    // Open live preview modal for vetra-ai-saas
    const vetraCard = screen.getByTestId("site-template-vetra-ai-saas");
    fireEvent.click(within(vetraCard).getByRole("button", { name: "实景预览" }));

    const dialog = await screen.findByRole("dialog");
    const sourceLink = within(dialog).getByTestId("template-preview-source-link");
    expect(sourceLink).toHaveAttribute("href", "https://github.com/Shreyas-29/vetra");
    expect(sourceLink).toHaveTextContent("MIT");
    expect(sourceLink).toHaveTextContent("Shreyas-29/vetra");

    const iframe = within(dialog).getByTitle("星穹智联 · AI 营销官网 实景交互预览") as HTMLIFrameElement;
    expect(iframe).toHaveAttribute("src", "/site-templates/vetra-ai-saas/index.html");
    expect(iframe).toHaveAttribute("sandbox", SITE_TEMPLATE_IFRAME_SANDBOX);
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-top-navigation");
    expect(iframe).toHaveAttribute("referrerpolicy", "no-referrer");

    // Toggle desktop -> mobile -> desktop viewport
    const stage = within(dialog).getByTestId("template-preview-stage");
    const desktopBtn = within(dialog).getByTestId("template-preview-viewport-desktop");
    const mobileBtn = within(dialog).getByTestId("template-preview-viewport-mobile");
    expect(desktopBtn).toHaveAttribute("aria-pressed", "true");
    expect(mobileBtn).toHaveAttribute("aria-pressed", "false");
    expect(stage).toHaveAttribute("data-viewport", "desktop");

    fireEvent.click(mobileBtn);
    expect(mobileBtn).toHaveAttribute("aria-pressed", "true");
    expect(desktopBtn).toHaveAttribute("aria-pressed", "false");
    expect(stage).toHaveAttribute("data-viewport", "mobile");

    // Enter custom note and click 「做个同款」
    const customInput = within(dialog).getByLabelText("自定义改造要求");
    fireEvent.change(customInput, { target: { value: "改成杭州精品咖啡馆，主色调偏燕麦奶白与深焙棕" } });
    fireEvent.click(within(dialog).getByTestId("template-preview-bottom-create"));

    expect(onCreateInChat).toHaveBeenCalledTimes(1);
    const sentPrompt = onCreateInChat.mock.calls[0]?.[0] as string;
    expect(sentPrompt).toContain("星穹智联");
    expect(sentPrompt).toContain("Shreyas-29/vetra");
    expect(sentPrompt).toContain("改成杭州精品咖啡馆，主色调偏燕麦奶白与深焙棕");
    expect(sentPrompt).toContain("深空黑");
    expect(sentPrompt).toContain("星轨与数据看板");

    // Modal closes and unmounts iframe
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
  });

  test("renders hero create composer & unified 网站 empty state CTA when user has no sites", async () => {
    const onCreateInChat = vi.fn();
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/sites") return okJson({ ...SUMMARY, sites: [] });
      return okJson({ error: { message: "not found" } }, 404);
    });

    renderWorkspace({ onCreateInChat });
    expect(await screen.findByText("一句话，做出你的专属网站")).toBeInTheDocument();
    const composer = screen.getByTestId("sites-create-composer");
    expect(composer).toHaveAttribute("data-mode", "hero");
    expect(screen.getByTestId("sites-templates-grid")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("site-quick-prompt-event"));
    expect(onCreateInChat).toHaveBeenCalledTimes(1);
    expect(onCreateInChat).toHaveBeenCalledWith(expect.stringContaining("活动"));
  });

  test("P2-2: header refresh button re-fetches sites list in place and spins while loading", async () => {
    let listCalls = 0;
    const pendingResolvers: Array<(value: ReturnType<typeof okJson>) => void> = [];
    const updatedSite: UserSiteItem = {
      ...SITE_PUBLIC,
      id: "site-3",
      slug: "cli-published",
      url: "https://cli-published.congjianai.com",
      title: "CLI 新发布站点",
    };

    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/sites" && method === "GET") {
        listCalls += 1;
        if (listCalls === 1) {
          return okJson(SUMMARY);
        }
        return await new Promise<ReturnType<typeof okJson>>((resolve) => {
          pendingResolvers.push(resolve);
        });
      }
      return okJson({ error: { message: "not found" } }, 404);
    });

    renderWorkspace();
    expect(await screen.findByText("知行实验室")).toBeInTheDocument();

    const refreshBtn = screen.getByRole("button", { name: "刷新网站列表" });
    expect(refreshBtn).not.toBeDisabled();

    fireEvent.click(refreshBtn);

    await waitFor(() => {
      expect(refreshBtn).toBeDisabled();
      expect(refreshBtn.querySelector("svg")).toHaveClass("animate-spin");
    });
    // Existing list stays rendered in place while refreshing
    expect(screen.getByText("知行实验室")).toBeInTheDocument();

    pendingResolvers[0]?.(okJson({ ...SUMMARY, sites: [...SUMMARY.sites, updatedSite] }));

    expect(await screen.findByText("CLI 新发布站点")).toBeInTheDocument();
    expect(refreshBtn).not.toBeDisabled();
    expect(listCalls).toBe(2);
  });

  test("OCV5-1135: list view aligns header & row xl fixed tracks, avoids sm 3-col crush, and defers inline header search to md", async () => {
    renderWorkspace();
    expect(await screen.findByText("知行实验室")).toBeInTheDocument();

    // Header inline search defers to md:block and standalone mobile search stays visible below md
    const headerSearchWrapper = screen.getByPlaceholderText("搜索网站…").parentElement!;
    expect(headerSearchWrapper.className).toContain("md:block");
    expect(headerSearchWrapper.className).not.toContain("sm:block");
    const mobileSearchWrapper = screen.getByLabelText("移动端搜索网站").parentElement!;
    expect(mobileSearchWrapper.className).toContain("md:hidden");

    // Switch to list view
    fireEvent.click(screen.getByRole("button", { name: "列表视图" }));
    const listView = screen.getByTestId("sites-list-view");
    expect(listView.querySelector("button button")).toBeNull();

    const header = within(listView).getByTestId("sites-list-header");
    const rows = within(listView).getAllByTestId("site-list-row");
    expect(rows).toHaveLength(2);

    const expectedTrack = "xl:grid-cols-[minmax(0,1fr)_136px_268px]";
    expect(header.className).toContain(expectedTrack);
    expect(header.className).not.toContain("sm:grid-cols-");

    for (const row of rows) {
      expect(row.className).toContain(expectedTrack);
      expect(row.className).not.toContain("sm:grid-cols-");
    }

    // Manual refresh cover button is omitted (thumbnails auto-refresh); core 3 action buttons remain
    const firstRow = rows[0]!;
    expect(within(firstRow).queryByRole("button", { name: /刷新封面/ })).not.toBeInTheDocument();
    expect(within(firstRow).getByRole("button", { name: "访问网站" })).toBeInTheDocument();
    expect(within(firstRow).getByRole("button", { name: "复制链接" })).toBeInTheDocument();
    expect(within(firstRow).getByRole("button", { name: "管理" })).toBeInTheDocument();
  });
});

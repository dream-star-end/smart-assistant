import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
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

  test("detail view covers 4 tabs, overview copy link, inline visibility, Advanced env vars, slug rename, analytics, and DB tables", async () => {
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
    expect(screen.getByRole("button", { name: "点选修改" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "对话修改" }));
    expect(onEditSite).toHaveBeenCalledWith(expect.objectContaining({ slug: "demo-app" }));

    // Overview card one-click copy link
    fireEvent.click(screen.getByRole("button", { name: "复制链接" }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("https://demo-app.congjianai.com");
    expect(await screen.findByRole("button", { name: "已复制" })).toBeInTheDocument();

    // 4 main tabs
    expect(screen.getByRole("tab", { name: "设置" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "访问数据" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "协作" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "高级" })).toBeInTheDocument();

    // Inline visibility switching on Settings tab (公开访问 / 口令保护 / 暂不公开)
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

    // Secret env var masked -> 高级 -> 密钥与变量 -> 替换密钥 -> PUT /env
    fireEvent.click(screen.getByRole("tab", { name: "高级" }));
    fireEvent.click(screen.getByRole("radio", { name: "密钥与变量" }));
    expect(screen.getByDisplayValue("DEEPSEEK_API_KEY")).toBeInTheDocument();
    expect(screen.getByDisplayValue("true")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "替换密钥" }));
    fireEvent.change(screen.getByLabelText("DEEPSEEK_API_KEY 新密钥"), {
      target: { value: "sk-new-key-123" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/sites/demo-app/env",
        expect.objectContaining({ method: "PUT" }),
      );
    });

    // Rename slug via 修改网址 modal on Settings tab
    fireEvent.click(screen.getByRole("tab", { name: "设置" }));
    fireEvent.click(screen.getByRole("button", { name: "修改网址" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByPlaceholderText("my-awesome-site"), {
      target: { value: "demo-app-v2" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "确认修改" }));
    await waitFor(() => {
      expect(onSelectSlug).toHaveBeenCalledWith("demo-app-v2");
    });

    // Analytics tab + 7-day toggle
    fireEvent.click(screen.getByRole("tab", { name: "访问数据" }));
    expect(await screen.findByText("33")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "7 天" }));
    expect(await screen.findByText("15")).toBeInTheDocument();

    // Advanced -> 数据表 + table switching
    fireEvent.click(screen.getByRole("tab", { name: "高级" }));
    fireEvent.click(screen.getByRole("radio", { name: "数据表" }));
    expect(await screen.findByText("req-1")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /notes/ }));
    expect(await screen.findByText("First note")).toBeInTheDocument();
  });

  test("switching activeSlug unmounts drafts/modals cleanly (P1 #17) and triggers custom domain DNS verify", async () => {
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
          />
        </ToastProvider>
      );
    }
    render(<SwitchHost />);
    expect(await screen.findByRole("heading", { name: "知行实验室" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "高级" }));
    fireEvent.click(screen.getByRole("radio", { name: "密钥与变量" }));
    fireEvent.click(screen.getByRole("button", { name: "添加变量" }));
    fireEvent.change(screen.getByLabelText("新环境变量名"), { target: { value: "LEAK_KEY" } });
    fireEvent.change(screen.getByLabelText("新环境变量值"), { target: { value: "secret-a" } });

    fireEvent.click(screen.getByRole("button", { name: "switch-to-vip" }));
    expect(await screen.findByRole("heading", { name: "私人笔记站" })).toBeInTheDocument();
    expect(screen.queryByLabelText("新环境变量名")).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue("LEAK_KEY")).not.toBeInTheDocument();

    expect(screen.getByText("待验证")).toBeInTheDocument();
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

    fireEvent.click(screen.getByRole("tab", { name: "协作" }));
    expect(await screen.findByText("dev@example.com")).toBeInTheDocument();
    expect(screen.getAllByText("可编辑").length).toBeGreaterThanOrEqual(1);

    // 开发者终端命令 is collapsed by default
    const cliToggle = screen.getByRole("button", { name: /开发者终端命令/ });
    expect(cliToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/oc-site pull demo-app/)).not.toBeInTheDocument();
    fireEvent.click(cliToggle);
    expect(cliToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/oc-site pull demo-app/)).toBeInTheDocument();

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
    fireEvent.click(screen.getByRole("button", { name: "点选修改" }));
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

    const commentBtn = await screen.findByRole("button", { name: "评论" });
    await waitFor(() => expect(commentBtn).not.toBeDisabled());
    fireEvent.click(commentBtn);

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
    fireEvent.click(screen.getByRole("button", { name: /加入输入框/ }));

    expect(onApplyLiveEdit).toHaveBeenCalledWith(
      expect.objectContaining({ slug: "demo-app" }),
      expect.stringContaining("#hero-title"),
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

    // Advanced -> 密钥与变量 hides owner-only add env button
    fireEvent.click(screen.getByRole("tab", { name: "高级" }));
    fireEvent.click(screen.getByRole("radio", { name: "密钥与变量" }));
    expect(screen.queryByRole("button", { name: "添加变量" })).not.toBeInTheDocument();

    // Editor can switch to 高级 -> 开发与接入 and toggle SPA mode independently
    fireEvent.click(screen.getByRole("radio", { name: "开发与接入" }));
    const spaSwitch = screen.getByRole("switch", { name: "SPA 单页应用路由开关" });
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

  test("defaults to grid gallery with collapsible featured banner, structured preview thumbs, quick actions, and 6 template cards", async () => {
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

    // Collapsible featured promo banner: defaults to collapsed when sites exist, remembers toggle in localStorage
    expect(screen.getByRole("heading", { level: 1, name: "网站" })).toBeInTheDocument();
    expect(screen.getByTestId("sites-featured-banner-collapsed")).toBeInTheDocument();
    expect(screen.queryByTestId("sites-featured-banner")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "展开横幅" }));
    const banner = screen.getByTestId("sites-featured-banner");
    expect(within(banner).getByText("一句话，做出你的专属网站")).toBeInTheDocument();
    expect(localStorage.getItem("oc.sites.bannerCollapsed")).toBe("false");
    fireEvent.click(within(banner).getByRole("button", { name: /开始创建网站/ }));
    expect(onCreateInChat).toHaveBeenCalledWith(expect.stringContaining("congjianai.com"));

    fireEvent.click(screen.getByRole("button", { name: "收起推荐横幅" }));
    expect(screen.getByTestId("sites-featured-banner-collapsed")).toBeInTheDocument();
    expect(localStorage.getItem("oc.sites.bannerCollapsed")).toBe("true");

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

    // 6 template inspiration cards trigger onCreateInChat
    const templatesGrid = screen.getByTestId("sites-templates-grid");
    expect(within(templatesGrid).getAllByRole("button")).toHaveLength(6);
    fireEvent.click(screen.getByTestId("site-template-dashboard"));
    expect(onCreateInChat).toHaveBeenLastCalledWith(expect.stringContaining("数据仪表盘"));

    openSpy.mockRestore();
  });

  test("renders unified 网站 empty state CTA when user has no sites", async () => {
    const onCreateInChat = vi.fn();
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/sites") return okJson({ ...SUMMARY, sites: [] });
      return okJson({ error: { message: "not found" } }, 404);
    });

    renderWorkspace({ onCreateInChat });
    expect(await screen.findByTestId("sites-featured-banner")).toBeInTheDocument();
    expect(await screen.findByText("还没有发布过网站")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "创建第一个网站" }));
    expect(onCreateInChat).toHaveBeenCalledTimes(1);
  });
});

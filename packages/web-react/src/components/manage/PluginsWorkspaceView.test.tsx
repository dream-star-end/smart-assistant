import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import { remoteMcpApi } from "../../lib/remoteMcpApi";
import type { AuthSession } from "../../lib/types";
import { ConnectorsTab } from "../settings/ConnectorsTab";
import { ToastProvider, TooltipProvider } from "../ui";
import {
  PluginsWorkspaceView,
  type PluginsWorkspaceViewProps,
} from "./PluginsWorkspaceView";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok");

function renderView(props: Partial<PluginsWorkspaceViewProps> = {}) {
  return render(
    <ToastProvider>
      <TooltipProvider>
        <PluginsWorkspaceView auth={auth} ConnectorsComponent={ConnectorsTab} {...props} />
      </TooltipProvider>
    </ToastProvider>,
  );
}

beforeEach(() => {
  vi.spyOn(api, "getConnectors").mockResolvedValue({
    providers: [
      {
        id: "github",
        label: "GitHub",
        description: "检索代码仓库与 Issue（只读）",
        authKind: "oauth2_byoa",
        formFields: [],
      },
      {
        id: "notion",
        label: "Notion",
        description: "读取与创建 Notion 页面与笔记",
        authKind: "token",
        formFields: [{ key: "token", label: "Integration Token", type: "password", required: true }],
      },
    ],
    connections: [
      {
        id: "c1",
        provider: "notion",
        displayName: "个人知识库",
        accountHint: "workspace-a",
        status: "active",
        lastErrorCode: null,
        createdAt: "2026-07-10T00:00:00.000Z",
      },
    ],
  });
  vi.spyOn(api, "getDeclarativeManagement").mockResolvedValue({ connectors: [], connections: [] });
  vi.spyOn(api, "getPluginManagement").mockResolvedValue({ catalog: [], accounts: [] });
  vi.spyOn(api, "getLocalPlugins").mockResolvedValue({ plugins: [] });
  vi.spyOn(api, "getPreferences").mockResolvedValue({ prefs: {} });
  vi.spyOn(api, "searchMarketplace").mockResolvedValue({ results: [], method: "all" });
  vi.spyOn(api, "getMarketplaceDetail").mockResolvedValue({
    slug: "notion",
    kind: "connector",
    state: "active",
    ownerUserId: "u1",
    version: "1.0.0",
    versionId: "v1",
    name: "Notion",
    description: "读取与创建 Notion 页面与笔记",
    tags: ["办公"],
    artifactHash: "hash",
    rawArtifact: "",
    installCount: 100,
    connectorContract: null,
  });
  vi.spyOn(api, "listMarketplaceMyPublishes").mockResolvedValue([]);
  vi.spyOn(remoteMcpApi, "listServers").mockResolvedValue({ servers: [] });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PluginsWorkspaceView", () => {
  test("未登录态渲染消费级登录引导并触发 onRequireLogin", () => {
    const onRequireLogin = vi.fn();
    renderView({ auth: null, onRequireLogin });

    expect(screen.getByText("登录后即可探索和连接插件")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "去登录" }));
    expect(onRequireLogin).toHaveBeenCalledTimes(1);
  });

  test("顶栏渲染标题「插件」、搜索、开发者配置与帮助按钮，支持进入「我的插件」二级视图", async () => {
    const onOpenHelp = vi.fn();
    renderView({ onOpenHelp });

    expect(screen.getByRole("heading", { name: "插件" })).toBeInTheDocument();
    const myPluginsEntry = await screen.findByTestId("my-plugins-entry-card");
    expect(myPluginsEntry).toHaveTextContent("我的插件");

    // 搜索过滤插件
    const searchInput = screen.getByRole("searchbox", { name: "搜索插件" });
    fireEvent.change(searchInput, { target: { value: "高德" } });
    expect(await screen.findByRole("button", { name: /^高德地图：/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^GitHub：/ })).not.toBeInTheDocument();

    // 清空搜索
    fireEvent.click(screen.getByRole("button", { name: "清空搜索" }));
    expect(await screen.findByTestId("my-plugins-entry-card")).toBeInTheDocument();

    // 点击「我的插件」进入二级视图
    fireEvent.click(screen.getByTestId("my-plugins-entry-card"));
    expect(await screen.findByTestId("my-plugins-view")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "启用「Notion」" })).toBeChecked();

    // 帮助按钮传入 connectors featureId
    fireEvent.click(screen.getByRole("button", { name: "怎么用" }));
    expect(onOpenHelp).toHaveBeenCalledWith(PRODUCT_CAPABILITIES.connectors.id);

    // 顶栏「开发者配置」打开抽屉，支持点击「发布插件到社区」打开内嵌发布面板
    fireEvent.click(screen.getByTestId("plugins-developer-settings-trigger"));
    expect(await screen.findByTestId("plugin-developer-drawer")).toBeInTheDocument();
    const publishCard = screen.getByTestId("developer-drawer-publish-plugin");
    expect(publishCard).toHaveTextContent("发布插件到社区");
    fireEvent.click(publishCard);
    expect(await screen.findByTestId("community-publish-modal-connector")).toBeInTheDocument();
  });

  test("进入插件详情并点击示例句发回对话", async () => {
    const onAskInChat = vi.fn();
    renderView({ onAskInChat });

    fireEvent.click(await screen.findByRole("button", { name: /^Notion：/ }));
    expect(await screen.findByTestId("plugin-detail")).toBeInTheDocument();
    expect(screen.getByText("插件详情")).toBeInTheDocument();

    const useBtn = screen.getByRole("button", { name: "去使用" });
    fireEvent.click(useBtn);
    await waitFor(() => {
      expect(onAskInChat).toHaveBeenCalledWith(expect.stringContaining("@Notion "));
    });
  });

  test("P1-4：进入详情态隐藏移动端搜索条，在顶栏搜索框输入新关键词自动退出详情并返回搜索结果", async () => {
    renderView();

    expect(await screen.findByLabelText("移动端搜索插件")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: /^Notion：/ }));
    expect(await screen.findByTestId("plugin-detail")).toBeInTheDocument();
    expect(screen.queryByLabelText("移动端搜索插件")).not.toBeInTheDocument();

    const desktopSearch = screen.getByRole("searchbox", { name: "搜索插件" });
    fireEvent.change(desktopSearch, { target: { value: "高德" } });

    await waitFor(() => expect(screen.queryByTestId("plugin-detail")).not.toBeInTheDocument());
    expect(await screen.findByRole("button", { name: /^高德地图：/ })).toBeInTheDocument();
    expect(screen.getByLabelText("移动端搜索插件")).toBeInTheDocument();
  });

  test("Plug-P2-1：详情态仅保留单层 52px 吸顶顶栏（无内层 sticky 返回栏），点击返回恢复列表标题", async () => {
    renderView();

    fireEvent.click(await screen.findByRole("button", { name: /^Notion：/ }));
    const detail = await screen.findByTestId("plugin-detail");

    // 详情返回栏融入外层 WorkspacePageShell 顶栏，且不再出现重复「插件」h1 与内层 sticky
    const shellSlot = await screen.findByTestId("plugin-detail-header-back");
    expect(within(shellSlot).getByTestId("plugin-detail-bar")).toBeInTheDocument();
    expect(within(shellSlot).getByRole("heading", { level: 1, name: "插件详情" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 1, name: "插件" })).not.toBeInTheDocument();
    expect(within(detail).queryByTestId("plugin-detail-bar")).not.toBeInTheDocument();

    // 详情页内容区内部不存在冗余 sticky 顶部返回栏
    const backBtn = within(shellSlot).getByRole("button", { name: "返回插件列表" });
    expect(backBtn).toHaveAttribute("title", "返回插件列表");
    fireEvent.click(backBtn);

    await waitFor(() => expect(screen.queryByTestId("plugin-detail")).not.toBeInTheDocument());
    expect(screen.getByRole("heading", { level: 1, name: "插件" })).toBeInTheDocument();
    expect(screen.getByLabelText("移动端搜索插件")).toBeInTheDocument();
  });

  test("Plug-P2-2：点击未安装社区插件详情自动调用 getMarketplaceDetail 透明披露认证/权限/域名/工具", async () => {
    vi.spyOn(api, "searchMarketplace").mockResolvedValue({
      method: "all",
      results: [
        {
          slug: "linear-community",
          kind: "connector",
          name: "Linear 社区插件",
          description: "追踪研发需求与缺陷流转",
          tags: ["研发"],
        },
      ],
    });
    const detailSpy = vi.spyOn(api, "getMarketplaceDetail").mockResolvedValue({
      slug: "linear-community",
      kind: "connector",
      state: "active",
      ownerUserId: "u-linear",
      version: "1.0.0",
      versionId: "v-linear-1",
      name: "Linear 社区插件",
      description: "追踪研发需求与缺陷流转",
      tags: ["研发"],
      artifactHash: "hash-linear",
      rawArtifact: JSON.stringify({
        actions: [
          { id: "list_issues", title: "查询任务", description: "按团队与状态检索 Linear Issue" },
          { id: "create_issue", title: "新建任务", description: "在指定团队中创建新的 Issue" },
        ],
      }),
      installCount: 18,
      connectorContract: {
        authMode: "oauth2-auth-code",
        approvedOrigins: ["https://api.linear.app"],
        actions: [
          { id: "list_issues", effect: "read" },
          { id: "create_issue", effect: "write" },
        ],
      },
    });

    renderView();

    fireEvent.click(await screen.findByRole("button", { name: /^Linear 社区插件：/ }));
    expect(await screen.findByTestId("plugin-detail")).toBeInTheDocument();

    await waitFor(() => {
      expect(detailSpy).toHaveBeenCalledWith(auth, "linear-community");
    });

    expect(await screen.findByTestId("plugin-disclosure-auth")).toHaveTextContent("OAuth 授权登录");
    expect(screen.getByTestId("plugin-disclosure-permissions")).toHaveTextContent(
      "读取（1）+ 写入/外发（1）",
    );
    expect(screen.getByTestId("plugin-disclosure-risk-warning")).toHaveTextContent(
      "包含 1 项写入或外发类操作",
    );
    expect(screen.getByTestId("plugin-disclosure-origins")).toHaveTextContent(
      "https://api.linear.app",
    );
    expect(screen.getByTestId("plugin-disclosure-tools")).toHaveTextContent("查询任务");
    expect(screen.getByTestId("plugin-disclosure-tools")).toHaveTextContent("新建任务");
    expect(screen.getByRole("button", { name: "安装并连接" })).toBeEnabled();
  });

  test("开发者抽屉与「我的插件」展示社区插件发布状态（待审/驳回原因/撤回/重发）", async () => {
    const listPublishesSpy = vi.spyOn(api, "listMarketplaceMyPublishes").mockResolvedValue([
      {
        versionId: "ver-pending-1",
        slug: "linear-sync",
        kind: "connector",
        version: "1.0.0",
        name: "Linear 同步插件",
        status: "pending",
        reviewNote: null,
        createdAt: "2026-12-05T10:00:00.000Z",
        isCurrent: false,
        listingState: "pending",
      },
      {
        versionId: "ver-rejected-2",
        slug: "jira-helper",
        kind: "connector",
        version: "1.0.1",
        name: "Jira 助手插件",
        status: "rejected",
        reviewNote: "请补充只读探针接口并收紧域名白名单",
        createdAt: "2026-12-04T10:00:00.000Z",
        isCurrent: false,
        listingState: "rejected",
      },
    ]);
    const withdrawSpy = vi
      .spyOn(api, "withdrawMarketplacePublish")
      .mockResolvedValue({ ok: true });

    renderView();

    // 1. 进入「我的插件」，直接可见社区插件发布记录、驳回理由与撤回操作
    fireEvent.click(await screen.findByTestId("my-plugins-entry-card"));
    const myPublishesBox = await screen.findByTestId("my-plugins-publishes-section");
    expect(within(myPublishesBox).getByText("Linear 同步插件")).toBeInTheDocument();
    expect(within(myPublishesBox).getByText("Jira 助手插件")).toBeInTheDocument();
    expect(
      within(myPublishesBox).getByText(/请补充只读探针接口并收紧域名白名单/),
    ).toBeInTheDocument();

    // 撤回待审版本
    const pendingRow = within(myPublishesBox).getByTestId("my-publish-row-ver-pending-1");
    fireEvent.click(within(pendingRow).getByRole("button", { name: "撤回" }));
    await waitFor(() => expect(withdrawSpy).toHaveBeenCalledWith(auth, "ver-pending-1"));
    await waitFor(() => expect(listPublishesSpy).toHaveBeenCalledTimes(2));

    // 2. 打开开发者抽屉，同样内嵌紧凑版「我的社区发布」并支持点击「修改重发」打开内嵌发布面板
    fireEvent.click(screen.getByTestId("plugins-developer-settings-trigger"));
    const drawer = await screen.findByTestId("plugin-developer-drawer");
    const drawerPublishes = within(drawer).getByTestId("my-publishes-section-connector");
    const rejectedRow = within(drawerPublishes).getByTestId("my-publish-row-ver-rejected-2");
    expect(
      within(rejectedRow).getByText(/请补充只读探针接口并收紧域名白名单/),
    ).toBeInTheDocument();
    fireEvent.click(within(rejectedRow).getByRole("button", { name: "修改重发" }));

    expect(await screen.findByTestId("community-publish-modal-connector")).toBeInTheDocument();
  });
});

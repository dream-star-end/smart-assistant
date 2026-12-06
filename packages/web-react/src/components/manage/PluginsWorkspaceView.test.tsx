import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
    const onOpenPublish = vi.fn();
    renderView({ onOpenHelp, onOpenPublish });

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

    // 顶栏「开发者配置」打开抽屉并触发发布插件回调
    fireEvent.click(screen.getByTestId("plugins-developer-settings-trigger"));
    expect(await screen.findByTestId("plugin-developer-drawer")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("developer-drawer-publish-plugin"));
    expect(onOpenPublish).toHaveBeenCalledWith("connector");

    // 帮助按钮传入 connectors featureId
    fireEvent.click(screen.getByRole("button", { name: "怎么用" }));
    expect(onOpenHelp).toHaveBeenCalledWith(PRODUCT_CAPABILITIES.connectors.id);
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
});

import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "../../../lib/api";
import { createMemoryAuthSession } from "../../../lib/authSession";
import { setDeveloperModeEnabled } from "../../../lib/developerMode";
import type { PluginStoreMeta } from "../../../lib/pluginStoreCatalog";
import type { AuthSession, MarketplaceDetail } from "../../../lib/types";
import { HeaderSlotProvider, TooltipProvider } from "../../ui";
import { PluginStoreDetail } from "./PluginStoreDetail";
import { PluginStoreHome, type StoreHomeItem } from "./PluginStoreHome";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok-detail");

const SAMPLE_META: PluginStoreMeta = {
  slug: "slack-community",
  displayName: "Slack 社区连接器",
  tagline: "检索频道消息并发送团队通知",
  description: "连接 Slack 工作区，协助整理频道摘要与发送通知。",
  developer: "社区插件",
  section: "daily-work",
  brandKey: "generic",
  heroTheme: "sky",
  capabilities: ["频道检索", "消息发送"],
  samplePrompts: [{ mention: "Slack", prompt: "汇总 #general 今天的讨论要点" }],
};

function makeMarketplaceDetail(overrides: Partial<MarketplaceDetail> = {}): MarketplaceDetail {
  return {
    slug: "slack-community",
    kind: "connector",
    state: "active",
    ownerUserId: "u-1",
    version: "1.2.0",
    versionId: "ver-1",
    name: "Slack 社区连接器",
    description: "连接 Slack 工作区",
    tags: ["办公"],
    artifactHash: "hash-1",
    rawArtifact: JSON.stringify({
      actions: [
        { id: "list_channels", title: "获取频道列表", description: "列出当前工作区可访问的公开与私有频道" },
        { id: "read_messages", title: "读取频道消息", description: "按时间范围拉取指定频道的历史聊天记录" },
        { id: "post_message", title: "发送频道消息", description: "向目标频道发送文本通知或回复线程" },
        { id: "add_reaction", description: "为指定消息添加表情回应" },
        { id: "upload_file", description: "上传附件文件到指定频道" },
        { id: "delete_message", description: "删除已发送的机器人消息" },
      ],
    }),
    installCount: 42,
    connectorContract: {
      authMode: "oauth2-auth-code",
      approvedOrigins: ["https://slack.com", "https://files.slack.com"],
      actions: [
        { id: "list_channels", effect: "read" },
        { id: "read_messages", effect: "read" },
        { id: "post_message", effect: "send" },
        { id: "add_reaction", effect: "write" },
        { id: "upload_file", effect: "write" },
        { id: "delete_message", effect: "write" },
      ],
    },
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setDeveloperModeEnabled(false);
});

describe("PluginStoreDetail & Plug-P2 polish", () => {
  test("Plug-P2-1: 无外层插槽时渲染非吸顶流畅头部，有 HeaderSlotProvider 时自然融入单层顶栏并支持返回", () => {
    const onBack = vi.fn();
    const { unmount } = render(
      <PluginStoreDetail
        slug="notion"
        meta={SAMPLE_META}
        description="示例描述"
        connected={false}
        enabled={true}
        onBack={onBack}
      />,
    );

    const standaloneBar = screen.getByTestId("plugin-detail-bar");
    expect(standaloneBar.className).not.toContain("sticky");
    fireEvent.click(screen.getByRole("button", { name: "返回插件列表" }));
    expect(onBack).toHaveBeenCalledTimes(1);
    unmount();

    const onPortalBack = vi.fn();
    const onToggle = vi.fn();
    function ShellHarness() {
      const [slot, setSlot] = useState<HTMLDivElement | null>(null);
      return (
        <div>
          <header data-testid="outer-shell-header">
            <div ref={setSlot} />
          </header>
          <main data-testid="detail-scroll-body">
            <HeaderSlotProvider value={slot}>
              <PluginStoreDetail
                slug="notion"
                meta={SAMPLE_META}
                description="示例描述"
                connected={true}
                enabled={true}
                showEnableToggle={true}
                onToggleEnabled={onToggle}
                onBack={onPortalBack}
              />
            </HeaderSlotProvider>
          </main>
        </div>
      );
    }

    render(<ShellHarness />);
    const outerHeader = screen.getByTestId("outer-shell-header");
    const scrollBody = screen.getByTestId("detail-scroll-body");

    expect(within(outerHeader).getByTestId("plugin-detail-bar")).toBeInTheDocument();
    expect(within(outerHeader).getByRole("heading", { level: 1, name: "插件详情" })).toBeInTheDocument();
    expect(within(scrollBody).queryByTestId("plugin-detail-bar")).not.toBeInTheDocument();

    fireEvent.click(within(outerHeader).getByRole("button", { name: "返回插件列表" }));
    expect(onPortalBack).toHaveBeenCalledTimes(1);

    fireEvent.click(within(outerHeader).getByRole("switch", { name: "启用「Slack 社区连接器」" }));
    expect(onToggle).toHaveBeenCalledWith(false);
  });

  test("Plug-P2-2: 未安装态主动拉取 getMarketplaceDetail，展示加载骨架、认证方式、权限风险、外部域名与可折叠工具清单", async () => {
    let resolveDetail!: (d: MarketplaceDetail) => void;
    const detailPromise = new Promise<MarketplaceDetail>((resolveFn) => {
      resolveDetail = resolveFn;
    });
    const detailSpy = vi.spyOn(api, "getMarketplaceDetail").mockReturnValue(detailPromise);
    const onPrimaryAction = vi.fn();

    render(
      <PluginStoreDetail
        slug="slack-community"
        auth={auth}
        meta={SAMPLE_META}
        description={SAMPLE_META.description ?? ""}
        connected={false}
        enabled={true}
        primaryActionLabel="安装并连接"
        onPrimaryAction={onPrimaryAction}
        onBack={() => {}}
      />,
    );

    expect(detailSpy).toHaveBeenCalledWith(auth, "slack-community");
    expect(screen.getByTestId("plugin-disclosure-skeleton")).toBeInTheDocument();
    // 加载中不得阻塞安装按钮
    expect(screen.getByRole("button", { name: "安装并连接" })).toBeEnabled();

    resolveDetail(makeMarketplaceDetail());

    expect(await screen.findByTestId("plugin-disclosure-auth")).toHaveTextContent("OAuth 授权登录");
    expect(screen.getByTestId("plugin-disclosure-permissions")).toHaveTextContent(
      "读取（2）+ 写入/外发（4）",
    );
    expect(screen.getByTestId("plugin-disclosure-risk-warning")).toHaveTextContent(
      "包含 4 项写入或外发类操作",
    );
    const origins = screen.getByTestId("plugin-disclosure-origins");
    expect(origins).toHaveTextContent("https://slack.com");
    expect(origins).toHaveTextContent("https://files.slack.com");

    // 默认折叠展示前 4 项工具，防止超长刷屏
    const toolsSection = screen.getByTestId("plugin-disclosure-tools");
    expect(within(toolsSection).getByText("获取频道列表")).toBeInTheDocument();
    expect(within(toolsSection).getByText("列出当前工作区可访问的公开与私有频道")).toBeInTheDocument();
    expect(within(toolsSection).getByText("发送频道消息")).toBeInTheDocument();
    expect(within(toolsSection).queryByText("delete message")).not.toBeInTheDocument();

    const toggleBtn = screen.getByTestId("plugin-disclosure-tools-toggle");
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
    expect(within(toolsSection).getByText("delete message")).toBeInTheDocument();
    expect(within(toolsSection).getByText("删除已发送的机器人消息")).toBeInTheDocument();

    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
    expect(within(toolsSection).queryByText("delete message")).not.toBeInTheDocument();
  });

  test("Plug-P2-2: 支持免鉴权只读与 API 密钥标签，接口失败时温和降级且不阻塞安装", async () => {
    const detailSpy = vi
      .spyOn(api, "getMarketplaceDetail")
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(
        makeMarketplaceDetail({
          slug: "open-weather",
          rawArtifact: "",
          connectorContract: {
            authMode: "none",
            approvedOrigins: [],
            actions: [{ id: "get_forecast", effect: "read" }],
          },
        }),
      );
    const onPrimaryAction = vi.fn();

    render(
      <PluginStoreDetail
        slug="open-weather"
        auth={auth}
        meta={{ ...SAMPLE_META, slug: "open-weather", displayName: "天气查询" }}
        description="公开天气服务"
        connected={false}
        enabled={true}
        primaryActionLabel="安装并连接"
        onPrimaryAction={onPrimaryAction}
        onBack={() => {}}
      />,
    );

    const fallback = await screen.findByTestId("plugin-disclosure-fallback");
    expect(fallback).toHaveTextContent("你可以继续安装");

    // 失败降级不阻塞安装主按钮
    const installBtn = screen.getByRole("button", { name: "安装并连接" });
    expect(installBtn).toBeEnabled();
    fireEvent.click(installBtn);
    expect(onPrimaryAction).toHaveBeenCalledTimes(1);

    // 点击重试后正常展示免鉴权只读契约
    fireEvent.click(within(fallback).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(detailSpy).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId("plugin-disclosure-auth")).toHaveTextContent("无需认证");
    expect(screen.getByTestId("plugin-disclosure-permissions")).toHaveTextContent("仅读取权限（1 项）");
    expect(screen.queryByTestId("plugin-disclosure-risk-warning")).not.toBeInTheDocument();
    expect(screen.getByTestId("plugin-disclosure-origins")).toHaveTextContent("无外部网络访问");
  });

  test("Plug-P2-2: API 密钥（static-token）插件展示正确中文认证标签", async () => {
    vi.spyOn(api, "getMarketplaceDetail").mockResolvedValue(
      makeMarketplaceDetail({
        slug: "crm-token",
        rawArtifact: "",
        connectorContract: {
          authMode: "static-token",
          approvedOrigins: ["https://api.crm.example.com"],
          actions: [{ id: "query_leads", effect: "read" }],
        },
      }),
    );

    render(
      <PluginStoreDetail
        slug="crm-token"
        auth={auth}
        meta={{ ...SAMPLE_META, slug: "crm-token", displayName: "CRM 助手" }}
        description="查询线索"
        connected={false}
        enabled={true}
        onBack={() => {}}
      />,
    );

    expect(await screen.findByTestId("plugin-disclosure-auth")).toHaveTextContent(
      "API 密钥（静态令牌）",
    );
  });

  test("Plug-P2-3: PluginStoreHome 已连接状态点使用语义 StatusDot 且 plugin-store.css 无硬编码 #10b981 或废弃 hero 渐变", () => {
    const connectedItem: StoreHomeItem = {
      key: "notion",
      meta: SAMPLE_META,
      label: "Notion",
      tagline: "笔记与知识库",
      description: "笔记与知识库",
      searchHaystack: "notion 笔记",
      connected: true,
      enabled: true,
      enablementKnown: true,
      canConnect: true,
      broken: false,
      statusLabel: "已连接",
      statusTone: "success",
      canToggle: true,
    };

    const { container } = render(
      <TooltipProvider>
        <PluginStoreHome
          items={[connectedItem]}
          loading={false}
          searchQuery=""
          installedOnly={false}
          activeSection="all"
          onSectionChange={() => {}}
          onToggleInstalledOnly={() => {}}
          onResetFilters={() => {}}
          onOpenDetail={() => {}}
          onQuickConnect={() => {}}
        />
      </TooltipProvider>,
    );

    const card = container.querySelector('[data-plugin-card="notion"]');
    expect(card).not.toBeNull();
    expect(card!.querySelector(".bg-emerald-500")).toBeNull();
    const semanticDot = card!.querySelector('[data-tone="done"]');
    expect(semanticDot).not.toBeNull();
    expect(semanticDot).toHaveClass("bg-status-done");

    const cssPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../../styles/plugin-store.css",
    );
    const css = readFileSync(cssPath, "utf8");
    expect(css).toContain("background-color: var(--success);");
    expect(css).not.toContain("#10b981");
    expect(css).not.toContain("oc-plugin-hero-grad-");
  });

  test("无市场契约（unavailable）与禁用市场披露时彻底隐藏灰色噪声条，已连接 MCP 展示已就绪能力折叠列表", async () => {
    const detailSpy = vi.spyOn(api, "getMarketplaceDetail").mockResolvedValue(
      makeMarketplaceDetail({
        slug: "context7",
        connectorContract: null,
      }),
    );

    const { unmount } = render(
      <PluginStoreDetail
        slug="context7"
        auth={auth}
        meta={{
          ...SAMPLE_META,
          slug: "context7",
          displayName: "Context7",
          section: "dev-docs",
          instantInstall: true,
          badgeText: "免配置",
        }}
        description="实时查上万开源库最新官方文档"
        connected={false}
        enabled={true}
        onBack={() => {}}
      />,
    );

    await waitFor(() => expect(detailSpy).toHaveBeenCalledWith(auth, "context7"));
    await waitFor(() =>
      expect(screen.queryByTestId("plugin-store-disclosure")).not.toBeInTheDocument(),
    );
    expect(screen.queryByText(/暂未提供市场签名契约/)).not.toBeInTheDocument();
    unmount();

    detailSpy.mockClear();
    render(
      <PluginStoreDetail
        slug="context7"
        auth={auth}
        enableMarketplaceDisclosure={false}
        discoveredTools={[
          { name: "resolve-library-id", description: "解析开源库标识" },
          { name: "get-library-docs", description: "拉取指定版本最新官方文档" },
        ]}
        meta={{
          ...SAMPLE_META,
          slug: "context7",
          displayName: "Context7",
          section: "dev-docs",
          instantInstall: true,
        }}
        description="实时查上万开源库最新官方文档"
        connected={true}
        enabled={true}
        managementContent={<div>内部管理内容</div>}
        onBack={() => {}}
      />,
    );

    expect(detailSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId("plugin-store-disclosure")).not.toBeInTheDocument();

    const toolsBox = screen.getByTestId("plugin-discovered-tools");
    expect(toolsBox).toHaveTextContent("已就绪能力（共 2 项）");
    expect(toolsBox).toHaveTextContent("resolve-library-id");
    expect(toolsBox).toHaveTextContent("拉取指定版本最新官方文档");

    const mgmtDetails = screen.getByTestId("plugin-detail-management");
    expect(mgmtDetails).not.toHaveAttribute("open");
  });

  test("未安装插件点示例先引导安装不直跳对话；无示例已连接插件仍保留兜底「去使用」CTA；商店底栏按开发者模式隐藏 MCP", () => {
    const onPrimaryAction = vi.fn();
    const onAskInChat = vi.fn();

    const { unmount } = render(
      <PluginStoreDetail
        slug="slack-community"
        enableMarketplaceDisclosure={false}
        meta={SAMPLE_META}
        description={SAMPLE_META.description ?? ""}
        connected={false}
        enabled={true}
        onPrimaryAction={onPrimaryAction}
        onAskInChat={onAskInChat}
        onBack={() => {}}
      />,
    );

    const promptBtn = screen.getByRole("button", { name: /汇总 #general 今天的讨论要点/ });
    fireEvent.click(promptBtn);
    expect(onPrimaryAction).toHaveBeenCalledTimes(1);
    expect(onAskInChat).not.toHaveBeenCalled();
    unmount();

    // 已连接但无 samplePrompts 仍提供兜底「去使用」CTA
    const { unmount: unmountConnected } = render(
      <PluginStoreDetail
        slug="custom-crm"
        enableMarketplaceDisclosure={false}
        meta={{ ...SAMPLE_META, slug: "custom-crm", displayName: "企业 CRM", samplePrompts: [] }}
        description="自定义插件"
        connected={true}
        enabled={true}
        onAskInChat={onAskInChat}
        onBack={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "去使用" }));
    expect(onAskInChat).toHaveBeenCalledWith("帮我用 企业 CRM 处理一个任务");
    unmountConnected();

    // 商店底栏非开发者隐藏「粘贴 MCP 地址」，开启开发者模式后可见
    const item: StoreHomeItem = {
      key: "notion",
      meta: SAMPLE_META,
      label: "Notion",
      tagline: "笔记",
      description: "笔记",
      searchHaystack: "notion",
      connected: false,
      enabled: true,
      enablementKnown: true,
      canConnect: true,
      broken: false,
      statusLabel: "",
      statusTone: "neutral",
      canToggle: true,
    };
    const { rerender } = render(
      <TooltipProvider>
        <PluginStoreHome
          items={[item]}
          loading={false}
          searchQuery=""
          installedOnly={false}
          activeSection="all"
          onSectionChange={() => {}}
          onToggleInstalledOnly={() => {}}
          onResetFilters={() => {}}
          onOpenDetail={() => {}}
          onQuickConnect={() => {}}
          onOpenAiAssist={() => {}}
          onOpenQuickMcp={() => {}}
        />
      </TooltipProvider>,
    );
    expect(screen.queryByTestId("plugins-open-paste-mcp-footer")).not.toBeInTheDocument();

    setDeveloperModeEnabled(true);
    rerender(
      <TooltipProvider>
        <PluginStoreHome
          items={[item]}
          loading={false}
          searchQuery=""
          installedOnly={false}
          activeSection="all"
          onSectionChange={() => {}}
          onToggleInstalledOnly={() => {}}
          onResetFilters={() => {}}
          onOpenDetail={() => {}}
          onQuickConnect={() => {}}
          onOpenAiAssist={() => {}}
          onOpenQuickMcp={() => {}}
        />
      </TooltipProvider>,
    );
    expect(screen.getByTestId("plugins-open-paste-mcp-footer")).toBeInTheDocument();
  });
});

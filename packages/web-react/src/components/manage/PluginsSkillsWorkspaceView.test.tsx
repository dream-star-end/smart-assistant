import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { CHAT_CREATE_TEMPLATES } from "../../lib/chatCreateTemplates";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import { remoteMcpApi } from "../../lib/remoteMcpApi";
import type { AuthSession, SkillDetail, SkillSummary } from "../../lib/types";
import { ConnectorsTab } from "../settings/ConnectorsTab";
import { ToastProvider, TooltipProvider } from "../ui";
import {
  PluginsSkillsWorkspaceView,
  type PluginsSkillsWorkspaceViewProps,
} from "./PluginsSkillsWorkspaceView";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok");

const SAMPLE_SKILLS: SkillSummary[] = [
  {
    name: "stock-analysis",
    description: "美股财报分析。结合行情与公告输出结构化研报。",
    tags: ["金融", "数据"],
    layer: "shared",
    writable: true,
    agentIds: ["main"],
    useCount30d: 18,
  },
  {
    name: "market-writer",
    description: "内容写作规范。帮助润色周报与公开文章。",
    tags: ["办公"],
    layer: "hub",
    writable: false,
    agentIds: ["main"],
  },
];

function openDropdown(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
}

function renderView(props: Partial<PluginsSkillsWorkspaceViewProps> = {}) {
  return render(
    <ToastProvider>
      <TooltipProvider>
        <PluginsSkillsWorkspaceView auth={auth} ConnectorsComponent={ConnectorsTab} {...props} />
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
  vi.spyOn(api, "getPublicModels").mockResolvedValue({ models: [], lockedModels: [] });
  vi.spyOn(remoteMcpApi, "listServers").mockResolvedValue({ servers: [] });
  vi.spyOn(api, "listSkills").mockResolvedValue(SAMPLE_SKILLS);
  vi.spyOn(api, "listMyAgents").mockResolvedValue([
    { id: "main", slug: "main", name: "全能助手", description: "", installed: true, isDefault: true },
  ]);
  vi.spyOn(api, "getSkill").mockImplementation(
    async (_a, name) =>
      ({
        name,
        description: SAMPLE_SKILLS.find((s) => s.name === name)?.description,
        writable: SAMPLE_SKILLS.find((s) => s.name === name)?.writable,
        layer: SAMPLE_SKILLS.find((s) => s.name === name)?.layer ?? "shared",
        body: "# 技能详情\n正文内容",
        files: ["SKILL.md"],
      }) as SkillDetail,
  );
  vi.spyOn(api, "getSkillEvals").mockResolvedValue({ writable: true, evals: null, lastRun: null });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PluginsSkillsWorkspaceView", () => {
  test("未登录态渲染登录引导并触发 onRequireLogin", () => {
    const onRequireLogin = vi.fn();
    renderView({ auth: null, onRequireLogin });

    expect(screen.getByText("登录后即可管理插件与技能")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "去登录" }));
    expect(onRequireLogin).toHaveBeenCalledTimes(1);
  });

  test("插件 Tab 呈现 Codex 风格商店首页：已安装图标横排、零 MCP 协议术语、支持已安装筛选与帮助回调", async () => {
    const onOpenHelp = vi.fn();
    renderView({ initialTab: "plugins", onOpenHelp });

    // 顶部「已安装 >」品牌图标横排
    const installedStrip = await screen.findByTestId("plugins-installed-strip");
    expect(within(installedStrip).getByRole("button", { name: "打开已安装插件「Notion」" })).toBeInTheDocument();

    // 主画布统一展示内置插件与常用云端服务，且无开发者 MCP/SSE/OpenAPI 术语外露
    const grid = await screen.findByTestId("plugins-workspace-grid");
    expect(within(grid).getByText("GitHub")).toBeInTheDocument();
    expect(within(grid).getByText("Notion")).toBeInTheDocument();
    expect(within(grid).getByText("高德地图")).toBeInTheDocument();
    expect(screen.queryByTestId("remote-mcp-section")).not.toBeInTheDocument();
    expect(screen.queryByText(/Streamable HTTP/i)).not.toBeInTheDocument();

    // 点击顶栏「已安装」仅保留已连接的 Notion
    fireEvent.click(screen.getByRole("button", { name: "已安装" }));
    await waitFor(() => {
      expect(screen.getByTestId("plugins-workspace-grid").querySelectorAll("[data-plugin-card]")).toHaveLength(1);
    });
    expect(screen.getByRole("button", { name: /Notion：已连接/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /GitHub：未连接/ })).not.toBeInTheDocument();

    // 帮助图标按当前 Tab 传入 connectors featureId
    fireEvent.click(screen.getByRole("button", { name: "怎么用" }));
    expect(onOpenHelp).toHaveBeenCalledWith(PRODUCT_CAPABILITIES.connectors.id);
  });

  test("点进插件打开 Codex 商店详情页：展示可点击示例问法、吸底一键授权主钮；右上角 ⚙ 抽屉完整保留 MCP 与 OpenAPI", async () => {
    const onAskInChat = vi.fn();
    const startGithubOAuth = vi.spyOn(api, "startGithubOAuth").mockResolvedValue({
      authorizeUrl: "https://github.com/login/oauth/authorize",
      state: "st-1",
    });
    const createServer = vi.spyOn(remoteMcpApi, "createServer").mockResolvedValue({
      server: {
        id: "srv-amap-1",
        name: "高德地图",
        slug: "amap-maps",
        url: "https://mcp.amap.com/mcp",
        transport: "streamable-http",
        authType: "none",
        hasCredentials: true,
        headerKeys: [],
        queryParamKeys: ["key"],
        enabled: true,
        tools: [{ name: "maps_weather", description: "查询城市天气" }],
        toolCount: 1,
        lastProbedAt: "2026-12-05T00:00:00.000Z",
        lastProbeError: null,
        createdAt: "2026-12-05T00:00:00.000Z",
        updatedAt: "2026-12-05T00:00:00.000Z",
      },
    });

    renderView({ initialTab: "plugins", onAskInChat });

    // 1. 点高德地图右侧 + 号，打开极简 1 步连接弹窗，填写密钥并安装
    fireEvent.click(await screen.findByRole("button", { name: "安装「高德地图」" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("安装 高德地图")).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText(/高德 Web 服务 Key/), {
      target: { value: "amap-demo-key" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "验证并安装" }));
    await waitFor(() =>
      expect(createServer).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({
          slug: "amap-maps",
          url: "https://mcp.amap.com/mcp",
          queryParams: { key: "amap-demo-key" },
          autoProbe: true,
        }),
      ),
    );

    // 安装成功后高德地图自动进入顶部「已安装」横排
    await waitFor(() => {
      expect(
        within(screen.getByTestId("plugins-installed-strip")).getByRole("button", {
          name: "打开已安装插件「高德地图」",
        }),
      ).toBeInTheDocument();
    });

    // 2. 点击 GitHub 进入 Codex 风格商店详情页，点示例问法直接带进对话，点吸底主钮触发一键授权
    fireEvent.click(screen.getByRole("button", { name: /GitHub：未连接/ }));
    expect(await screen.findByTestId("plugin-detail")).toBeInTheDocument();
    const promptsBox = screen.getByTestId("plugin-store-prompts");
    const firstSampleBtn = within(promptsBox).getAllByRole("button")[0];
    expect(firstSampleBtn).toHaveTextContent(/@GitHub/);
    fireEvent.click(firstSampleBtn);
    expect(onAskInChat).toHaveBeenCalledWith(expect.stringContaining("@GitHub"));

    fireEvent.click(within(screen.getByTestId("plugin-detail-cta")).getByRole("button", { name: "一键授权安装" }));
    await waitFor(() => expect(startGithubOAuth).toHaveBeenCalledWith(auth));

    // 返回列表后，点右上角 ⚙ 图标打开高级与开发者配置抽屉（保留 Remote MCP 与 OpenAPI）
    fireEvent.click(screen.getByRole("button", { name: "返回插件列表" }));
    fireEvent.click(await screen.findByTestId("ps-developer-settings-trigger"));
    const drawer = await screen.findByTestId("plugin-developer-drawer");
    expect(within(drawer).getByText("高级与开发者配置")).toBeInTheDocument();
    expect(within(drawer).getByTestId("remote-mcp-section")).toBeInTheDocument();
  });

  test("支持通过 initialTab 变化深链切换至技能 Tab，渲染 3 列实体书册封面网格与新建菜单", async () => {
    const onAskInChat = vi.fn();
    const onOpenMarketplace = vi.fn();
    const onOpenHelp = vi.fn();
    const createSkill = vi.spyOn(api, "createSkill").mockResolvedValue({ ok: true });

    const { rerender } = renderView({
      initialTab: "plugins",
      onAskInChat,
      onOpenMarketplace,
      onOpenHelp,
    });
    expect(screen.getByRole("tab", { name: "插件" })).toHaveAttribute("aria-selected", "true");

    // 外部深链切到 skills
    rerender(
      <ToastProvider>
        <TooltipProvider>
          <PluginsSkillsWorkspaceView
            auth={auth}
            ConnectorsComponent={ConnectorsTab}
            initialTab="skills"
            onAskInChat={onAskInChat}
            onOpenMarketplace={onOpenMarketplace}
            onOpenHelp={onOpenHelp}
          />
        </TooltipProvider>
      </ToastProvider>,
    );

    expect(screen.getByRole("tab", { name: "技能" })).toHaveAttribute("aria-selected", "true");
    const skillGrid = await screen.findByTestId("skills-workspace-grid");
    expect(skillGrid.querySelectorAll('[data-skill-icon-badge="md"]')).toHaveLength(2);
    expect(skillGrid.querySelectorAll("[data-skill-book-cover]")).toHaveLength(0);

    // 顶栏「我的技能」过滤掉 hub 市场技能
    fireEvent.click(screen.getByRole("button", { name: "我的技能" }));
    await waitFor(() => {
      expect(screen.getByTestId("skills-workspace-grid").querySelectorAll('[data-skill-card="workspace"]')).toHaveLength(1);
    });

    // 帮助按钮切换到 skills featureId
    fireEvent.click(screen.getByRole("button", { name: "怎么用" }));
    expect(onOpenHelp).toHaveBeenCalledWith(PRODUCT_CAPABILITIES.skills.id);

    // 「新建 ▾」→ 对话引导创建 & 从零新建（真调 api.createSkill）
    openDropdown(screen.getByTestId("ps-create-trigger"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "对话引导创建" }));
    expect(onAskInChat).toHaveBeenCalledWith(CHAT_CREATE_TEMPLATES.skill);

    openDropdown(screen.getByTestId("ps-create-trigger"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "从零新建" }));
    const slugInput = await screen.findByPlaceholderText("weekly-report");
    fireEvent.change(slugInput, { target: { value: "daily-digest" } });
    fireEvent.change(screen.getByPlaceholderText(/整理本周工作进展/), {
      target: { value: "每日热点与工作摘要整理" },
    });
    fireEvent.click(screen.getByRole("button", { name: "创建技能" }));

    await waitFor(() =>
      expect(createSkill).toHaveBeenCalledWith(
        auth,
        "daily-digest",
        expect.objectContaining({ description: "每日热点与工作摘要整理" }),
      ),
    );
  });
});

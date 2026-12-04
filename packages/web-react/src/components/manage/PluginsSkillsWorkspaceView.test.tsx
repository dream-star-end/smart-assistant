import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  vi.spyOn(api, "searchMarketplace").mockResolvedValue({ results: [], method: "all" });
  vi.spyOn(remoteMcpApi, "listServers").mockResolvedValue({ servers: [] });
  vi.spyOn(api, "getPublicModels").mockResolvedValue({ models: [], lockedModels: [] });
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

  test("插件 Tab 渲染「我的插件」入口卡与消费级卡片流，并支持已连接筛选与帮助回调", async () => {
    const onOpenHelp = vi.fn();
    renderView({ initialTab: "plugins", onOpenHelp });

    expect(await screen.findByTestId("my-plugins-entry-card")).toBeInTheDocument();
    const grid = await screen.findByTestId("plugins-workspace-grid");
    expect(grid.querySelectorAll("[data-plugin-card]").length).toBeGreaterThanOrEqual(2);

    // 点击顶栏「已安装」切到仅看已连接插件（Notion）
    fireEvent.click(screen.getByRole("button", { name: "已安装" }));
    await waitFor(() => {
      expect(screen.getByTestId("my-plugins-view")).toBeInTheDocument();
      expect(screen.getByTestId("plugins-workspace-grid").querySelectorAll("[data-plugin-card]")).toHaveLength(1);
    });
    expect(screen.getByRole("button", { name: /Notion：已连接/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /GitHub：未连接/ })).not.toBeInTheDocument();

    // 帮助图标按当前 Tab 传入 connectors featureId
    fireEvent.click(screen.getByRole("button", { name: "怎么用" }));
    expect(onOpenHelp).toHaveBeenCalledWith(PRODUCT_CAPABILITIES.connectors.id);
  });

  test("支持通过 initialTab 变化深链切换至技能 Tab，渲染极简消费级技能卡与新建菜单", async () => {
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
    expect(skillGrid.querySelectorAll('[data-skill-card="workspace"]')).toHaveLength(2);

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

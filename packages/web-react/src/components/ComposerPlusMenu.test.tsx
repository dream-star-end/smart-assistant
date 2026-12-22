import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Agent } from "../lib/agents";
import { api } from "../lib/api";
import type { ExpertTeamPreset } from "../lib/expertCatalog";
import type { AuthSession, RepoSelection } from "../lib/types";
import { loadBeforeAll } from "../test/moduleLoad";
import {
  ComposerPlusMenu,
  preloadComposerPlusMenuContent,
  type ComposerActivePluginSummary,
  type ComposerAuthInput,
  type ComposerRecentSession,
} from "./ComposerPlusMenu";
import { notifySkillsCatalogChanged } from "../lib/composerSkillsHelper";
import { setDeveloperModeEnabled } from "../lib/developerMode";

loadBeforeAll(() => preloadComposerPlusMenuContent());

afterEach(() => {
  cleanup();
  setDeveloperModeEnabled(false);
  vi.unstubAllGlobals();
});

function ControlledPlusMenu({
  auth = { Authorization: "Bearer tok" },
  recentSessions = [],
  onSelectSkill = vi.fn(),
  onSelectPlugin = vi.fn(),
  onOpenPluginsManage,
  onOpenRepo,
  repoSelection,
  onSelectRecentSession = vi.fn(),
  onSelectLibraryFile = vi.fn(),
  activePlugins,
  selectedPluginIds,
  knownAgents,
  currentAgentId,
  activeExpertName,
  activeExpertIsTeam,
  activeExpertTeamId,
  onSelectExpert,
  onSelectExpertTeam,
  onOpenExperts,
  onOpenPluginAuth,
}: {
  auth?: ComposerAuthInput;
  recentSessions?: readonly ComposerRecentSession[];
  onSelectSkill?: (skill: { name: string; displayName?: string; description?: string }) => void;
  onSelectPlugin?: (plugin: ComposerActivePluginSummary) => void;
  onOpenPluginsManage?: () => void;
  onOpenRepo?: () => void;
  repoSelection?: RepoSelection | null;
  onSelectRecentSession?: (session: ComposerRecentSession) => void;
  onSelectLibraryFile?: (file: { id: string; name: string }) => void;
  activePlugins?: readonly ComposerActivePluginSummary[];
  selectedPluginIds?: ReadonlySet<string>;
  knownAgents?: readonly Agent[];
  currentAgentId?: string;
  activeExpertName?: string | null;
  activeExpertIsTeam?: boolean;
  activeExpertTeamId?: string | null;
  onSelectExpert?: (agent: Agent) => void;
  onSelectExpertTeam?: (team: ExpertTeamPreset, leadAgent?: Agent) => void;
  onOpenExperts?: () => void;
  onOpenPluginAuth?: (agent: Agent) => void;
}) {
  const [open, setOpen] = useState(true);
  return (
    <ComposerPlusMenu
      open={open}
      onOpenChange={setOpen}
      canGoal={false}
      visibleGoal={null}
      onOpenGoal={() => {}}
      onOpenRepo={onOpenRepo}
      repoSelection={repoSelection}
      auth={auth}
      recentSessions={recentSessions}
      onSelectSkill={onSelectSkill}
      onSelectPlugin={onSelectPlugin}
      onOpenPluginsManage={onOpenPluginsManage}
      selectedPluginIds={selectedPluginIds}
      onSelectRecentSession={onSelectRecentSession}
      onSelectLibraryFile={onSelectLibraryFile}
      activePlugins={activePlugins}
      knownAgents={knownAgents}
      currentAgentId={currentAgentId}
      activeExpertName={activeExpertName}
      activeExpertIsTeam={activeExpertIsTeam}
      activeExpertTeamId={activeExpertTeamId}
      onSelectExpert={onSelectExpert}
      onSelectExpertTeam={onSelectExpertTeam}
      onOpenExperts={onOpenExperts}
      onOpenPluginAuth={onOpenPluginAuth}
    />
  );
}

describe("ComposerPlusMenu (OCV5-997 术语统一 / 暗色浮层 / 二级面板键盘导航)", () => {
  test("统一使用「会话」术语且弹层使用 oc-surface-popover（无重复 bg-surface/shadow-lg）", () => {
    render(<ControlledPlusMenu recentSessions={[]} />);

    const content = screen.getByTestId("composer-plus-menu-content");
    expect(content.className).toContain("oc-surface-popover");
    expect(content.className).not.toContain("bg-surface");
    expect(content.className).not.toContain("shadow-lg");
    // OCV5-998: + 菜单不再包含重复的「本地文件」上传项（由底栏回形针唯一承接）
    expect(screen.queryByTestId("composer-menu-local-files")).toBeNull();
    expect(screen.queryByText("本地文件")).toBeNull();

    const recentBtn = screen.getByTestId("composer-menu-recent-tasks");
    expect(recentBtn).toHaveTextContent("引用其他对话");
    expect(recentBtn).not.toHaveTextContent("最近的任务");

    fireEvent.click(recentBtn);
    const tasksPanel = screen.getByTestId("composer-menu-tasks-panel");
    expect(tasksPanel).toHaveTextContent("引用其他对话");
    expect(screen.getByPlaceholderText("搜索要引用的对话…")).toBeInTheDocument();
    expect(tasksPanel).toHaveTextContent("暂无可引用的对话");
    expect(tasksPanel.textContent).not.toContain("任务");
  });

  test("引用其他对话空搜索过滤与未命名会话兜底", () => {
    render(
      <ControlledPlusMenu
        recentSessions={[
          { id: "s1", title: "架构评审", updatedAt: Date.now() - 60_000 },
          { id: "s2", title: "", updatedAt: Date.now() - 120_000 },
        ]}
      />,
    );

    fireEvent.click(screen.getByTestId("composer-menu-recent-tasks"));
    expect(screen.getByTestId("composer-task-option-s2")).toHaveTextContent("未命名会话");

    const search = screen.getByPlaceholderText("搜索要引用的对话…");
    fireEvent.change(search, { target: { value: "不存在的关键词" } });
    expect(screen.getByTestId("composer-menu-tasks-panel")).toHaveTextContent("没有匹配的对话");
  });

  test("引用其他对话二级面板支持 ArrowDown / ArrowUp / Home / End 循环移动焦点与 Escape 返回", () => {
    render(
      <ControlledPlusMenu
        recentSessions={[
          { id: "s1", title: "会话一" },
          { id: "s2", title: "会话二" },
          { id: "s3", title: "会话三" },
        ]}
      />,
    );

    fireEvent.click(screen.getByTestId("composer-menu-recent-tasks"));
    const search = screen.getByPlaceholderText("搜索要引用的对话…");
    const opt1 = screen.getByTestId("composer-task-option-s1");
    const opt2 = screen.getByTestId("composer-task-option-s2");
    const opt3 = screen.getByTestId("composer-task-option-s3");

    search.focus();
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(document.activeElement).toBe(opt1);

    fireEvent.keyDown(opt1, { key: "ArrowDown" });
    expect(document.activeElement).toBe(opt2);

    fireEvent.keyDown(opt2, { key: "ArrowDown" });
    expect(document.activeElement).toBe(opt3);

    // 末尾再按 ArrowDown 循环回第一项
    fireEvent.keyDown(opt3, { key: "ArrowDown" });
    expect(document.activeElement).toBe(opt1);

    // 首项按 ArrowUp 循环到末项
    fireEvent.keyDown(opt1, { key: "ArrowUp" });
    expect(document.activeElement).toBe(opt3);

    // Home / End 跳转首尾
    fireEvent.keyDown(opt3, { key: "Home" });
    expect(document.activeElement).toBe(opt1);
    fireEvent.keyDown(opt1, { key: "End" });
    expect(document.activeElement).toBe(opt3);

    // Escape 返回一级菜单
    fireEvent.keyDown(opt3, { key: "Escape" });
    expect(screen.queryByTestId("composer-menu-tasks-panel")).toBeNull();
    expect(screen.getByTestId("composer-menu-recent-tasks")).toBeInTheDocument();
  });

  test("使用技能与资料库文件二级面板同样支持 ArrowDown / ArrowUp 键盘焦点切换", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes("/api/skills")) {
        return {
          ok: true,
          json: async () => ({
            skills: [
              { name: "alpha", description: "技能 A" },
              { name: "beta", description: "技能 B" },
            ],
          }),
        } as Response;
      }
      if (String(url).includes("/api/project-assets")) {
        return {
          ok: true,
          json: async () => ({
            assets: [
              { id: "a1", name: "doc-1.pdf", source: "upload", sizeBytes: 1024 },
              { id: "a2", name: "doc-2.md", source: "output", sizeBytes: 512 },
            ],
          }),
        } as Response;
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<ControlledPlusMenu />);

    // 1) 技能面板
    fireEvent.click(screen.getByTestId("composer-menu-skills"));
    const s1 = await screen.findByTestId("composer-skill-option-alpha");
    const s2 = screen.getByTestId("composer-skill-option-beta");
    const skillSearch = screen.getByPlaceholderText("搜索已安装技能…");
    skillSearch.focus();
    fireEvent.keyDown(skillSearch, { key: "ArrowDown" });
    expect(document.activeElement).toBe(s1);
    fireEvent.keyDown(s1, { key: "ArrowDown" });
    expect(document.activeElement).toBe(s2);
    fireEvent.keyDown(s2, { key: "Escape" });

    // 2) 资料库面板
    fireEvent.click(screen.getByTestId("composer-menu-library"));
    const a1 = await screen.findByTestId("composer-library-option-a1");
    const a2 = screen.getByTestId("composer-library-option-a2");
    const libSearch = screen.getByPlaceholderText("搜索上传资料或产出文件…");
    libSearch.focus();
    fireEvent.keyDown(libSearch, { key: "ArrowUp" });
    expect(document.activeElement).toBe(a2);
    fireEvent.keyDown(a2, { key: "ArrowUp" });
    expect(document.activeElement).toBe(a1);
  });

  test("技能子面板展示中文友好名与 /slug 辅助、过滤已停用技能，并监听技能变更自动刷新", async () => {
    let skillsPayload = [
      { name: "office-suite", description: "一站式办公文档与汇报生成", agentIds: ["main"] },
      { name: "disabled-one", description: "已停用技能", agentIds: [] },
    ];
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes("/api/skills")) {
        return {
          ok: true,
          json: async () => ({ skills: skillsPayload }),
        } as Response;
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<ControlledPlusMenu />);
    fireEvent.click(screen.getByTestId("composer-menu-skills"));

    const officeOpt = await screen.findByTestId("composer-skill-option-office-suite");
    expect(officeOpt).toHaveTextContent("全能办公套件");
    expect(officeOpt).toHaveTextContent("/office-suite");
    expect(screen.queryByTestId("composer-skill-option-disabled-one")).toBeNull();

    // 模拟新安装技能并广播变更事件：已打开的技能面板自动热刷新
    skillsPayload = [
      ...skillsPayload,
      { name: "weekly-report", description: "自动生成周报。按项目汇总进度。", agentIds: ["main"] },
    ];
    notifySkillsCatalogChanged();

    const weeklyOpt = await screen.findByTestId("composer-skill-option-weekly-report");
    expect(weeklyOpt).toHaveTextContent("自动生成周报");
    expect(weeklyOpt).toHaveTextContent("/weekly-report");
  });

  test("OCV5-1077: 一级菜单在使用技能下方展示使用插件与使用专家，并将 GitHub 仓库与已启用插件收敛进使用插件二级面板", () => {
    const onOpenRepo = vi.fn();
    const onSelectPlugin = vi.fn();
    const onOpenPluginsManage = vi.fn();
    const plugins: ComposerActivePluginSummary[] = [
      { id: "p1", name: "高德地图 MCP", kind: "mcp", status: "active", toolCount: 5 },
      { id: "p2", name: "飞书连接器", kind: "connector", status: "degraded" },
      { id: "p3", name: "自定义插件", kind: "plugin", status: "error", toolCount: 2 },
    ];

    render(
      <ControlledPlusMenu
        onOpenRepo={onOpenRepo}
        repoSelection={{
          selected: true,
          owner: "acme",
          repo: "openclaude",
          branch: "main",
          status: "ready",
          selection_version: 1,
        }}
        activePlugins={plugins}
        selectedPluginIds={new Set(["p1"])}
        onSelectPlugin={onSelectPlugin}
        onOpenPluginsManage={onOpenPluginsManage}
        onSelectExpert={vi.fn()}
        activeExpertName="编程助手"
      />,
    );

    // 1) 一级菜单顺序：使用技能 -> 使用插件 -> 使用专家 -> 最近会话 -> 资料库文件
    const skillsItem = screen.getByTestId("composer-menu-skills");
    const pluginsItem = screen.getByTestId("composer-menu-plugins");
    const expertsItem = screen.getByTestId("composer-menu-experts");
    const tasksItem = screen.getByTestId("composer-menu-recent-tasks");
    const libraryItem = screen.getByTestId("composer-menu-library");

    expect(skillsItem.compareDocumentPosition(pluginsItem) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(pluginsItem.compareDocumentPosition(expertsItem) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(expertsItem.compareDocumentPosition(tasksItem) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(tasksItem.compareDocumentPosition(libraryItem) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // 已选插件数与当前专家名在一级菜单右侧展示
    expect(screen.getByTestId("composer-menu-plugins-selected-count")).toHaveTextContent("1");
    expect(screen.getByTestId("composer-menu-experts-active-badge")).toHaveTextContent("编程助手");

    // 2) 一级菜单不再直接渲染 GitHub 仓库项或底部插件列表
    expect(screen.queryByTestId("composer-menu-repo")).toBeNull();
    expect(screen.queryByTestId("composer-menu-active-plugins")).toBeNull();

    // 3) 进入「使用插件」二级面板
    fireEvent.click(pluginsItem);
    const pluginsPanel = screen.getByTestId("composer-menu-plugins-panel");
    expect(pluginsPanel).toHaveTextContent("使用插件");

    const repoBtn = screen.getByTestId("composer-menu-repo");
    expect(repoBtn).toHaveTextContent("GitHub · openclaude");
    expect(repoBtn).toHaveTextContent("已关联");

    const list = screen.getByTestId("composer-menu-active-plugins");
    expect(within(list).getByText("高德地图 MCP")).toBeInTheDocument();
    // 默认消费级视图隐藏原始 MCP / N 工具 工程计数
    expect(within(list).queryByText("MCP")).toBeNull();
    expect(within(list).queryByText("5 工具")).toBeNull();
    expect(screen.getByTestId("composer-active-plugin-p1")).toHaveAttribute("data-plugin-status", "active");
    expect(screen.getByTestId("composer-active-plugin-p1")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("composer-active-plugin-p2")).toHaveAttribute("data-plugin-status", "degraded");
    expect(screen.getByTestId("composer-active-plugin-p3")).toHaveAttribute("data-plugin-status", "error");

    // 4) 搜索过滤支持 GitHub 与插件名/类型
    const search = screen.getByPlaceholderText("搜索已启用插件…");
    fireEvent.change(search, { target: { value: "飞书" } });
    expect(screen.queryByTestId("composer-menu-repo")).toBeNull();
    expect(screen.queryByTestId("composer-active-plugin-p1")).toBeNull();
    expect(screen.getByTestId("composer-active-plugin-p2")).toBeInTheDocument();

    // 键盘 Escape 返回一级，再进入点选插件挂载
    fireEvent.change(search, { target: { value: "" } });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByTestId("composer-menu-repo"));
    fireEvent.keyDown(screen.getByTestId("composer-menu-repo"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByTestId("composer-active-plugin-p1"));

    // 点击插件触发挂载回调
    fireEvent.click(screen.getByTestId("composer-active-plugin-p2"));
    expect(onSelectPlugin).toHaveBeenCalledTimes(1);
    expect(onSelectPlugin).toHaveBeenCalledWith(plugins[1]);
    void waitFor;
  });

  test("OCV5-1077: 使用插件二级面板支持点击 GitHub 仓库与底部管理插件入口", () => {
    const onOpenRepo = vi.fn();
    const onOpenPluginsManage = vi.fn();

    const { rerender } = render(
      <ControlledPlusMenu onOpenRepo={onOpenRepo} onOpenPluginsManage={onOpenPluginsManage} activePlugins={[]} />,
    );

    fireEvent.click(screen.getByTestId("composer-menu-plugins"));
    fireEvent.click(screen.getByTestId("composer-menu-repo"));
    expect(onOpenRepo).toHaveBeenCalledTimes(1);

    rerender(
      <ControlledPlusMenu
        key="reopen"
        onOpenRepo={onOpenRepo}
        onOpenPluginsManage={onOpenPluginsManage}
        activePlugins={[]}
      />,
    );
    fireEvent.click(screen.getByTestId("composer-menu-plugins"));
    fireEvent.click(screen.getByTestId("composer-menu-manage-plugins"));
    expect(onOpenPluginsManage).toHaveBeenCalledTimes(1);
  });

  test("OCV5-1077: 使用专家二级面板加载已安装与私用专家，支持搜索、原地切换、待授权跳转与前往专家广场", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes("/api/marketplace/my-agents")) {
        return {
          ok: true,
          json: async () => ({
            agents: [
              { id: "main", name: "全能助手", isDefault: true, description: "默认助手" },
              {
                id: "coding-assistant",
                name: "编程助手",
                description: "定位 bug 与编写测试",
                capabilityReadiness: { ready: true },
              },
              {
                id: "finance-pro",
                name: "投研分析专家",
                description: "需要授权行情插件",
                capabilityReadiness: { ready: false, needsAuthorization: ["ths"] },
              },
            ],
          }),
        } as Response;
      }
      if (String(url).includes("/api/agents")) {
        return {
          ok: true,
          json: async () => ({
            agents: [
              {
                id: "private-writer",
                displayName: "我的论文润色专家",
                description: "私人定制的英文学术润色专家",
                source: "private",
              },
            ],
          }),
        } as Response;
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    const onSelectExpert = vi.fn();
    const onOpenPluginAuth = vi.fn();
    const onOpenExperts = vi.fn();

    const { rerender } = render(
      <ControlledPlusMenu
        currentAgentId="main"
        onSelectExpert={onSelectExpert}
        onOpenPluginAuth={onOpenPluginAuth}
        onOpenExperts={onOpenExperts}
      />,
    );

    fireEvent.click(screen.getByTestId("composer-menu-experts"));
    const codingOpt = await screen.findByTestId("composer-expert-option-coding-assistant");
    const privateOpt = await screen.findByTestId("composer-expert-option-private-writer");
    const unreadyOpt = await screen.findByTestId("composer-expert-option-finance-pro");
    expect(screen.getByTestId("composer-expert-option-main")).toHaveTextContent("默认");
    expect(codingOpt).toHaveTextContent("编程助手");
    expect(privateOpt).toHaveTextContent("我的论文润色专家");
    expect(privateOpt).toHaveTextContent("私用");
    expect(unreadyOpt).toHaveTextContent("待授权");

    // 搜索过滤私用专家
    const search = screen.getByPlaceholderText("搜索已安装或私用专家…");
    fireEvent.change(search, { target: { value: "论文" } });
    expect(screen.queryByTestId("composer-expert-option-coding-assistant")).toBeNull();
    expect(screen.getByTestId("composer-expert-option-private-writer")).toBeInTheDocument();

    // 点击就绪的私用专家 -> 原地切换回调
    fireEvent.click(screen.getByTestId("composer-expert-option-private-writer"));
    expect(onSelectExpert).toHaveBeenCalledTimes(1);
    expect(onSelectExpert).toHaveBeenCalledWith(
      expect.objectContaining({ id: "private-writer", name: "我的论文润色专家" }),
    );

    // 重新打开测试待授权专家与前往专家广场入口
    rerender(
      <ControlledPlusMenu
        key="reopen-auth"
        currentAgentId="main"
        onSelectExpert={onSelectExpert}
        onOpenPluginAuth={onOpenPluginAuth}
        onOpenExperts={onOpenExperts}
      />,
    );
    fireEvent.click(screen.getByTestId("composer-menu-experts"));
    fireEvent.click(await screen.findByTestId("composer-expert-option-finance-pro"));
    expect(onOpenPluginAuth).toHaveBeenCalledTimes(1);
    expect(onOpenPluginAuth).toHaveBeenCalledWith(expect.objectContaining({ id: "finance-pro" }));
    expect(onSelectExpert).toHaveBeenCalledTimes(1);

    rerender(
      <ControlledPlusMenu
        key="reopen-hub"
        currentAgentId="main"
        onSelectExpert={onSelectExpert}
        onOpenPluginAuth={onOpenPluginAuth}
        onOpenExperts={onOpenExperts}
      />,
    );
    fireEvent.click(screen.getByTestId("composer-menu-experts"));
    fireEvent.click(await screen.findByTestId("composer-menu-open-experts"));
    expect(onOpenExperts).toHaveBeenCalledTimes(1);
  });

  test("OCV5-1086 / OCV5-1106: 一级菜单 7 个高频入口统一渲染 Solar 双色图标且不再展示蜂群剧本模板", () => {
    render(
      <ComposerPlusMenu
        open
        onOpenChange={() => {}}
        canGoal
        visibleGoal={null}
        onOpenGoal={() => {}}
        onSelectSkill={() => {}}
        onSelectPlugin={() => {}}
        onSelectExpert={() => {}}
        onSelectRecentSession={() => {}}
        onSelectLibraryFile={() => {}}
        onToggleWebsiteMode={() => {}}
      />,
    );

    expect(screen.queryByTestId("composer-menu-swarm-playbooks")).toBeNull();
    expect(screen.queryByText("蜂群剧本模板")).toBeNull();

    const expected: Array<[testId: string, icon: string]> = [
      ["composer-menu-skills", "skills"],
      ["composer-menu-plugins", "plugins"],
      ["composer-menu-experts", "experts"],
      ["composer-menu-recent-tasks", "recent"],
      ["composer-menu-library", "library"],
      ["composer-menu-website-mode", "sites"],
      ["composer-menu-goal", "goal"],
    ];
    for (const [testId, icon] of expected) {
      const svg = screen.getByTestId(testId).querySelector(`svg[data-solar-icon="${icon}"]`);
      expect(svg).not.toBeNull();
      expect(svg).toHaveClass("oc-solar-icon", `oc-solar-${icon}`);
    }
  });

  test("OCV5-1535: 日常 + 菜单保留应用开发模式入口但默认隐藏 8 页签开发者工具，进入应用模式后才露出开发者工具", () => {
    const { rerender } = render(
      <ComposerPlusMenu
        open
        onOpenChange={() => {}}
        canGoal={false}
        visibleGoal={null}
        onOpenGoal={() => {}}
        onToggleAppMode={() => {}}
        onAppDraft={() => {}}
        appMode={false}
      />,
    );
    expect(screen.getByTestId("composer-menu-app-kit")).toBeInTheDocument();
    expect(screen.queryByTestId("composer-menu-app-tools")).toBeNull();

    // 已处于应用开发模式时展示开发者工具
    rerender(
      <ComposerPlusMenu
        open
        onOpenChange={() => {}}
        canGoal={false}
        visibleGoal={null}
        onOpenGoal={() => {}}
        onToggleAppMode={() => {}}
        onAppDraft={() => {}}
        appMode={true}
      />,
    );
    expect(screen.getByTestId("composer-menu-app-kit")).toBeInTheDocument();
    expect(screen.getByTestId("composer-menu-app-tools")).toBeInTheDocument();

    setDeveloperModeEnabled(true);
    rerender(
      <ComposerPlusMenu
        open
        onOpenChange={() => {}}
        canGoal={false}
        visibleGoal={null}
        onOpenGoal={() => {}}
        onToggleAppMode={() => {}}
        onAppDraft={() => {}}
        appMode={false}
      />,
    );
    expect(screen.getByTestId("composer-menu-app-kit")).toBeInTheDocument();
    expect(screen.queryByTestId("composer-menu-app-tools")).toBeNull();
  });

  test("OCV5-1106: 使用专家二级面板支持 专家 | 专家团 切换、按名称/能力搜索、科研门控隐藏科研团与原地选中专家团", async () => {
    const onSelectExpertTeam = vi.fn();
    render(
      <ControlledPlusMenu
        auth={null}
        knownAgents={[
          { id: "main", name: "全能助手", description: "默认助手", isDefault: true, ready: true },
          { id: "coding-assistant", name: "编程专家", description: "代码实现", ready: true },
          { id: "security-architect", name: "架构与安全审计专家", description: "只读体检", ready: true },
        ]}
        currentAgentId="main"
        onSelectExpert={vi.fn()}
        onSelectExpertTeam={onSelectExpertTeam}
      />,
    );

    fireEvent.click(screen.getByTestId("composer-menu-experts"));
    const singleTab = await screen.findByTestId("composer-experts-tab-single");
    const teamsTab = screen.getByTestId("composer-experts-tab-teams");
    expect(singleTab).toHaveAttribute("aria-selected", "true");
    expect(teamsTab).toHaveAttribute("aria-selected", "false");

    // 切换到「专家团」tab
    fireEvent.click(teamsTab);
    expect(teamsTab).toHaveAttribute("aria-selected", "true");

    const engOpt = await screen.findByTestId("composer-expert-team-option-team-engineering");
    expect(engOpt).toHaveTextContent("并行开发与验收团");
    expect(engOpt).toHaveTextContent("并行蜂群");
    expect(engOpt.textContent).not.toContain("剧本");

    const reviewOpt = screen.getByTestId("composer-expert-team-option-team-review");
    expect(reviewOpt).toHaveTextContent("架构与安全深度体检团");
    expect(reviewOpt).toHaveTextContent("只读");

    const councilOpt = screen.getByTestId("composer-expert-team-option-team-council-review");
    expect(councilOpt).toHaveTextContent("圆桌会诊");

    // 科研门控：缺少 research-assistant 时，4 套科研专家团均隐藏
    expect(screen.queryByTestId("composer-expert-team-option-team-research")).toBeNull();
    expect(screen.queryByTestId("composer-expert-team-option-team-paper-revise")).toBeNull();
    expect(screen.queryByTestId("composer-expert-team-option-team-controlled-exp")).toBeNull();
    expect(screen.queryByTestId("composer-expert-team-option-team-scientific-audit")).toBeNull();

    // 按能力关键词搜索过滤
    const search = screen.getByPlaceholderText("搜索专家团名称或能力…");
    fireEvent.change(search, { target: { value: "安全漏洞" } });
    expect(screen.queryByTestId("composer-expert-team-option-team-engineering")).toBeNull();
    expect(screen.getByTestId("composer-expert-team-option-team-review")).toBeInTheDocument();

    // 按名称搜索并选中
    fireEvent.change(search, { target: { value: "并行开发" } });
    fireEvent.click(screen.getByTestId("composer-expert-team-option-team-engineering"));
    expect(onSelectExpertTeam).toHaveBeenCalledTimes(1);
    expect(onSelectExpertTeam).toHaveBeenCalledWith(
      expect.objectContaining({ id: "team-engineering", name: "并行开发与验收团" }),
      expect.objectContaining({ id: "coding-assistant" }),
    );
  });

  test("OCV5-1106: 处于专家团模式时默认打开「专家团」tab 并回显激活对勾，且支持市场队长按需自动安装", async () => {
    const fakeAuth = {
      snapshot: () => ({ token: "tok", user: null, expiresAt: Date.now() + 60_000 }),
    } as unknown as AuthSession;

    const listMyAgentsSpy = vi.spyOn(api, "listMyAgents").mockResolvedValue([
      { id: "main", name: "全能助手", isDefault: true, description: "默认助手" },
      { id: "coding-assistant", name: "编程专家", description: "代码实现", capabilityReadiness: { ready: true } },
    ] as Awaited<ReturnType<typeof api.listMyAgents>>);
    const searchMarketSpy = vi.spyOn(api, "searchMarketplace").mockResolvedValue({
      method: "all",
      results: [
        {
          slug: "security-architect",
          kind: "agent",
          name: "架构与安全审计专家",
          description: "只读安全与架构体检",
          tags: [],
        },
      ],
    });
    const detailSpy = vi.spyOn(api, "getMarketplaceDetail").mockResolvedValue({
      slug: "security-architect",
      kind: "agent",
      state: "published",
      ownerUserId: "platform",
      version: "1.0.0",
      versionId: "ver-sec-1",
      name: "架构与安全审计专家",
      description: "只读安全与架构体检",
      tags: [],
      artifactHash: "hash",
      rawArtifact: "{}",
      installCount: 10,
    });
    const installSpy = vi.spyOn(api, "installMarketplace").mockResolvedValue({
      ok: true,
      slug: "security-architect",
      kind: "agent",
      version: "1.0.0",
      note: "ok",
      installedDeps: 0,
      installedCapabilities: [],
      skippedOptional: [],
      ready: true,
      needsAuthorization: [],
    });

    const onSelectExpertTeam = vi.fn();
    try {
      render(
        <ControlledPlusMenu
          auth={fakeAuth}
          knownAgents={[
            { id: "main", name: "全能助手", description: "默认助手", isDefault: true, ready: true },
            { id: "coding-assistant", name: "编程专家", description: "代码实现", ready: true },
          ]}
          currentAgentId="coding-assistant"
          activeExpertIsTeam
          activeExpertTeamId="team-engineering"
          onSelectExpert={vi.fn()}
          onSelectExpertTeam={onSelectExpertTeam}
        />,
      );

      fireEvent.click(screen.getByTestId("composer-menu-experts"));
      const teamsTab = await screen.findByTestId("composer-experts-tab-teams");
      expect(teamsTab).toHaveAttribute("aria-selected", "true");

      // 当前激活专家团展示对勾与高亮
      const activeEngOpt = await screen.findByTestId("composer-expert-team-option-team-engineering");
      expect(activeEngOpt.className).toContain("bg-accent-soft/45");
      expect(activeEngOpt.querySelector("svg")).not.toBeNull();

      // 市场懒加载的未安装队长所在专家团也出现，点击自动安装后原地切换
      const reviewOpt = await screen.findByTestId("composer-expert-team-option-team-review");
      expect(searchMarketSpy).toHaveBeenCalledWith(fakeAuth, "", "agent", 50);
      fireEvent.click(reviewOpt);

      await waitFor(() => {
        expect(detailSpy).toHaveBeenCalledWith(fakeAuth, "security-architect");
        expect(installSpy).toHaveBeenCalledWith(fakeAuth, "ver-sec-1");
        expect(onSelectExpertTeam).toHaveBeenCalledWith(
          expect.objectContaining({ id: "team-review" }),
          expect.objectContaining({ id: "security-architect", installed: true, ready: true }),
        );
      });
    } finally {
      listMyAgentsSpy.mockRestore();
      searchMarketSpy.mockRestore();
      detailSpy.mockRestore();
      installSpy.mockRestore();
    }
  });

  test("冷启动首次打开后并发 recentSessions 重渲染不会卸载重建或关闭「+」菜单", async () => {
    vi.resetModules();
    const { ComposerPlusMenu: ColdComposerPlusMenu } = await import("./ComposerPlusMenu");
    const onOpenChange = vi.fn();
    const onOpenGoal = vi.fn();
    const { rerender } = render(
      <ColdComposerPlusMenu
        open
        onOpenChange={onOpenChange}
        canGoal
        visibleGoal={null}
        onOpenGoal={onOpenGoal}
        recentSessions={[]}
      />,
    );

    const contentBefore = await screen.findByTestId("composer-plus-menu-content");
    const goalBefore = screen.getByTestId("composer-menu-goal");
    expect(goalBefore).toBeVisible();

    // 模拟并行 smoke turn 推送新会话列表触发父级重渲染
    rerender(
      <ColdComposerPlusMenu
        open
        onOpenChange={onOpenChange}
        canGoal
        visibleGoal={null}
        onOpenGoal={onOpenGoal}
        recentSessions={[{ id: "smoketurn1", title: "deploy smoke turn canary" }]}
      />,
    );

    expect(screen.getByTestId("composer-plus-menu-content")).toBe(contentBefore);
    expect(screen.getByTestId("composer-menu-goal")).toBe(goalBefore);
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });
});

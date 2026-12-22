import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type AppDeepLinksInput, useAppDeepLinks } from "../../hooks/useAppDeepLinks";
import { useActiveSessionAgentSync } from "../../hooks/useAppSessionEffects";
import type { UseChatSocket } from "../../hooks/useChatSocket";
import { DEFAULT_AGENT, PRESET_STARTERS, agentFromApiRow } from "../../lib/agents";
import { createMemoryAuthSession } from "../../lib/authSession";
import { ADMIN_PAGE_METAS } from "../routesMeta";

const { mockUseAdminRoute, mockGetGovernanceOverview } = vi.hoisted(() => ({
  mockUseAdminRoute: vi.fn(),
  mockGetGovernanceOverview: vi.fn(),
}));

vi.mock("../../hooks/useInbox", () => ({
  useInbox: () => ({ unreadCount: 0, refreshUnread: vi.fn(), setUnreadCount: vi.fn() }),
}));

vi.mock("../../hooks/useIdentityModelCatalog", () => ({
  useIdentityModelCatalog: () => {},
}));

vi.mock("../../lib/api/governanceApi", () => ({
  getGovernanceOverview: (...args: unknown[]) => mockGetGovernanceOverview(...args),
}));

vi.mock("../router", () => ({
  useAdminRoute: (...args: unknown[]) => mockUseAdminRoute(...args),
}));

vi.mock("../registry", async () => {
  const meta = await vi.importActual<typeof import("../routesMeta")>("../routesMeta");
  const withStubComponent = (m: (typeof meta.ADMIN_PAGE_METAS)[number]) => ({
    ...m,
    Component: () => <div data-testid={`stub-page-${m.key}`}>{m.title}页面内容</div>,
  });
  const stubPages = meta.ADMIN_PAGE_METAS.map(withStubComponent);
  const stubGov = withStubComponent(meta.SELFHOST_GOVERNANCE_META);
  const stubGroups = meta.ADMIN_GROUP_ORDER.map((group) => ({
    group,
    pages: stubPages.filter((p) => p.group === group),
  }));
  return {
    ...meta,
    adminPages: stubPages,
    adminGroups: stubGroups,
    getAdminPage: (tab: string) => stubPages.find((p) => p.key === tab) ?? stubPages[0]!,
    getVisibleAdminPage: (tab: string, opts?: { selfhostGovernance?: boolean }) =>
      opts?.selfhostGovernance && tab === "governance"
        ? stubGov
        : (stubPages.find((p) => p.key === tab) ?? stubPages[0]!),
    getVisibleAdminGroups: (opts?: { selfhostGovernance?: boolean }) =>
      opts?.selfhostGovernance
        ? stubGroups.map((g) => (g.group === stubGov.group ? { ...g, pages: [...g.pages, stubGov] } : g))
        : stubGroups,
  };
});

import { ADMIN_NAV_SIMPLE_STORAGE_KEY, AdminShell } from "../AdminShell";
import {
  ADMIN_RECENT_TABS_STORAGE_KEY,
  AdminCommandPalette,
  AdminCopilotDrawer,
  AdminHubBar,
  AdvancedDetailsSection,
} from "../components";
import { ADMIN_COPILOT_PLAYBOOKS, ADMIN_EXPERT_SLUG } from "../lib/adminCopilotLaunch";

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  mockUseAdminRoute.mockReturnValue({ tab: "dashboard", navigate: vi.fn() });
});

afterEach(cleanup);

describe("AdminShell 简洁/完整双态侧栏", () => {
  test("默认开启简洁模式（5 个清爽分组），可一键切换完整高级菜单并持久化到 localStorage", () => {
    expect(ADMIN_PAGE_METAS).toHaveLength(34);
    render(<AdminShell user={null} onLogout={() => {}} />);

    const nav = screen.getByRole("navigation", { name: "管理导航" });
    expect(nav).toHaveAttribute("data-nav-mode", "simple");
    expect(within(nav).getByText("核心总览")).toBeInTheDocument();
    expect(within(nav).getByText("模型与额度")).toBeInTheDocument();
    expect(within(nav).getByText("财务与企业")).toBeInTheDocument();
    expect(within(nav).getByText("社区与用户")).toBeInTheDocument();
    expect(within(nav).getByText("系统与安全")).toBeInTheDocument();
    expect(within(nav).queryByText("远端服务池")).not.toBeInTheDocument();
    expect(within(nav).queryByText("积分流水")).not.toBeInTheDocument();

    const expandBtn = within(nav).getByRole("button", { name: /展开全部菜单（\+19）/ });
    fireEvent.click(expandBtn);

    expect(window.localStorage.getItem(ADMIN_NAV_SIMPLE_STORAGE_KEY)).toBe("0");
    expect(nav).toHaveAttribute("data-nav-mode", "full");
    expect(within(nav).getByText("远端服务池")).toBeInTheDocument();
    expect(within(nav).getByText("积分流水")).toBeInTheDocument();

    const collapseBtn = within(nav).getByRole("button", { name: "切回简洁导航" });
    fireEvent.click(collapseBtn);
    expect(window.localStorage.getItem(ADMIN_NAV_SIMPLE_STORAGE_KEY)).toBe("1");
    expect(nav).toHaveAttribute("data-nav-mode", "simple");
  });

  test("深链或 ⌘K 跳入低频高级页时，简洁侧栏临时附带当前页且主内容区展示聚合子导航条", () => {
    const navigate = vi.fn();
    mockUseAdminRoute.mockReturnValue({ tab: "ledger", navigate });
    render(<AdminShell user={null} onLogout={() => {}} />);

    const nav = screen.getByRole("navigation", { name: "管理导航" });
    expect(nav).toHaveAttribute("data-nav-mode", "simple");
    expect(within(nav).getByRole("button", { name: /积分流水/ })).toHaveAttribute("aria-current", "page");

    const hubBar = screen.getByTestId("admin-hub-bar");
    expect(within(hubBar).getByRole("button", { name: "积分流水" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(within(hubBar).getByRole("button", { name: "充值订单" }));
    expect(navigate).toHaveBeenCalledWith("orders");
  });
});

describe("AdminHubBar 聚合子导航条", () => {
  test("独立页不渲染，同聚合组 >=2 页时渲染胶囊切换并隔离未启用的自治治理", () => {
    const onNavigate = vi.fn();
    const { rerender } = render(<AdminHubBar currentTab="dashboard" onNavigate={onNavigate} />);
    expect(screen.queryByTestId("admin-hub-bar")).not.toBeInTheDocument();

    rerender(<AdminHubBar currentTab="audit" onNavigate={onNavigate} selfhostGovernance={false} />);
    const bar = screen.getByTestId("admin-hub-bar");
    expect(within(bar).getByRole("button", { name: "安全与操作记录" })).toHaveAttribute("aria-current", "page");
    expect(within(bar).getByRole("button", { name: "违规与申诉" })).toBeInTheDocument();
    expect(within(bar).queryByRole("button", { name: "自治治理" })).not.toBeInTheDocument();

    rerender(<AdminHubBar currentTab="audit" onNavigate={onNavigate} selfhostGovernance />);
    expect(within(screen.getByTestId("admin-hub-bar")).getByRole("button", { name: "自治治理" })).toBeInTheDocument();
  });
});

describe("AdminCommandPalette (⌘K) 与 AdminCopilotDrawer", () => {
  test("Ctrl+K 唤起快捷面板，支持白话关键词搜出低频页跳转，也支持直接把需求交给 AI 运维专家", () => {
    const navigate = vi.fn();
    mockUseAdminRoute.mockReturnValue({ tab: "dashboard", navigate });
    render(<AdminShell user={null} onLogout={() => {}} />);

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = screen.getByRole("combobox", { name: "搜索管理功能" });

    fireEvent.change(input, { target: { value: "容器重启" } });
    const containerOption = screen.getByRole("option", { selected: true });
    expect(containerOption).toHaveTextContent("容器");
    expect(containerOption).toHaveTextContent("高级");
    fireEvent.click(containerOption);
    expect(navigate).toHaveBeenCalledWith("containers");
    expect(screen.queryByRole("combobox", { name: "搜索管理功能" })).not.toBeInTheDocument();

    const onLaunch = vi.fn();
    render(
      <AdminCommandPalette
        open
        onOpenChange={() => {}}
        onNavigate={() => {}}
        onLaunchExpert={onLaunch}
      />,
    );
    const paletteInput = screen.getByRole("combobox", { name: "搜索管理功能" });
    fireEvent.change(paletteInput, { target: { value: "排查昨天掉单情况" } });
    fireEvent.click(screen.getByRole("option", { name: /交给 AI 运维专家处理/ }));
    expect(onLaunch).toHaveBeenCalledWith("排查昨天掉单情况");
  });

  test("⌘K 空查询置顶「最近访问」去重展示并支持「快捷操作」搜索与防静止鼠标抢焦点", () => {
    window.localStorage.setItem(ADMIN_RECENT_TABS_STORAGE_KEY, JSON.stringify(["orders", "ledger"]));
    const onCycleTheme = vi.fn();
    const onToggleNavSimple = vi.fn();
    render(
      <AdminCommandPalette
        open
        onOpenChange={() => {}}
        onNavigate={() => {}}
        onCycleTheme={onCycleTheme}
        onToggleNavSimple={onToggleNavSimple}
        navSimple
      />,
    );

    expect(screen.getByText("最近访问")).toBeInTheDocument();
    expect(screen.getByText("快捷操作")).toBeInTheDocument();
    const options = screen.getAllByRole("option");
    expect(options[0]).toHaveTextContent("订单");
    expect(options[1]).toHaveTextContent("积分流水");
    // 最近访问与常用页面去重：仅出现一次「订单」
    expect(options.filter((el) => el.getAttribute("data-item-id")?.endsWith(":orders"))).toHaveLength(1);

    // 键盘下移后，静止同坐标 mouseMove 不应抢回焦点
    const input = screen.getByRole("combobox", { name: "搜索管理功能" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(options[1]).toHaveAttribute("aria-selected", "true");
    fireEvent.mouseMove(options[0]!, { clientX: 100, clientY: 100 });
    expect(options[1]).toHaveAttribute("aria-selected", "true");

    // 搜索命中快捷操作
    fireEvent.change(input, { target: { value: "切主题" } });
    fireEvent.click(screen.getByRole("option", { name: /切换主题外观/ }));
    expect(onCycleTheme).toHaveBeenCalledTimes(1);
  });

  test("AI 运维专家抽屉展示 5 大高频剧本卡片、按当前页置顶推荐并关闭保留未提交草稿", () => {
    const onLaunch = vi.fn();
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <AdminCopilotDrawer open activeTab="pools" onOpenChange={onOpenChange} onLaunch={onLaunch} />,
    );

    for (const pb of ADMIN_COPILOT_PLAYBOOKS) {
      expect(screen.getByText(pb.title)).toBeInTheDocument();
    }
    const playbookButtons = screen.getAllByTestId(/^admin-copilot-playbook-/);
    expect(playbookButtons[0]).toHaveAttribute("data-testid", "admin-copilot-playbook-recover-cooldown-pools");
    expect(within(playbookButtons[0]!).getByText("当前页推荐")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId(`admin-copilot-playbook-${ADMIN_COPILOT_PLAYBOOKS[0]!.id}`));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onLaunch).toHaveBeenCalledWith(ADMIN_COPILOT_PLAYBOOKS[0]!.prompt);

    const textarea = screen.getByLabelText("自定义运维指令");
    fireEvent.change(textarea, { target: { value: "  查看当前冷却中的订阅号池  " } });
    // 关闭再打开抽屉保留草稿
    rerender(<AdminCopilotDrawer open={false} activeTab="pools" onOpenChange={onOpenChange} onLaunch={onLaunch} />);
    rerender(<AdminCopilotDrawer open activeTab="pools" onOpenChange={onOpenChange} onLaunch={onLaunch} />);
    expect(screen.getByLabelText("自定义运维指令")).toHaveValue("  查看当前冷却中的订阅号池  ");

    fireEvent.click(screen.getByRole("button", { name: "交给专家处理" }));
    expect(onLaunch).toHaveBeenCalledWith("查看当前冷却中的订阅号池");
    // 提交成功后清空草稿
    expect(screen.getByLabelText("自定义运维指令")).toHaveValue("");
  });

  test("components barrel 统一导出 AdvancedDetailsSection 等新增组件并默认去重按需展开徽章", () => {
    render(
      <AdvancedDetailsSection title="底层指标明细" hint="原始指标详情">
        <div>Prometheus 原始计数</div>
      </AdvancedDetailsSection>,
    );
    expect(screen.queryByText("按需展开")).not.toBeInTheDocument();
    expect(screen.getByText("原始指标详情")).toHaveAttribute("title", "原始指标详情");
    expect(screen.queryByText("Prometheus 原始计数")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /底层指标明细/ }));
    expect(screen.getByText("Prometheus 原始计数")).toBeInTheDocument();
  });
});

describe("跨端专家唤起（管理后台 → 工作台平台运维专家）", () => {
  test("useAppDeepLinks 消费 source=admin 待跑指令时写入 oc_v5_pending_agent 并弹出运维工作台提示", () => {
    const auth = createMemoryAuthSession(() => {}, "tok");
    const handleNew = vi.fn();
    const setComposerPrefill = vi.fn();
    const toast = vi.fn();
    window.sessionStorage.setItem(
      "oc_v5_pending_case",
      JSON.stringify({
        starterPrompt: "请执行今日平台健康体检",
        source: "admin",
        agentId: ADMIN_EXPERT_SLUG,
      }),
    );

    const baseInput: AppDeepLinksInput = {
      auth: null,
      resolvedIdentity: null,
      setCatalogOwner: vi.fn(),
      authRef: { current: auth },
      authed: true,
      confirmDialog: vi.fn(),
      demo: false,
      handleNew,
      inWorkspace: true,
      publicCfgRetryNonce: 0,
      refreshMe: vi.fn(async () => {}),
      routingEnabled: true,
      setComposerPrefill,
      setLockedModels: vi.fn(),
      setModelPrefs: vi.fn(),
      setModels: vi.fn(),
      setModelsLoading: vi.fn(),
      setMyAgents: vi.fn(),
      setPreferenceEffort: vi.fn(),
      setPublicCfg: vi.fn(),
      setPublicCfgRetryNonce: vi.fn(),
      toast,
      user: null,
      view: "app",
    };

    renderHook(() => useAppDeepLinks({ ...baseInput, user: { id: 3, email: "admin@congjian.ai", role: "admin" } as never }));

    expect(window.sessionStorage.getItem("oc_v5_pending_case")).toBeNull();
    const pendingRaw = window.sessionStorage.getItem("oc_v5_pending_agent");
    expect(pendingRaw).not.toBeNull();
    expect(JSON.parse(pendingRaw!)).toEqual(
      expect.objectContaining({
        agentId: ADMIN_EXPERT_SLUG,
        userId: "3",
        nonce: expect.any(String),
      }),
    );
    expect(handleNew).toHaveBeenCalledTimes(1);
    expect(setComposerPrefill).toHaveBeenCalledWith(
      expect.objectContaining({ text: "请执行今日平台健康体检" }),
    );
    expect(toast).toHaveBeenCalledWith(
      "已为你切换到运维工作台并带入指令，确认后点击发送即可执行",
      "info",
    );
  });

  test("useActiveSessionAgentSync 仅在目标空白草稿与原发起用户上切到平台运维专家；离开草稿后晚到目录绝不篡改其它活动会话", () => {
    expect(PRESET_STARTERS[ADMIN_EXPERT_SLUG]).toHaveLength(3);
    const opsAgent = agentFromApiRow({
      id: ADMIN_EXPERT_SLUG,
      name: "平台运维专家",
      avatarEmoji: "🛠️",
      installed: true,
      preset: true,
    });
    const codingAgent = agentFromApiRow({
      id: "coding-assistant",
      name: "编程专家",
      avatarEmoji: "💻",
      installed: true,
      preset: true,
    });
    expect(opsAgent.starters).toEqual(PRESET_STARTERS[ADMIN_EXPERT_SLUG]);

    // 场景 1：停留在空白草稿（activeId === undefined）等目录到达 → 切换草稿专家且不调 switchAgent
    window.sessionStorage.setItem(
      "oc_v5_pending_agent",
      JSON.stringify({ agentId: ADMIN_EXPERT_SLUG, userId: "3", nonce: "n-1" }),
    );
    const setAgent = vi.fn();
    const switchAgent = vi.fn();
    const chat = { switchAgent } as unknown as UseChatSocket;

    const { rerender } = renderHook(
      ({
        myAgents,
        activeId,
        userId,
      }: {
        myAgents: (typeof DEFAULT_AGENT)[];
        activeId?: string;
        userId?: string;
      }) =>
        useActiveSessionAgentSync({
          demo: false,
          userId,
          activeId,
          activeSessAgentId: activeId ? "coding-assistant" : undefined,
          agent: DEFAULT_AGENT,
          myAgents,
          chat,
          setAgent,
        }),
      {
        initialProps: {
          myAgents: [DEFAULT_AGENT],
          activeId: undefined as string | undefined,
          userId: "3" as string | undefined,
        },
      },
    );

    // 列表尚未拉回（仅含默认 main）时不得提前删掉待切换键
    expect(window.sessionStorage.getItem("oc_v5_pending_agent")).not.toBeNull();
    expect(setAgent).not.toHaveBeenCalled();

    rerender({ myAgents: [DEFAULT_AGENT, opsAgent], activeId: undefined, userId: "3" });
    expect(window.sessionStorage.getItem("oc_v5_pending_agent")).toBeNull();
    expect(setAgent).toHaveBeenCalledWith(opsAgent);
    expect(switchAgent).not.toHaveBeenCalled();

    // 场景 2：目录晚到前管理员从空白草稿切到了另一在途会话 sess-busy → 立即取消待切换意图，绝不触碰 sess-busy
    setAgent.mockClear();
    switchAgent.mockClear();
    window.sessionStorage.setItem(
      "oc_v5_pending_agent",
      JSON.stringify({ agentId: ADMIN_EXPERT_SLUG, userId: "3", nonce: "n-2" }),
    );
    rerender({ myAgents: [DEFAULT_AGENT], activeId: undefined, userId: "3" });
    expect(window.sessionStorage.getItem("oc_v5_pending_agent")).not.toBeNull();

    // 管理员在目录返回前点开已有非默认专家会话 sess-busy（此时目录仍未就绪，也不得回退为 main 或中断回合）
    rerender({ myAgents: [DEFAULT_AGENT], activeId: "sess-busy", userId: "3" });
    expect(window.sessionStorage.getItem("oc_v5_pending_agent")).toBeNull();
    expect(switchAgent).not.toHaveBeenCalled();

    // 随后专家目录到达，不得将 sess-busy 改成平台运维专家或调 switchAgent 中断回合
    rerender({ myAgents: [DEFAULT_AGENT, opsAgent, codingAgent], activeId: "sess-busy", userId: "3" });
    expect(setAgent).not.toHaveBeenCalledWith(opsAgent);
    expect(switchAgent).not.toHaveBeenCalled();

    // 场景 3：用户不匹配（跨账号残留）→ 立即清除且不切换
    window.sessionStorage.setItem(
      "oc_v5_pending_agent",
      JSON.stringify({ agentId: ADMIN_EXPERT_SLUG, userId: "3", nonce: "n-3" }),
    );
    rerender({ myAgents: [DEFAULT_AGENT, opsAgent], activeId: undefined, userId: "99" });
    expect(window.sessionStorage.getItem("oc_v5_pending_agent")).toBeNull();
    expect(setAgent).not.toHaveBeenCalledWith(opsAgent);
  });
});

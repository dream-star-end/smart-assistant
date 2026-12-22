import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { setDeveloperModeEnabled } from "../../lib/developerMode";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import { taskboardApi } from "../../lib/taskboard";
import type { AuthSession } from "../../lib/types";
import { expectAriaControlsResolvable } from "../../test/ariaControls";
import { ToastProvider, TooltipProvider } from "../ui";
import { _resetAutoDreamRunningForTest } from "./MemoryContextHealthCard";
import {
  MemoryWorkspaceView,
  type MemoryWorkspaceViewProps,
} from "./MemoryWorkspaceView";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok");
const defaultAgents = [
  { id: "main", name: "全能助手" },
  { id: "coder", name: "编程助手" },
];

function openDropdown(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
}

function renderView(props: Partial<MemoryWorkspaceViewProps> = {}) {
  return render(
    <TooltipProvider>
      <ToastProvider>
        <MemoryWorkspaceView
          auth={auth}
          agentId="main"
          agents={defaultAgents}
          {...props}
        />
      </ToastProvider>
    </TooltipProvider>,
  );
}

beforeEach(() => {
  _resetAutoDreamRunningForTest();
  vi.spyOn(api, "getMemoryIndex").mockResolvedValue({
    kind: "index",
    text: "<!-- oc-memdir-index v1 -->\n- [深色模式偏好](memory/pref-dark.md)",
    files: [
      {
        file: "pref-dark.md",
        name: "深色模式偏好",
        description: "喜欢深色模式与简洁回答",
        type: "user",
        mtimeMs: Date.now() - 3_600_000,
        size: 120,
      },
    ],
    version: "idx1",
  });
  vi.spyOn(api, "getAutoDreamReport").mockResolvedValue({
    status: "idle",
    pendingSessions: 0,
  });
  vi.spyOn(api, "getPreferences").mockResolvedValue({
    prefs: { auto_dream_enabled: true },
    features: {
      auto_dream: {
        eligible: true,
        available: true,
        enabled: true,
        effective: true,
        legacy_enabled: true,
        minimum_plan_code: "pro",
        min_interval_hours: 24,
        min_new_sessions: 3,
      },
    },
  });
  vi.spyOn(api, "getContextHealth").mockResolvedValue({
    agentId: "main",
    generatedAt: new Date().toISOString(),
    status: "healthy",
    totalBytes: 120,
    reclaimableBytes: 0,
    slots: [],
    summary: {
      coreMemoryCount: 1,
      coreMemoryBytes: 120,
      coreMemoryIndexBytes: 80,
      expiredMemoryCount: 0,
      oversizedMemoryCount: 0,
      activeSkillCount: 0,
      activeSkillBytes: 0,
      coldSkillCount: 0,
      oversizedSkillCount: 0,
      skillHistoryCount: 0,
      skillHistoryBytes: 0,
      claudeMdBytes: 0,
      userMdBytes: 0,
      archivalCount: 0,
      archivalBytes: 0,
      staleArchivalCount: 0,
      archivedMemoryCount: 0,
      archivedSkillCount: 0,
    },
    slimCandidates: [],
    recentRuns: [],
  });
  vi.spyOn(api, "listArchivedMemories").mockResolvedValue({ items: [] });
  vi.spyOn(api, "listArchivedSkills").mockResolvedValue({ items: [] });
  vi.spyOn(api, "getMemory").mockResolvedValue({
    target: "user",
    text: "称呼：Alice\n偏好：直接给结论",
    version: "u1",
    limit: 4000,
  });
  vi.spyOn(api, "getMemoryUsage").mockResolvedValue({
    window: { days: 30, from: new Date(0).toISOString(), to: new Date().toISOString() },
    totals: { events: 6, sessions: 2, hits: 3, noMatch: 1, errors: 0, denied: 0, freshnessGaps: 0 },
    byOperation: [
      {
        operation: "core_search",
        memoryType: "core",
        events: 4,
        sessions: 2,
        hits: 3,
        noMatch: 1,
        p50Ms: 80,
        p95Ms: 210,
      },
    ],
    recentSessions: [],
  });
  vi.spyOn(taskboardApi, "listProjects").mockResolvedValue([
    {
      id: "proj-1",
      key: "OCV5",
      name: "V5 体验重构",
      description: "",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      archivedAt: null,
    } as never,
  ]);
  vi.spyOn(taskboardApi, "listProjectMemories").mockResolvedValue({
    projectId: "proj-1",
    official: [
      {
        projectId: "proj-1",
        slug: "pnpm-conventions",
        contentSha256: "abc",
        version: 1,
        content: "统一使用 pnpm 与 vitest",
        sourceAgent: "coder",
      },
    ],
    candidates: [],
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setDeveloperModeEnabled(false);
  _resetAutoDreamRunningForTest();
});

describe("MemoryWorkspaceView", () => {
  test("未登录态渲染简洁空态与登录 CTA，且不发起认证接口请求", () => {
    const onRequireLogin = vi.fn();
    const onOpenHelp = vi.fn();
    renderView({ auth: null, onRequireLogin, onOpenHelp });

    expect(screen.getByTestId("memory-workspace")).toHaveAttribute(
      "data-product-feature",
      PRODUCT_CAPABILITIES.memory.id,
    );
    expect(screen.getByRole("heading", { name: "记忆" })).toBeInTheDocument();
    expect(screen.getByText("登录后即可管理长期记忆")).toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(api.getMemoryIndex).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "去登录" }));
    expect(onRequireLogin).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "怎么用" }));
    expect(onOpenHelp).toHaveBeenCalledWith(PRODUCT_CAPABILITIES.memory.id);
  });

  test("渲染 3 个清晰互斥的一级 Tab（长期记忆 / 关于我 / 项目记忆），无运维大卡且不挂载运行手册", async () => {
    const onOpenMobileNav = vi.fn();
    const onExpandSidebar = vi.fn();
    const onOpenHelp = vi.fn();
    renderView({
      onOpenMobileNav,
      sidebarCollapsed: true,
      onExpandSidebar,
      onOpenHelp,
    });

    expect(screen.getByRole("heading", { name: "记忆" })).toBeInTheDocument();
    expect(await screen.findByText("深色模式偏好")).toBeInTheDocument();

    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["长期记忆 (1)", "关于我", "项目记忆"]);

    // 首屏无运维大卡与技能指标
    expect(screen.queryByTestId("context-health-summary-card")).not.toBeInTheDocument();
    expect(screen.queryByText(/已启用技能/)).not.toBeInTheDocument();
    expect(screen.queryByText(/本实例运行手册/)).not.toBeInTheDocument();

    // 顶栏状态胶囊与 + 记住主按钮
    await waitFor(() =>
      expect(screen.getByTestId("memory-automation-pill")).toHaveTextContent("自动学习记忆已开启"),
    );
    expect(screen.getByTestId("memory-quick-add")).toBeInTheDocument();

    expectAriaControlsResolvable();

    fireEvent.click(screen.getByRole("button", { name: "打开菜单" }));
    expect(onOpenMobileNav).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "展开侧栏" }));
    expect(onExpandSidebar).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "怎么用" }));
    expect(onOpenHelp).toHaveBeenCalledWith(PRODUCT_CAPABILITIES.memory.id);
  });

  test("多专家与非 main agentId 下不渲染切换器，长期记忆/关于我/项目记忆均统一读取 main 且页面零「智能体」残留", async () => {
    const { container } = renderView({ agentId: "coder" });

    expect(await screen.findByText("深色模式偏好")).toBeInTheDocument();
    expect(api.getMemoryIndex).toHaveBeenCalledWith(auth, "main");
    expect(api.getMemoryIndex).not.toHaveBeenCalledWith(auth, "coder");
    expect(screen.queryByLabelText("选择智能体")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("选择专家")).not.toBeInTheDocument();
    expect(screen.queryByTestId("memory-mobile-agent-bar")).not.toBeInTheDocument();
    expect(container.textContent).not.toContain("智能体");

    // 切到「关于我」
    fireEvent.click(screen.getByRole("tab", { name: "关于我" }));
    expect(await screen.findByDisplayValue(/称呼：Alice/)).toBeInTheDocument();
    expect(api.getMemory).toHaveBeenCalledWith(auth, "main", "user");
    expect(screen.getByText("所有专家共享 · 已同步")).toBeInTheDocument();
    expect(container.textContent).not.toContain("智能体");

    // 切到「项目记忆」
    fireEvent.click(screen.getByRole("tab", { name: "项目记忆" }));
    expect(await screen.findByText("pnpm-conventions")).toBeInTheDocument();
    expect(screen.getByText(/专家：coder/)).toBeInTheDocument();
    expect(container.textContent).not.toContain("智能体");
    expectAriaControlsResolvable();
  });

  test("单专家与未传 agents 时同样不显示切换器并统一请求 main", async () => {
    renderView({ agentId: "coder", agents: [{ id: "main", name: "全能助手" }] });
    expect(await screen.findByText("深色模式偏好")).toBeInTheDocument();
    expect(api.getMemoryIndex).toHaveBeenCalledWith(auth, "main");
    expect(screen.queryByLabelText("选择智能体")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("选择专家")).not.toBeInTheDocument();
  });

  test("默认隐藏命中统计与诊断（p50/p95 与原始索引）及 YAML 源码模式；开启开发者模式后才展示", async () => {
    vi.spyOn(api, "getMemoryFile").mockResolvedValue({
      content: "---\nname: 深色模式偏好\ndescription: 喜欢深色模式与简洁回答\ntype: user\n---\n\n请优先简洁回答。",
      version: "f1",
    });

    renderView({ agentId: "coder" });
    await screen.findByText("深色模式偏好");

    // 点击状态胶囊 → 打开 MemoryAutomationModal
    fireEvent.click(screen.getByTestId("memory-automation-pill"));
    const autoModal = await screen.findByTestId("memory-automation-modal");
    expect(within(autoModal).getByText("已收纳记忆回收站")).toBeInTheDocument();
    expect(api.getContextHealth).toHaveBeenCalledWith(auth, "main", { scope: "memory" });
    expect(api.getAutoDreamReport).toHaveBeenCalledWith(auth, "main");
    expect(api.listArchivedSkills).not.toBeCalled();
    expect(screen.getByRole("dialog").textContent).not.toContain("智能体");
    expect(screen.getByRole("dialog").textContent).not.toContain("Auto-Dream");

    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByTestId("memory-automation-modal")).not.toBeInTheDocument());

    // 默认非开发者模式：⋯ 菜单不展示「命中统计与诊断」
    openDropdown(screen.getByTestId("memory-more-trigger"));
    expect(await screen.findByTestId("memory-more-automation-item")).toHaveTextContent(
      "自动学习记忆与回收站",
    );
    expect(screen.queryByRole("menuitem", { name: "命中统计与诊断" })).not.toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "Escape" });

    // 默认非开发者模式：记忆编辑抽屉隐藏「高级（查看/编辑源码）」与 YAML 源码模式
    fireEvent.click(screen.getByText("深色模式偏好"));
    const editDrawer = await screen.findByTestId("memory-detail-drawer");
    await within(editDrawer).findByDisplayValue("请优先简洁回答。");
    expect(
      within(editDrawer).queryByRole("button", { name: /高级（查看\/编辑源码）/ }),
    ).not.toBeInTheDocument();

    // 开启开发者模式后：编辑抽屉展示源码切换，⋯ 菜单展示「命中统计与诊断」（含 p50/p95 与原始索引诊断）
    setDeveloperModeEnabled(true);
    const advBtn = await within(editDrawer).findByRole("button", { name: /高级（查看\/编辑源码）/ });
    fireEvent.click(advBtn);
    fireEvent.click(within(editDrawer).getByRole("switch"));
    expect(await within(editDrawer).findByLabelText("记忆源码")).toBeInTheDocument();
    fireEvent.click(within(editDrawer).getByRole("button", { name: "关闭抽屉" }));

    openDropdown(screen.getByTestId("memory-more-trigger"));
    expect(screen.queryByRole("menuitem", { name: /本实例运行手册/ })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("menuitem", { name: "命中统计与诊断" }));
    const usageDialog = await screen.findByRole("dialog");
    expect(within(usageDialog).getByText("命中统计与诊断")).toBeInTheDocument();
    expect(await within(usageDialog).findByText("核心检索")).toBeInTheDocument();
    expect(within(usageDialog).getByText("p50 80ms")).toBeInTheDocument();
    expect(within(usageDialog).getByText("p95 210ms")).toBeInTheDocument();
    expect(within(usageDialog).getByText("专家看到的记忆索引（只读）")).toBeInTheDocument();
    expect(within(usageDialog).getByText("75%")).toBeInTheDocument();
    expect(api.getMemoryUsage).toHaveBeenCalledWith(auth, "main", 30);
    expect(usageDialog.textContent).not.toContain("智能体");
  });

  test("点击顶栏「+ 记住」打开右侧新建抽屉，仅填内容即可保存（description 可留空且固定写入 main）", async () => {
    const putSpy = vi.spyOn(api, "putMemoryFile").mockResolvedValue({ ok: true, version: "v2" });
    renderView({ agentId: "coder" });
    await screen.findByText("深色模式偏好");

    fireEvent.click(screen.getByTestId("memory-quick-add"));
    const drawer = await screen.findByTestId("memory-create-drawer");
    expect(drawer.textContent).not.toContain("智能体");
    const bodyInput = within(drawer).getByPlaceholderText(/写下希望专家长期记住/);
    fireEvent.change(bodyInput, { target: { value: "每次提交前运行 vitest 单元测试" } });

    const submitBtn = within(drawer).getByRole("button", { name: "记住" });
    expect(submitBtn).toBeEnabled();
    fireEvent.click(submitBtn);

    await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(1));
    expect(putSpy.mock.calls[0][1]).toBe("main");
    expect(putSpy.mock.calls[0][3]).toContain("每次提交前运行 vitest 单元测试");
  });

  test("embedded=true 内嵌模式去掉 WorkspacePageShell 重复顶栏，支持 initialTab 默认打开「关于我」并保留工具条操作", async () => {
    renderView({ embedded: true, initialTab: "about-me" });

    expect(screen.getByTestId("memory-workspace")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "记忆" })).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "关于我" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByTestId("about-me-preview-card")).toBeInTheDocument();
    expect(screen.getByTestId("memory-automation-pill")).toBeInTheDocument();
    expect(screen.getByTestId("memory-more-trigger")).toBeInTheDocument();
    expect(screen.getByTestId("memory-quick-add")).toBeInTheDocument();
  });

  test("窄屏（<sm）顶栏外露「怎么用」问号按钮与主操作，仅将自动学习状态合入 ⋯ 菜单且不再渲染移动端切换条", async () => {
    const onOpenHelp = vi.fn();
    renderView({ onOpenHelp });
    expect(await screen.findByText("深色模式偏好")).toBeInTheDocument();

    // 不再渲染桌面端或移动端切换器
    expect(screen.queryByLabelText("选择智能体")).not.toBeInTheDocument();
    expect(screen.queryByTestId("memory-mobile-agent-bar")).not.toBeInTheDocument();

    const autoPill = screen.getByTestId("memory-automation-pill");
    expect(autoPill.className).toContain("hidden");
    expect(autoPill.className).toContain("sm:inline-flex");

    // 顶栏「怎么用」问号按钮在移动端（<sm）直接外露，与其余工作区一致
    const topHelpBtn = screen.getByRole("button", { name: "怎么用" });
    expect(topHelpBtn.className).not.toContain("hidden");
    expect(topHelpBtn.className).toContain("[@media(hover:none)]:size-11");
    fireEvent.click(topHelpBtn);
    expect(onOpenHelp).toHaveBeenCalledWith(PRODUCT_CAPABILITIES.memory.id);

    // 顶栏主按钮与 ⋯ 触发器在 <sm 保持可见
    expect(screen.getByTestId("memory-quick-add").className).not.toContain("hidden");
    expect(screen.getByTestId("memory-more-trigger").className).not.toContain("hidden");

    // ⋯ 菜单保留自动学习记忆状态指示，不再重复收纳「怎么用」
    await waitFor(() => expect(autoPill).toHaveTextContent("自动学习记忆已开启"));
    openDropdown(screen.getByTestId("memory-more-trigger"));
    const statusBadge = await screen.findByTestId("memory-more-automation-status");
    expect(statusBadge.className).toContain("sm:hidden");
    expect(statusBadge).toHaveTextContent("已开启");
    expect(screen.queryByTestId("memory-more-help-item")).not.toBeInTheDocument();
  });

  test("记住新内容抽屉具备 z-[var(--z-modal)] 层级，且自动学习记忆关闭态下弹窗顶部依然直观呈现开关卡片", async () => {
    vi.spyOn(api, "getPreferences").mockResolvedValue({
      prefs: { auto_dream_enabled: false },
      features: {
        auto_dream: {
          eligible: true,
          available: true,
          enabled: false,
          legacy_enabled: false,
          effective: false,
          minimum_plan_code: "pro",
          min_interval_hours: 24,
          min_new_sessions: 5,
        },
      },
    } as Awaited<ReturnType<typeof api.getPreferences>>);

    renderView();
    await screen.findByText("深色模式偏好");

    // 1. 「记住新内容」抽屉叠加在设置中心之上（z-[var(--z-modal)]）
    fireEvent.click(screen.getByTestId("memory-quick-add"));
    const createDrawer = await screen.findByTestId("memory-create-drawer");
    const sheetDialog = createDrawer.closest('[role="dialog"]');
    expect(sheetDialog?.className).toContain("z-[var(--z-modal)]");
    fireEvent.click(within(createDrawer).getByRole("button", { name: "关闭抽屉" }));

    // 2. 自动学习记忆关闭态下打开弹窗，顶部仍可见「自动学习记忆」开关卡与「已关闭」标识
    const autoPill = screen.getByTestId("memory-automation-pill");
    await waitFor(() => expect(autoPill).toHaveTextContent("自动学习记忆已关闭"));
    fireEvent.click(autoPill);
    const autoModal = await screen.findByTestId("memory-automation-modal");
    const toggleCard = await within(autoModal).findByTestId("auto-dream-toggle-card");
    expect(within(toggleCard).getByText("已关闭")).toBeInTheDocument();
    expect(within(toggleCard).getByRole("switch", { name: "自动学习记忆" })).toBeEnabled();
  });
});

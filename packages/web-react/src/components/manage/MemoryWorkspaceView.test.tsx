import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, ApiError } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { setDeveloperModeEnabled } from "../../lib/developerMode";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import { taskboardApi } from "../../lib/taskboard";
import type { AuthSession } from "../../lib/types";
import { expectAriaControlsResolvable } from "../../test/ariaControls";
import { ToastProvider, TooltipProvider } from "../ui";
import { MemoryUsageSection } from "./MemoryUsageSection";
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
  test("搜索直达全部记忆并可清除，个人及项目分区单独展示", async () => {
    renderView({ embedded: true });
    await screen.findByText("深色模式偏好");
    fireEvent.click(screen.getByRole("button", { name: "搜索记忆" }));
    const search = screen.getByRole("searchbox");
    expect(search).toHaveFocus();
    fireEvent.change(search, { target: { value: "不存在" } });
    expect(screen.getByText("没有匹配的记忆")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(screen.getByText("深色模式偏好")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "返回我的记忆" }));
    fireEvent.click(screen.getByRole("tab", { name: "做事习惯" }));
    expect(screen.getByText("还没有做事习惯")).toBeInTheDocument();
    expect(screen.queryByText("深色模式偏好")).not.toBeInTheDocument();
  });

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

  test("记忆花园展示三类入口与真实计数，无运维大卡且不挂载运行手册", async () => {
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
    expect(tabs).toHaveLength(3);
    expect(tabs[0]).toHaveAccessibleName("关于我");
    expect(tabs[1]).toHaveAccessibleName("做事习惯");
    expect(tabs[2]).toHaveAccessibleName("项目约定");
    expect(screen.getByRole("region", { name: "记忆概览" })).toHaveTextContent("已记住 1 条个人记忆");
    expect(tabs[0]).toHaveTextContent("1 条");
    expect(tabs[1]).toHaveTextContent("0 条");

    // 首屏无运维大卡与技能指标
    expect(screen.queryByTestId("context-health-summary-card")).not.toBeInTheDocument();
    expect(screen.queryByText(/已启用技能/)).not.toBeInTheDocument();
    expect(screen.queryByText(/本实例运行手册/)).not.toBeInTheDocument();

    expect(screen.getByRole("button", { name: "记忆设置" })).toHaveAttribute("aria-haspopup", "dialog");
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(api.getPreferences).not.toHaveBeenCalled();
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

    // 切到「关于我」：同页直接可见已记住的个人偏好与个人名片表单
    fireEvent.click(screen.getByRole("tab", { name: "关于我" }));
    expect(await screen.findByTestId("about-me-personal-memories")).toHaveTextContent("深色模式偏好");
    expect(await screen.findByDisplayValue(/称呼：Alice/)).toBeInTheDocument();
    expect(api.getMemory).toHaveBeenCalledWith(auth, "main", "user");
    expect(screen.getByText("所有专家共享 · 已同步")).toBeInTheDocument();
    expect(container.textContent).not.toContain("智能体");

    // 切到「项目记忆」
    fireEvent.click(screen.getByRole("tab", { name: "项目约定" }));
    expect(await screen.findByText("统一使用 pnpm 与 vitest")).toBeInTheDocument();
    expect(container.textContent).not.toContain("coder");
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

  test("记忆页无论是否处于开发者模式均不展示索引、原始文档和诊断", async () => {
    vi.spyOn(api, "getMemoryFile").mockResolvedValue({
      content: "---\nname: 深色模式偏好\ndescription: 喜欢深色模式与简洁回答\ntype: user\n---\n\n请优先简洁回答。",
      version: "f1",
    });

    renderView({ agentId: "coder" });
    await screen.findByText("深色模式偏好");

    // 使用偏好不加载整理记录或已收纳的私人数据。
    fireEvent.click(screen.getByTestId("memory-automation-pill"));
    const autoModal = await screen.findByTestId("memory-automation-modal");
    expect(within(autoModal).getByRole("tab", { name: "使用偏好" })).toHaveAttribute("aria-selected", "true");
    expect(api.getContextHealth).not.toHaveBeenCalled();
    expect(api.getAutoDreamReport).not.toHaveBeenCalled();
    expect(api.listArchivedMemories).not.toHaveBeenCalled();
    fireEvent.click(within(autoModal).getByRole("tab", { name: "最近变化" }));
    expect(await within(autoModal).findByText("暂无学习记录")).toBeInTheDocument();
    expect(api.listArchivedMemories).not.toHaveBeenCalled();
    fireEvent.click(within(autoModal).getByRole("tab", { name: "回收站" }));
    expect(await within(autoModal).findByText("记忆回收站为空")).toBeInTheDocument();
    expect(api.getContextHealth).toHaveBeenCalledWith(auth, "main", { scope: "memory" });
    expect(api.getAutoDreamReport).toHaveBeenCalledWith(auth, "main");
    expect(api.listArchivedSkills).not.toBeCalled();
    expect(screen.getByRole("dialog").textContent).not.toContain("智能体");
    expect(screen.getByRole("dialog").textContent).not.toContain("Auto-Dream");

    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByTestId("memory-automation-modal")).not.toBeInTheDocument());

    // 默认非开发者模式：⋯ 菜单不展示「命中统计与诊断」
    openDropdown(screen.getByTestId("memory-more-trigger"));
    expect(await screen.findByRole("menuitem", { name: "记忆回收站" })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "命中统计与诊断" })).not.toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "Escape" });

    // 默认非开发者模式：记忆编辑抽屉隐藏「高级（查看/编辑源码）」与 YAML 源码模式
    fireEvent.click(screen.getByText("深色模式偏好"));
    const editDrawer = await screen.findByTestId("memory-detail-drawer");
    await within(editDrawer).findByText("请优先简洁回答。");
    fireEvent.click(within(editDrawer).getByRole("button", { name: "修改记忆" }));
    await within(editDrawer).findByDisplayValue("请优先简洁回答。");
    expect(
      within(editDrawer).queryByRole("button", { name: /高级（查看\/编辑源码）/ }),
    ).not.toBeInTheDocument();

    setDeveloperModeEnabled(true);
    expect(within(editDrawer).queryByLabelText("记忆源码")).not.toBeInTheDocument();
    expect(editDrawer.textContent).not.toMatch(/pref-dark|查看原始|源码|索引/);
    fireEvent.click(within(editDrawer).getByRole("button", { name: "关闭抽屉" }));
    openDropdown(screen.getByTestId("memory-more-trigger"));
    await screen.findByRole("menuitem", { name: "最近变化" });
    expect(screen.queryByRole("menuitem", { name: /本实例运行手册|命中统计与诊断/ })).not.toBeInTheDocument();
    expect(api.getMemoryUsage).not.toHaveBeenCalled();
  });

  test("独立开发者诊断仍能解析原始统计，但不再属于用户记忆页", async () => {
    setDeveloperModeEnabled(true);
    const { container: usageDialog } = render(<TooltipProvider><MemoryUsageSection auth={auth} agentId="main" showDiagnostics /></TooltipProvider>);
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

  test("窄屏保留帮助与添加，在概览提供唯一设置入口，更多菜单直达最近变化及回收站", async () => {
    const onOpenHelp = vi.fn();
    renderView({ onOpenHelp });
    expect(await screen.findByText("深色模式偏好")).toBeInTheDocument();

    // 不再渲染桌面端或移动端切换器
    expect(screen.queryByLabelText("选择智能体")).not.toBeInTheDocument();
    expect(screen.queryByTestId("memory-mobile-agent-bar")).not.toBeInTheDocument();

    const autoPill = screen.getByTestId("memory-automation-pill");
    expect(autoPill).toBeVisible();
    expect(autoPill).toHaveAccessibleName("记忆设置");
    expect(screen.getAllByRole("button", { name: "记忆设置" })).toHaveLength(1);
    expect(screen.queryByText("自动学习")).not.toBeInTheDocument();

    // 顶栏「怎么用」问号按钮在移动端（<sm）直接外露，与其余工作区一致
    const topHelpBtn = screen.getByRole("button", { name: "怎么用" });
    expect(topHelpBtn.className).not.toContain("hidden");
    expect(topHelpBtn.className).toContain("[@media(hover:none)]:size-11");
    fireEvent.click(topHelpBtn);
    expect(onOpenHelp).toHaveBeenCalledWith(PRODUCT_CAPABILITIES.memory.id);

    // 顶栏主按钮与 ⋯ 触发器在 <sm 保持可见
    expect(screen.getByTestId("memory-quick-add").className).not.toContain("hidden");
    expect(screen.getByTestId("memory-more-trigger").className).not.toContain("hidden");

    openDropdown(screen.getByTestId("memory-more-trigger"));
    expect(await screen.findByRole("menuitem", { name: "记忆回收站" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "最近变化" })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: /记忆设置|自动学习/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId("memory-more-help-item")).not.toBeInTheDocument();
  });

  test("记住新内容抽屉具备 z-[var(--z-modal)] 层级，且关闭学习时仍能在设置中开启", async () => {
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

    // 2. 关闭状态直接由开关表达，不再堆叠状态徽标。
    const autoPill = screen.getByTestId("memory-automation-pill");
    expect(autoPill).toHaveAccessibleName("记忆设置");
    fireEvent.click(autoPill);
    const autoModal = await screen.findByTestId("memory-automation-modal");
    const toggleCard = await within(autoModal).findByTestId("auto-dream-toggle-card");
    expect(within(toggleCard).getByRole("switch")).not.toBeChecked();
    expect(within(toggleCard).getByRole("switch", { name: "自动记住新内容" })).toBeEnabled();
  });
});

test("增强整理仅在明确授权后请求开启，关闭只撤回该授权", async () => {
  const snapshot = (enabled: boolean) => ({
    prefs: { auto_dream_enabled: true, auto_dream_enhanced: enabled },
    features: { auto_dream: {
      eligible: true,
      available: true,
      effective: true,
      enabled: true,
      legacy_enabled: true,
      optimizer_enabled: false,
      enhanced_available: true,
      minimum_plan_code: "pro",
      min_interval_hours: 24,
      min_new_sessions: 3,
    } },
  });
  vi.mocked(api.getPreferences).mockResolvedValue(snapshot(false));
  const patch = vi.spyOn(api, "patchPreferences")
    .mockResolvedValueOnce(snapshot(true))
    .mockResolvedValueOnce(snapshot(false));
  renderView({ embedded: true });
  expect(screen.queryByText("增强整理")).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId("memory-automation-pill"));
  const details = await screen.findByRole("button", { name: /更多学习选项/ });
  expect(details).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("switch", { name: "增强整理" })).not.toBeInTheDocument();
  expect(screen.getByText(/按实际用量扣积分/)).toBeVisible();
  fireEvent.click(details);
  expect(details).toHaveAttribute("aria-expanded", "true");
  const toggle = await screen.findByRole("switch", { name: "增强整理" });
  expect(toggle).not.toBeChecked();
  fireEvent.click(toggle);
  expect(await screen.findByText(/允许使用额外的 AI 服务整理已授权的记忆片段/)).toBeInTheDocument();
  expect(patch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(patch).not.toHaveBeenCalled();
  fireEvent.click(toggle);
  fireEvent.click(await screen.findByRole("button", { name: "允许并开启" }));
  await waitFor(() => expect(toggle).toBeChecked());
  expect(patch).toHaveBeenNthCalledWith(1, auth, { auto_dream_enabled: true, auto_dream_enhanced: true });
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle).not.toBeChecked());
  expect(patch).toHaveBeenNthCalledWith(2, auth, { auto_dream_enhanced: false });
});

test("编辑项目约定保留元信息，冲突时保留草稿，成功后重新读取正式版本", async () => {
  const header = "---\nname: internal-tag\ntype: project\ndescription: 每周四交付\n---\n\n";
  const item = { projectId: "proj-1", slug: "report.md", version: 3, contentSha256: "sha3",
    content: header + "每周四交付", sourceSession: "private-session-id" };
  const newer = { ...item, version: 4, content: header + "每周五交付", contentSha256: "sha4" };
  vi.mocked(taskboardApi.listProjectMemories)
    .mockResolvedValueOnce({ projectId: "proj-1", official: [item], candidates: [] })
    .mockResolvedValue({ projectId: "proj-1", official: [newer], candidates: [] });
  const save = vi.spyOn(taskboardApi, "updateProjectMemory")
    .mockRejectedValueOnce(new Error("internal problem"))
    .mockResolvedValueOnce({ ok: true, official: newer });
  const { container } = renderView({ initialTab: "projects" });
  fireEvent.click(await screen.findByText("每周四交付"));
  const detail = await screen.findByTestId("project-memory-detail");
  expect(detail).toHaveTextContent("仅限V5 体验重构");
  expect(detail.textContent).not.toMatch(/internal-tag|private-session-id|report.md|sha3/);
  fireEvent.click(within(detail).getByRole("button", { name: "修改记忆" }));
  const input = within(detail).getByLabelText("修改约定内容");
  fireEvent.change(input, { target: { value: "每周五交付" } });
  fireEvent.click(within(detail).getByRole("button", { name: "保存修改" }));
  await within(detail).findByText("这次没有保存成功，请稍后重试。");
  expect(input).toHaveValue("每周五交付");
  expect(detail).not.toHaveTextContent("internal problem");
  fireEvent.click(within(detail).getByRole("button", { name: "保存修改" }));
  await waitFor(() => expect(within(container).getByText("每周五交付")).toBeInTheDocument());
  expect(save).toHaveBeenCalledWith(auth, "proj-1", "report.md", 3, header + "每周五交付", "sha3");
});

const active = {
  file: "garden.md", name: "周五例会", type: "feedback", description: "简短汇报",
  size: 120, mtimeMs: Date.now(),
};
const inactive = { ...active, paused: true as const, version: "paused-list" };

test("仅按需读取暂停列表，暂停后不再计数，核验原对话，恢复使用以详情版本为准", async () => {
  let paused = false;
  vi.mocked(api.getMemoryIndex).mockImplementation(async () => ({
    kind: "index" as const, text: "", pausedSupported: true, files: [paused ? inactive : active],
  }));
  const getPaused = vi.spyOn(api, "getPausedMemories").mockImplementation(async () => paused ? [inactive] : []);
  const detail = vi.spyOn(api, "getMemoryFile").mockImplementation(async (_auth, _agent, file, view) => ({
    file, paused: view === "paused", content: "总结本周计划", version: view === "paused" ? "v2" : "v1",
    sourceSessionId: "web-123", sourceSessionVerified: true,
  }));
  const change = vi.spyOn(api, "changeMemoryPause").mockImplementation(async (_auth, _agent, _file, action) => {
    paused = action === "pause";
  });
  const open = vi.fn();
  renderView({ embedded: true, memorySession: { canOpen: (id) => id === "web-123", open } });
  fireEvent.click(await screen.findByText("周五例会"));
  fireEvent.click(await screen.findByRole("button", { name: "查看原对话" }));
  expect(open).toHaveBeenCalledWith("web-123");
  expect(document.body.textContent).not.toContain("web-123");
  fireEvent.click(screen.getByRole("button", { name: "暂停使用" }));
  await waitFor(() => expect(screen.queryByText("周五例会")).not.toBeInTheDocument());
  expect(change).toHaveBeenCalledWith(auth, "main", active.file, "pause", "v1");
  expect(screen.getByRole("region", { name: "记忆概览" })).not.toHaveTextContent("已记住 1 条");
  expect(getPaused).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "查看全部" }));
  fireEvent.click(await screen.findByRole("button", { name: "查看已暂停的记忆" }));
  fireEvent.click(await screen.findByText("周五例会"));
  await screen.findByText("已暂停使用");
  expect(detail).toHaveBeenLastCalledWith(auth, "main", active.file, "paused");
  expect(screen.queryByRole("button", { name: "修改记忆" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "恢复使用" }));
  expect(await screen.findByText("还没有已暂停的记忆")).toBeInTheDocument();
  expect(change).toHaveBeenLastCalledWith(auth, "main", active.file, "resume", "v2");
  fireEvent.click(screen.getByRole("button", { name: "返回我的记忆" }));
  expect(await screen.findByText("周五例会")).toBeInTheDocument();
});

test("过期原件只允许确认后忘记；不可跳转的已核验来源只展示说明；冲突不误删同名记忆", async () => {
  vi.mocked(api.getMemoryIndex).mockResolvedValue({ kind: "index", text: "", pausedSupported: true, files: [] });
  vi.spyOn(api, "getPausedMemories").mockResolvedValue([{ ...inactive, expires: "2000-01-01" }]);
  vi.spyOn(api, "getMemoryFile").mockResolvedValue({
    file: active.file, paused: true, version: "v2", content: "总结本周计划",
    sourceSessionVerified: true, sourceSessionId: "web-unlisted",
  });
  const remove = vi.spyOn(api, "deleteMemoryFile");
  const change = vi.spyOn(api, "changeMemoryPause").mockRejectedValue(new ApiError({ status: 409, message: "server internals" }));
  renderView({ initialTab: "long-term", memorySession: { canOpen: () => false, open: vi.fn() } });
  fireEvent.click(await screen.findByRole("button", { name: "查看已暂停的记忆" }));
  fireEvent.click(await screen.findByText("周五例会"));
  await screen.findByText("来自对话");
  expect(screen.queryByText("查看原对话")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "恢复使用" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "忘记这条记忆" }));
  expect(change).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: "确认删除" }));
  expect(await screen.findByText(/记忆已变化，没有执行这次操作/)).toBeInTheDocument();
  expect(change).toHaveBeenCalledWith(auth, "main", active.file, "forget-paused", "v2");
  expect(remove).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toMatch(/server internals|web-unlisted/);
});

test("旧服务无暂停入口，来源标记不足时不跳转；保存冲突和覆盖失败都保留草稿", async () => {
  vi.spyOn(api, "getMemoryFile").mockResolvedValue({
    version: "v1", content: "---\nsource: chat\nsourceSessionId: web-z\n---\n\n原有正文", sourceSessionId: "web-z",
  });
  const put = vi.spyOn(api, "putMemoryFile")
    .mockResolvedValueOnce({ ok: false, conflict: { version: "v2", content: "另一次修改" } })
    .mockRejectedValueOnce(new Error("internal error"));
  const canOpen = vi.fn(() => true);
  renderView({ memorySession: { canOpen, open: vi.fn() } });
  fireEvent.click(await screen.findByText("深色模式偏好"));
  await screen.findByText("原有正文");
  expect(canOpen).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toMatch(/web-z|查看原对话|暂停使用/);
  fireEvent.click(screen.getByRole("button", { name: "修改记忆" }));
  const input = screen.getByDisplayValue("原有正文");
  fireEvent.change(input, { target: { value: "我的新输入" } });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  const overwrite = await screen.findByRole("button", { name: "用我的版本覆盖" });
  expect(input).toHaveValue("我的新输入");
  fireEvent.click(overwrite);
  await screen.findByText(/保存失败，修改仍保留/);
  expect(input).toHaveValue("我的新输入");
  expect(put).toHaveBeenLastCalledWith(auth, "main", "pref-dark.md", expect.stringContaining("我的新输入"), "v2");
  expect(document.body.textContent).not.toContain("internal error");
});

test("自动参考与自动学习独立，仅根据确认回执更新；失败不改状态", async () => {
  vi.mocked(api.getMemoryIndex).mockResolvedValue({
    kind: "index", text: "", files: [active], personalRecallEnabled: true,
  });
  const write = vi.spyOn(api, "setPersonalMemoryRecall")
    .mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("internal error"));
  const patch = vi.spyOn(api, "patchPreferences");
  renderView();
  await screen.findByText("周五例会");
  fireEvent.click(screen.getByTestId("memory-automation-pill"));
  const recall = await screen.findByRole("switch", { name: "参考已有记忆" });
  const learning = await screen.findByRole("switch", { name: "自动记住新内容" });
  await waitFor(() => expect(learning).toBeChecked());
  expect(screen.getAllByRole("switch")).toHaveLength(2);
  expectAriaControlsResolvable();
  expect(recall).toBeChecked();
  fireEvent.click(recall);
  await waitFor(() => expect(recall).not.toBeChecked());
  expect(write).toHaveBeenLastCalledWith(auth, false);
  fireEvent.click(recall);
  await waitFor(() => expect(write).toHaveBeenLastCalledWith(auth, true));
  await waitFor(() => expect(recall).toBeEnabled());
  expect(recall).not.toBeChecked();
  expect(learning).toBeChecked();
  expect(patch).not.toHaveBeenCalled();
});

test("暂停遭遇 423 时保持详情和生效状态，不自动重试", async () => {
  vi.spyOn(api, "getMemoryFile").mockResolvedValue({ paused: false, content: "未暂停", version: "v1" });
  const change = vi.spyOn(api, "changeMemoryPause").mockRejectedValue(
    new ApiError({ status: 423, message: "memory_busy" }),
  );
  renderView();
  fireEvent.click(await screen.findByText("深色模式偏好"));
  fireEvent.click(await screen.findByRole("button", { name: "暂停使用" }));
  expect(await screen.findByText("记忆正在使用中，请稍后重试。")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "暂停使用" })).toBeEnabled();
  expect(screen.getByText("未暂停")).toBeInTheDocument();
  expect(change).toHaveBeenCalledTimes(1);
  expect(api.getMemoryIndex).toHaveBeenCalledTimes(1);
});

test("更多菜单直达最近变化，过往失败不会显示为设置异常或承诺下次会话数量", async () => {
  vi.mocked(api.getAutoDreamReport).mockResolvedValue({
    status: "failed", pendingSessions: 39, lastReport: {
      status: "failed", sessionsReviewed: 8, finishedAt: new Date().toISOString(),
      created: [], updated: [], deleted: [], summary: "internal failure detail",
    },
  });
  renderView();
  await screen.findByText("深色模式偏好");
  openDropdown(screen.getByTestId("memory-more-trigger"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "最近变化" }));
  expect(await screen.findByText("本次参考了 8 个对话")).toBeVisible();
  expect(screen.getByText(/本次整理未完成/)).toBeVisible();
  expect(screen.queryByText(/39 个|internal failure/)).not.toBeInTheDocument();
  expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("tab", { name: "使用偏好" }));
  expect(screen.queryByText(/本次整理未完成/)).not.toBeInTheDocument();
  expect(await screen.findByRole("switch", { name: "自动记住新内容" })).toBeChecked();
});

test("部分来源待核实时只在最近变化说明，不把初筛数展示为学习承诺", async () => {
  vi.mocked(api.getAutoDreamReport).mockResolvedValue({
    status: "idle", pendingSessions: 39, pendingVerification: true, excludedSources: 16,
  });
  renderView();
  await screen.findByText("深色模式偏好");
  expect(screen.queryByText(/部分对话尚待核实/)).not.toBeInTheDocument();
  openDropdown(screen.getByTestId("memory-more-trigger"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "最近变化" }));
  expect(await screen.findByText(/部分对话尚待核实/)).toBeVisible();
  expect(screen.queryByText(/39 个|16 条/)).not.toBeInTheDocument();
});

test("停止记住新内容时一并撤回增强整理，不会改动已有记忆的参考授权", async () => {
  vi.mocked(api.getMemoryIndex).mockResolvedValue({
    kind: "index", text: "", files: [active], personalRecallEnabled: true,
  });
  vi.mocked(api.getPreferences).mockResolvedValue({
    prefs: { auto_dream_enabled: true, auto_dream_enhanced: true },
  });
  const recall = vi.spyOn(api, "setPersonalMemoryRecall");
  const patch = vi.spyOn(api, "patchPreferences").mockResolvedValue({
    prefs: { auto_dream_enabled: false, auto_dream_enhanced: false },
  });
  renderView();
  await screen.findByText("周五例会");
  fireEvent.click(screen.getByRole("button", { name: "记忆设置" }));
  expect(await screen.findByText("增强整理已开启")).toBeVisible();
  expect(screen.getAllByRole("switch")).toHaveLength(2);
  const learning = screen.getByRole("switch", { name: "自动记住新内容" });
  fireEvent.click(learning);
  await waitFor(() => expect(learning).not.toBeChecked());
  expect(screen.getByRole("switch", { name: "参考已有记忆" })).toBeChecked();
  expect(recall).not.toHaveBeenCalled();
  expect(patch).toHaveBeenCalledTimes(1);
  expect(patch).toHaveBeenCalledWith(auth, { auto_dream_enabled: false, auto_dream_enhanced: false });
});

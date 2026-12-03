import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { identityCompatApi } from "../../lib/identityCompat";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import type { AuthSession } from "../../lib/types";
import { expectAriaControlsResolvable } from "../../test/ariaControls";
import { ToastProvider, TooltipProvider } from "../ui";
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
  vi.spyOn(api, "getMemoryIndex").mockResolvedValue({
    kind: "index",
    text: "<!-- oc-memdir-index v1 -->",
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
  vi.spyOn(api, "getPreferences").mockResolvedValue({ prefs: {} });
  vi.spyOn(api, "getContextHealth").mockRejectedValue(new Error("disabled"));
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
  vi.spyOn(identityCompatApi, "getProjection").mockResolvedValue({
    schema: 1,
    userId: "u1",
    profiles: [],
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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

  test("仅渲染「核心记忆」「用户画像」2 个一级底线 Tab，不包含项目记忆/用量一级页签与项目选择器", async () => {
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
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["核心记忆", "用户画像"]);
    expect(screen.queryByRole("tab", { name: "项目记忆" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "用量" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/作用范围|项目范围/)).not.toBeInTheDocument();

    expect(await screen.findByText("深色模式偏好")).toBeInTheDocument();
    expectAriaControlsResolvable();

    // 移动端汉堡钮、侧栏展开钮与帮助按钮回调连通
    fireEvent.click(screen.getByRole("button", { name: "打开菜单" }));
    expect(onOpenMobileNav).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "展开侧栏" }));
    expect(onExpandSidebar).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "怎么用" }));
    expect(onOpenHelp).toHaveBeenCalledWith(PRODUCT_CAPABILITIES.memory.id);
  });

  test("切换「用户画像」Tab 时隐藏多智能体切换器并加载用户画像；支持键盘左右键切换", async () => {
    renderView();

    const picker = await screen.findByLabelText("选择智能体");
    expect(picker.closest(".oc-inline-select")).not.toBeNull();
    expect(await screen.findByText("深色模式偏好")).toBeInTheDocument();

    // 切换智能体会重新拉取对应 agent 的核心记忆
    fireEvent.change(picker, { target: { value: "coder" } });
    await waitFor(() => expect(api.getMemoryIndex).toHaveBeenCalledWith(auth, "coder"));

    // 键盘右键切到「用户画像」
    const coreTab = screen.getByRole("tab", { name: "核心记忆" });
    fireEvent.keyDown(coreTab, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "用户画像" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByLabelText("选择智能体")).not.toBeInTheDocument();
    expect(await screen.findByDisplayValue(/称呼：Alice/)).toBeInTheDocument();
    expectAriaControlsResolvable();
  });

  test("单智能体时不显示智能体切换器", async () => {
    renderView({ agents: [{ id: "main", name: "全能助手" }] });
    expect(await screen.findByText("深色模式偏好")).toBeInTheDocument();
    expect(screen.queryByLabelText("选择智能体")).not.toBeInTheDocument();
  });

  test("「更多 ⋯」下拉菜单可按需打开「记忆命中统计」与「本实例运行手册」弹窗", async () => {
    vi.spyOn(identityCompatApi, "getProjection").mockResolvedValue({
      schema: 1,
      userId: "u1",
      profiles: [
        {
          profile: {
            profileId: "p1",
            legacyAgentId: "old-main",
            canonicalAgentId: "main",
            localPersonaPath: "agents/old-main/CLAUDE.md",
            localSkillStorageId: "old-main",
          },
          readiness: "ready",
        },
      ],
    });

    renderView();
    await screen.findByText("深色模式偏好");

    // 打开「记忆命中统计」弹窗
    openDropdown(screen.getByTestId("memory-more-trigger"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "记忆命中统计" }));
    const usageDialog = await screen.findByRole("dialog");
    expect(within(usageDialog).getByText("记忆命中统计")).toBeInTheDocument();
    expect(await within(usageDialog).findByText("核心检索")).toBeInTheDocument();
    expect(within(usageDialog).getByText("75%")).toBeInTheDocument();

    fireEvent.click(within(usageDialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // 打开「本实例运行手册」弹窗
    openDropdown(screen.getByTestId("memory-more-trigger"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "本实例运行手册" }));
    const manualDialog = await screen.findByRole("dialog");
    expect(await within(manualDialog).findByRole("button", { name: "本实例运行手册" })).toBeInTheDocument();
  });

  test("无登记运行手册时打开「本实例运行手册」弹窗呈现友好空态而非空白", async () => {
    renderView();
    await screen.findByText("深色模式偏好");

    openDropdown(screen.getByTestId("memory-more-trigger"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "本实例运行手册" }));
    const dialog = await screen.findByRole("dialog");
    expect(
      await within(dialog).findByText("当前智能体没有独立的本地运行手册"),
    ).toBeInTheDocument();
  });
});

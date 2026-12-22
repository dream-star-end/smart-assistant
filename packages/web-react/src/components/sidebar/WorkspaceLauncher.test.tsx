import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import {
  SIDEBAR_MOBILE_WORKSPACE_COLLAPSED_STORAGE_KEY,
  SIDEBAR_WORKSPACE_COLLAPSED_STORAGE_KEY,
  WorkspaceLauncher,
  readWorkspaceCollapsed,
  writeWorkspaceCollapsed,
} from "./WorkspaceLauncher";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function makeCallbacks() {
  return {
    onOpenLibrary: vi.fn(),
    onOpenBoard: vi.fn(),
    onOpenStudio: vi.fn(),
    onOpenSites: vi.fn(),
    onOpenExperts: vi.fn(),
    onOpenSkills: vi.fn(),
    onOpenPlugins: vi.fn(),
  };
}

describe("WorkspaceLauncher（Manus 极简单列 + 低频入口默认折叠）", () => {
  it("无入口回调时返回 null", () => {
    const { container } = render(<WorkspaceLauncher isMobile={false} />);
    expect(container.firstChild).toBeNull();
  });

  it("常驻展示「资料库」「我的任务」单列扁平行，「更多工具」默认折叠且收起态保留当前页提示", () => {
    const cbs = makeCallbacks();
    const { container } = render(
      <WorkspaceLauncher
        isMobile={false}
        {...cbs}
        isLibraryActive
        isExpertsActive
      />,
    );

    // 统一 Manus 单色无框风格：无 2 列网格、无糖果色徽章、无悬浮卡片投影
    expect(container.querySelector(".grid-cols-2")).toBeNull();
    expect(container.querySelector("[class*='oc-ws-tone-']")).toBeNull();
    expect(container.querySelector(".oc-ws-card-elev")).toBeNull();

    // 高频常驻单列入口直接可见
    const library = screen.getByTestId("library-nav");
    const tasks = screen.getByTestId("taskboard-nav");
    expect(library).toHaveTextContent("资料库");
    expect(library).toHaveAttribute("data-product-control");
    expect(library).toHaveAttribute("aria-current", "page");
    expect(library).toHaveClass("bg-sidebar-active", "shadow-sidebar-active");

    expect(tasks).toHaveTextContent("我的任务");
    expect(tasks).toHaveAttribute("data-product-feature", PRODUCT_CAPABILITIES.taskboard.id);
    expect(tasks).not.toHaveAttribute("aria-current");

    // 低频轻分组默认折叠，收起态标题旁展示当前激活子项提示
    const group = screen.getByTestId("sidebar-group-workspace");
    const toggle = within(group).getByTestId("workspace-section-toggle");
    expect(group).toHaveAttribute("data-workspace-collapsed", "true");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent("更多工具");
    expect(toggle).toHaveTextContent("专家");
    expect(screen.queryByTestId("plugins-nav")).toBeNull();
    expect(screen.queryByTestId("skills-nav")).toBeNull();
    expect(screen.queryByTestId("plugins-skills-nav")).toBeNull();
    expect(screen.queryByTestId("sites-nav")).toBeNull();
    expect(screen.queryByTestId("experts-nav")).toBeNull();
  });

  it("点击「更多工具」展开为单列「插件 / 技能 / 网站 / 专家」并持久化，再点击收起", () => {
    const cbs = makeCallbacks();
    const onCollapsedChange = vi.fn();
    const { unmount } = render(
      <WorkspaceLauncher isMobile={false} {...cbs} onCollapsedChange={onCollapsedChange} />,
    );

    const toggle = screen.getByTestId("workspace-section-toggle");
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-collapsed",
      "true",
    );

    fireEvent.click(toggle);
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-collapsed",
      "false",
    );
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(localStorage.getItem(SIDEBAR_WORKSPACE_COLLAPSED_STORAGE_KEY)).toBe("0");
    expect(onCollapsedChange).toHaveBeenCalledTimes(1);
    expect(onCollapsedChange).toHaveBeenLastCalledWith(false);

    const studio = screen.getByTestId("studio-nav");
    const plugins = screen.getByTestId("plugins-nav");
    const skills = screen.getByTestId("skills-nav");
    const sites = screen.getByTestId("sites-nav");
    const experts = screen.getByTestId("experts-nav");
    expect(screen.queryByTestId("plugins-skills-nav")).toBeNull();
    expect(studio).toHaveTextContent("媒体工坊");
    expect(studio).toHaveAttribute("data-product-control");
    expect(plugins).toHaveTextContent("插件");
    expect(plugins).toHaveAttribute("data-product-feature", PRODUCT_CAPABILITIES.connectors.id);
    expect(skills).toHaveTextContent("技能");
    expect(skills).toHaveAttribute("data-product-feature", PRODUCT_CAPABILITIES.skills.id);
    expect(sites).toHaveTextContent("网站");
    expect(sites).toHaveAttribute("data-product-control");
    expect(experts).toHaveTextContent("专家");
    expect(experts).toHaveAttribute("data-product-feature", PRODUCT_CAPABILITIES.agents.id);

    // 卸载重建后保持持久化的展开态
    unmount();
    render(<WorkspaceLauncher isMobile={false} {...cbs} onCollapsedChange={onCollapsedChange} />);
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-collapsed",
      "false",
    );

    // 再次点击收起
    fireEvent.click(screen.getByTestId("workspace-section-toggle"));
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-collapsed",
      "true",
    );
    expect(localStorage.getItem(SIDEBAR_WORKSPACE_COLLAPSED_STORAGE_KEY)).toBe("1");
    expect(onCollapsedChange).toHaveBeenLastCalledWith(true);
  });

  it("「插件」与「技能」拆分为独立两行：各自维护激活态、收起态提示与回调分派", () => {
    writeWorkspaceCollapsed(false, false);
    const onOpenPlugins = vi.fn();
    const onOpenSkills = vi.fn();

    const { rerender } = render(
      <WorkspaceLauncher
        isMobile={false}
        onOpenPlugins={onOpenPlugins}
        onOpenSkills={onOpenSkills}
        isPluginsActive
      />,
    );
    const pluginsBtn = screen.getByTestId("plugins-nav");
    const skillsBtn = screen.getByTestId("skills-nav");
    expect(pluginsBtn).toHaveAttribute("aria-current", "page");
    expect(pluginsBtn).toHaveClass("bg-sidebar-active", "shadow-sidebar-active");
    expect(skillsBtn).not.toHaveAttribute("aria-current");
    fireEvent.click(pluginsBtn);
    expect(onOpenPlugins).toHaveBeenCalledTimes(1);
    expect(onOpenSkills).toHaveBeenCalledTimes(0);

    rerender(
      <WorkspaceLauncher
        isMobile={false}
        onOpenPlugins={onOpenPlugins}
        onOpenSkills={onOpenSkills}
        isSkillsActive
      />,
    );
    expect(screen.getByTestId("skills-nav")).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("skills-nav")).toHaveClass("bg-sidebar-active", "shadow-sidebar-active");
    expect(screen.getByTestId("plugins-nav")).not.toHaveAttribute("aria-current");
    fireEvent.click(screen.getByTestId("skills-nav"));
    expect(onOpenSkills).toHaveBeenCalledTimes(1);

    // 收起态应精准提示当前激活的独立子项「技能」
    fireEvent.click(screen.getByTestId("workspace-section-toggle"));
    expect(screen.getByTestId("workspace-section-toggle")).toHaveTextContent("· 技能");
  });

  it("移动端与桌面端折叠态存储键严格隔离，动态切换 isMobile 自动同步", () => {
    const cbs = makeCallbacks();
    const onCollapsedChange = vi.fn();
    writeWorkspaceCollapsed(false, false);
    writeWorkspaceCollapsed(true, true);

    const { rerender } = render(
      <WorkspaceLauncher isMobile={false} {...cbs} onCollapsedChange={onCollapsedChange} />,
    );
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-collapsed",
      "false",
    );

    rerender(<WorkspaceLauncher isMobile={true} {...cbs} onCollapsedChange={onCollapsedChange} />);
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-collapsed",
      "true",
    );
    expect(onCollapsedChange).toHaveBeenLastCalledWith(true);

    // 移动端展开只写移动端键，不影响桌面键
    fireEvent.click(screen.getByTestId("workspace-section-toggle"));
    expect(localStorage.getItem(SIDEBAR_MOBILE_WORKSPACE_COLLAPSED_STORAGE_KEY)).toBe("0");
    expect(localStorage.getItem(SIDEBAR_WORKSPACE_COLLAPSED_STORAGE_KEY)).toBe("0");

    rerender(<WorkspaceLauncher isMobile={false} {...cbs} onCollapsedChange={onCollapsedChange} />);
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-collapsed",
      "false",
    );
  });

  it("所有入口回调均可准确触发", () => {
    writeWorkspaceCollapsed(false, false);
    const cbs = makeCallbacks();
    const onOpenAutomations = vi.fn();
    render(<WorkspaceLauncher isMobile={false} {...cbs} onOpenAutomations={onOpenAutomations} />);

    fireEvent.click(screen.getByTestId("library-nav"));
    fireEvent.click(screen.getByTestId("taskboard-nav"));
    fireEvent.click(screen.getByTestId("automations-nav"));
    fireEvent.click(screen.getByTestId("studio-nav"));
    fireEvent.click(screen.getByTestId("plugins-nav"));
    fireEvent.click(screen.getByTestId("skills-nav"));
    fireEvent.click(screen.getByTestId("sites-nav"));
    fireEvent.click(screen.getByTestId("experts-nav"));

    expect(cbs.onOpenLibrary).toHaveBeenCalledTimes(1);
    expect(cbs.onOpenBoard).toHaveBeenCalledTimes(1);
    expect(onOpenAutomations).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("automations-nav")).toHaveAttribute("data-product-control");
    expect(cbs.onOpenStudio).toHaveBeenCalledTimes(1);
    expect(cbs.onOpenPlugins).toHaveBeenCalledTimes(1);
    expect(cbs.onOpenSkills).toHaveBeenCalledTimes(1);
    expect(cbs.onOpenSites).toHaveBeenCalledTimes(1);
    expect(cbs.onOpenExperts).toHaveBeenCalledTimes(1);
  });

  it("仅传入高频常驻入口时不渲染「更多工具」折叠分组", () => {
    render(
      <WorkspaceLauncher
        isMobile={false}
        onOpenLibrary={vi.fn()}
        onOpenBoard={vi.fn()}
      />,
    );

    expect(screen.getByTestId("library-nav")).toBeInTheDocument();
    expect(screen.getByTestId("taskboard-nav")).toBeInTheDocument();
    expect(screen.queryByTestId("sidebar-group-workspace")).toBeNull();
    expect(screen.queryByTestId("workspace-section-toggle")).toBeNull();
  });

  it("readWorkspaceCollapsed / writeWorkspaceCollapsed 默认折叠，非法值回退折叠", () => {
    expect(readWorkspaceCollapsed(false)).toBe(true);
    expect(readWorkspaceCollapsed(true)).toBe(true);

    localStorage.setItem(SIDEBAR_WORKSPACE_COLLAPSED_STORAGE_KEY, "invalid");
    localStorage.setItem(SIDEBAR_MOBILE_WORKSPACE_COLLAPSED_STORAGE_KEY, "unknown");
    expect(readWorkspaceCollapsed(false)).toBe(true);
    expect(readWorkspaceCollapsed(true)).toBe(true);

    writeWorkspaceCollapsed(false, false);
    writeWorkspaceCollapsed(true, true);
    expect(readWorkspaceCollapsed(false)).toBe(false);
    expect(readWorkspaceCollapsed(true)).toBe(true);
  });

  it("A-P1-2: 展示任务/插件待处理徽标与 99+ 截断，折叠态在「更多工具」旁聚合展示 6px 状态呼吸点", () => {
    const cbs = makeCallbacks();
    render(
      <WorkspaceLauncher
        isMobile={false}
        {...cbs}
        tasksBadgeCount={3}
        tasksBadgeTone="warning"
        pluginsBadgeCount={120}
        pluginsBadgeTone="danger"
      />,
    );

    const tasksBadge = screen.getByTestId("tasks-nav-badge");
    expect(tasksBadge).toHaveTextContent("3");
    expect(tasksBadge).toHaveAttribute("data-badge-tone", "warning");
    expect(screen.getByTestId("taskboard-nav")).toHaveAttribute(
      "aria-label",
      "我的任务（3 项待处理）",
    );

    // 折叠态在「更多工具」旁展示聚合 6px 状态呼吸点
    const dot = screen.getByTestId("workspace-collapsed-badge-dot");
    expect(dot).toHaveAttribute("data-badge-tone", "danger");
    expect(dot).toHaveClass("size-1.5", "rounded-full", "oc-alive-dot");

    // 展开后隐藏折叠态聚合点，在插件行展示 99+ 徽标
    fireEvent.click(screen.getByTestId("workspace-section-toggle"));
    expect(screen.queryByTestId("workspace-collapsed-badge-dot")).toBeNull();
    const pluginsBadge = screen.getByTestId("plugins-nav-badge");
    expect(pluginsBadge).toHaveTextContent("99+");
    expect(pluginsBadge).toHaveAttribute("data-badge-tone", "danger");
  });

  it("Shell-A-P2-2: 侧栏全部 6 个工作台导航项激活时统一使用 aria-current='page'", () => {
    writeWorkspaceCollapsed(false, false);
    const cbs = makeCallbacks();
    const { rerender } = render(
      <WorkspaceLauncher
        isMobile={false}
        {...cbs}
        isLibraryActive
        boardActive
        isStudioActive
        isPluginsActive
        isSkillsActive
        sitesActive
        isExpertsActive
      />,
    );

    const activeTestIds = [
      "library-nav",
      "taskboard-nav",
      "studio-nav",
      "plugins-nav",
      "skills-nav",
      "sites-nav",
      "experts-nav",
    ];
    for (const testId of activeTestIds) {
      expect(screen.getByTestId(testId)).toHaveAttribute("aria-current", "page");
    }

    rerender(<WorkspaceLauncher isMobile={false} {...cbs} />);
    for (const testId of activeTestIds) {
      expect(screen.getByTestId(testId)).not.toHaveAttribute("aria-current");
    }
  });

  it("所有侧栏工作区入口均使用 Solar 柔彩双色 SVG 图标并保留语义类与双层不透明度", () => {
    writeWorkspaceCollapsed(false, false);
    const cbs = makeCallbacks();
    render(<WorkspaceLauncher isMobile={false} {...cbs} isPluginsActive />);

    const expected: ReadonlyArray<readonly [string, string]> = [
      ["library-nav", "library"],
      ["taskboard-nav", "tasks"],
      ["studio-nav", "studio"],
      ["plugins-nav", "plugins"],
      ["skills-nav", "skills"],
      ["sites-nav", "sites"],
      ["experts-nav", "experts"],
    ];

    for (const [testId, iconName] of expected) {
      const btn = screen.getByTestId(testId);
      const svg = btn.querySelector(`svg[data-solar-icon="${iconName}"]`);
      expect(svg, `${testId} should render Solar icon ${iconName}`).not.toBeNull();
      expect(svg).toHaveAttribute("aria-hidden", "true");
      expect(svg).toHaveClass("oc-sb-solar-icon", `oc-sb-solar-${iconName}`);
      expect(svg?.querySelector('path[opacity="0.5"]')).not.toBeNull();
    }
  });
});

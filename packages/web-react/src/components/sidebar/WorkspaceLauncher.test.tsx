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
    expect(library).toHaveAttribute("aria-current", "true");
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
    expect(screen.queryByTestId("plugins-skills-nav")).toBeNull();
    expect(screen.queryByTestId("sites-nav")).toBeNull();
    expect(screen.queryByTestId("experts-nav")).toBeNull();
  });

  it("点击「更多工具」展开为单列「插件与技能 / 网站 / 专家」并持久化，再点击收起", () => {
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

    const pluginsSkills = screen.getByTestId("plugins-skills-nav");
    const sites = screen.getByTestId("sites-nav");
    const experts = screen.getByTestId("experts-nav");
    expect(pluginsSkills).toHaveTextContent("插件与技能");
    expect(pluginsSkills).toHaveAttribute("data-product-feature", PRODUCT_CAPABILITIES.connectors.id);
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

  it("「插件与技能」合并为 1 行：覆盖插件/技能任一激活态与回调分派", () => {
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
    const btn = screen.getByTestId("plugins-skills-nav");
    expect(btn).toHaveAttribute("aria-current", "page");
    expect(btn).toHaveClass("bg-sidebar-active", "shadow-sidebar-active");
    fireEvent.click(btn);
    expect(onOpenPlugins).toHaveBeenCalledTimes(1);

    rerender(
      <WorkspaceLauncher
        isMobile={false}
        onOpenPlugins={onOpenPlugins}
        onOpenSkills={onOpenSkills}
        isSkillsActive
      />,
    );
    expect(screen.getByTestId("plugins-skills-nav")).toHaveAttribute("aria-current", "page");
    fireEvent.click(screen.getByTestId("plugins-skills-nav"));
    expect(onOpenSkills).toHaveBeenCalledTimes(1);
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
    render(<WorkspaceLauncher isMobile={false} {...cbs} />);

    fireEvent.click(screen.getByTestId("library-nav"));
    fireEvent.click(screen.getByTestId("taskboard-nav"));
    fireEvent.click(screen.getByTestId("plugins-skills-nav"));
    fireEvent.click(screen.getByTestId("sites-nav"));
    fireEvent.click(screen.getByTestId("experts-nav"));

    expect(cbs.onOpenLibrary).toHaveBeenCalledTimes(1);
    expect(cbs.onOpenBoard).toHaveBeenCalledTimes(1);
    expect(cbs.onOpenPlugins).toHaveBeenCalledTimes(1);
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
});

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

describe("WorkspaceLauncher", () => {
  it("无入口回调时返回 null", () => {
    const { container } = render(<WorkspaceLauncher isMobile={false} />);
    expect(container.firstChild).toBeNull();
  });

  it("桌面端默认展开 2 列单色网格（6 项完整名称、无彩色糖果色类、正确激活态与语义属性）", () => {
    const cbs = makeCallbacks();
    const { container } = render(
      <WorkspaceLauncher
        isMobile={false}
        {...cbs}
        isLibraryActive
        isExpertsActive
      />,
    );

    const group = screen.getByTestId("sidebar-group-workspace");
    expect(group).toHaveAttribute("data-workspace-collapsed", "false");
    expect(within(group).getByText("工作台")).toBeInTheDocument();

    const toggle = within(group).getByTestId("workspace-section-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    // 统一单色克制风格：不再使用 6 色彩色图标徽章或悬浮白卡投影类
    expect(container.querySelector("[class*='oc-ws-tone-']")).toBeNull();
    expect(container.querySelector(".oc-ws-card-elev")).toBeNull();

    const library = within(group).getByTestId("library-nav");
    const tasks = within(group).getByTestId("taskboard-nav");
    const sites = within(group).getByTestId("sites-nav");
    const experts = within(group).getByTestId("experts-nav");
    const skills = within(group).getByTestId("skills-nav");
    const plugins = within(group).getByTestId("plugins-nav");

    expect(library).toHaveTextContent("资料库");
    expect(library).toHaveAttribute("data-product-control");
    expect(library).toHaveAttribute("aria-current", "true");
    expect(library).toHaveClass("bg-sidebar-active", "shadow-sidebar-active");

    expect(tasks).toHaveTextContent("我的任务");
    expect(tasks).toHaveAttribute("data-product-feature", PRODUCT_CAPABILITIES.taskboard.id);
    expect(tasks).not.toHaveAttribute("aria-current");

    expect(sites).toHaveTextContent("网站");
    expect(sites).toHaveAttribute("data-product-control");

    expect(experts).toHaveTextContent("专家");
    expect(experts).toHaveAttribute("data-product-feature", PRODUCT_CAPABILITIES.agents.id);
    expect(experts).toHaveAttribute("aria-current", "page");
    expect(experts).toHaveClass("bg-sidebar-active", "shadow-sidebar-active");

    expect(skills).toHaveTextContent("技能");
    expect(skills).toHaveAttribute("data-product-feature", PRODUCT_CAPABILITIES.skills.id);

    expect(plugins).toHaveTextContent("插件");
    expect(plugins).toHaveAttribute("data-product-feature", PRODUCT_CAPABILITIES.connectors.id);

    // 6 项时 3x2 对称，无末项横跨
    expect(plugins).not.toHaveClass("col-span-2");
  });

  it("移动端默认展开且折叠态存储键与桌面端严格隔离，收起时标题保留当前激活页提示", () => {
    localStorage.setItem(SIDEBAR_WORKSPACE_COLLAPSED_STORAGE_KEY, "1");
    const cbs = makeCallbacks();
    render(<WorkspaceLauncher isMobile={true} {...cbs} boardActive />);

    const group = screen.getByTestId("sidebar-group-workspace");
    const toggle = within(group).getByTestId("workspace-section-toggle");
    // 即使桌面端已收起，移动端默认仍展开 1 步直达
    expect(group).toHaveAttribute("data-workspace-collapsed", "false");
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    const tasks = within(group).getByTestId("taskboard-nav");
    expect(tasks).toHaveTextContent("我的任务");
    expect(tasks).toHaveAttribute("aria-current", "true");
    expect(tasks).toHaveClass("bg-sidebar-active", "shadow-sidebar-active");

    // 移动端收起只写移动端独立存储键，并显示当前激活项摘要
    fireEvent.click(toggle);
    expect(group).toHaveAttribute("data-workspace-collapsed", "true");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent("工作台");
    expect(toggle).toHaveTextContent("我的任务");
    expect(screen.queryByTestId("taskboard-nav")).toBeNull();
    expect(localStorage.getItem(SIDEBAR_MOBILE_WORKSPACE_COLLAPSED_STORAGE_KEY)).toBe("1");
    expect(localStorage.getItem(SIDEBAR_WORKSPACE_COLLAPSED_STORAGE_KEY)).toBe("1");

    // 再展开，桌面端键不受影响
    fireEvent.click(toggle);
    expect(localStorage.getItem(SIDEBAR_MOBILE_WORKSPACE_COLLAPSED_STORAGE_KEY)).toBe("0");
    expect(localStorage.getItem(SIDEBAR_WORKSPACE_COLLAPSED_STORAGE_KEY)).toBe("1");
  });

  it("点击切换收起/展开并持久化，同时触发 onCollapsedChange", () => {
    const cbs = makeCallbacks();
    const onCollapsedChange = vi.fn();
    const { unmount } = render(
      <WorkspaceLauncher isMobile={false} {...cbs} onCollapsedChange={onCollapsedChange} />,
    );

    const toggle = screen.getByTestId("workspace-section-toggle");
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-collapsed",
      "false",
    );

    fireEvent.click(toggle);
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-collapsed",
      "true",
    );
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(localStorage.getItem(SIDEBAR_WORKSPACE_COLLAPSED_STORAGE_KEY)).toBe("1");
    expect(onCollapsedChange).toHaveBeenCalledTimes(1);
    expect(onCollapsedChange).toHaveBeenLastCalledWith(true);

    // 卸载重建后保持持久化的收起态
    unmount();
    render(<WorkspaceLauncher isMobile={false} {...cbs} onCollapsedChange={onCollapsedChange} />);
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-collapsed",
      "true",
    );

    // 再次点击展开
    fireEvent.click(screen.getByTestId("workspace-section-toggle"));
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-collapsed",
      "false",
    );
    expect(localStorage.getItem(SIDEBAR_WORKSPACE_COLLAPSED_STORAGE_KEY)).toBe("0");
    expect(onCollapsedChange).toHaveBeenLastCalledWith(false);
  });

  it("动态切换 isMobile 时自动同步对应端存储键的折叠态", () => {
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

    rerender(<WorkspaceLauncher isMobile={false} {...cbs} onCollapsedChange={onCollapsedChange} />);
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-collapsed",
      "false",
    );
  });

  it("6 个入口回调均可准确触发", () => {
    const cbs = makeCallbacks();
    render(<WorkspaceLauncher isMobile={false} {...cbs} />);

    fireEvent.click(screen.getByTestId("library-nav"));
    fireEvent.click(screen.getByTestId("taskboard-nav"));
    fireEvent.click(screen.getByTestId("sites-nav"));
    fireEvent.click(screen.getByTestId("experts-nav"));
    fireEvent.click(screen.getByTestId("skills-nav"));
    fireEvent.click(screen.getByTestId("plugins-nav"));

    expect(cbs.onOpenLibrary).toHaveBeenCalledTimes(1);
    expect(cbs.onOpenBoard).toHaveBeenCalledTimes(1);
    expect(cbs.onOpenSites).toHaveBeenCalledTimes(1);
    expect(cbs.onOpenExperts).toHaveBeenCalledTimes(1);
    expect(cbs.onOpenSkills).toHaveBeenCalledTimes(1);
    expect(cbs.onOpenPlugins).toHaveBeenCalledTimes(1);
  });

  it("奇数项时末项横跨整行保持视觉对称", () => {
    render(
      <WorkspaceLauncher
        isMobile={false}
        onOpenLibrary={vi.fn()}
        onOpenBoard={vi.fn()}
        onOpenSites={vi.fn()}
      />,
    );

    expect(screen.getByTestId("library-nav")).not.toHaveClass("col-span-2");
    expect(screen.getByTestId("taskboard-nav")).not.toHaveClass("col-span-2");
    expect(screen.getByTestId("sites-nav")).toHaveClass("col-span-2");
  });

  it("readWorkspaceCollapsed / writeWorkspaceCollapsed 处理非法值回退默认展开", () => {
    expect(readWorkspaceCollapsed(false)).toBe(false);
    expect(readWorkspaceCollapsed(true)).toBe(false);

    localStorage.setItem(SIDEBAR_WORKSPACE_COLLAPSED_STORAGE_KEY, "invalid");
    localStorage.setItem(SIDEBAR_MOBILE_WORKSPACE_COLLAPSED_STORAGE_KEY, "unknown");
    expect(readWorkspaceCollapsed(false)).toBe(false);
    expect(readWorkspaceCollapsed(true)).toBe(false);

    writeWorkspaceCollapsed(false, true);
    writeWorkspaceCollapsed(true, false);
    expect(readWorkspaceCollapsed(false)).toBe(true);
    expect(readWorkspaceCollapsed(true)).toBe(false);
  });
});

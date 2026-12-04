import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import {
  SIDEBAR_MOBILE_WORKSPACE_MODE_STORAGE_KEY,
  SIDEBAR_WORKSPACE_MODE_STORAGE_KEY,
  WorkspaceLauncher,
  readWorkspaceMode,
  writeWorkspaceMode,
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

  it("桌面端默认渲染 Bento 态（6 张微卡全显示 + 完整名称 + 激活态类与语义属性）", () => {
    const cbs = makeCallbacks();
    render(
      <WorkspaceLauncher
        isMobile={false}
        {...cbs}
        isLibraryActive
        isExpertsActive
      />,
    );

    const group = screen.getByTestId("sidebar-group-workspace");
    expect(group).toHaveAttribute("data-workspace-mode", "bento");
    expect(within(group).getByText("工作台")).toBeInTheDocument();

    const toggle = within(group).getByTestId("workspace-mode-toggle");
    expect(toggle).toHaveTextContent("收为精简栏");
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    const library = within(group).getByTestId("library-nav");
    const tasks = within(group).getByTestId("taskboard-nav");
    const sites = within(group).getByTestId("sites-nav");
    const experts = within(group).getByTestId("experts-nav");
    const skills = within(group).getByTestId("skills-nav");
    const plugins = within(group).getByTestId("plugins-nav");

    expect(library).toHaveTextContent("资料库");
    expect(library).toHaveTextContent("文件与产物");
    expect(library).toHaveAttribute("data-product-control");
    expect(library).toHaveAttribute("aria-current", "true");
    expect(library).toHaveClass("bg-sidebar-active", "shadow-sidebar-active");

    expect(tasks).toHaveTextContent("我的任务");
    expect(tasks).toHaveTextContent("待办与定时");
    expect(tasks).toHaveAttribute("data-product-feature", PRODUCT_CAPABILITIES.taskboard.id);
    expect(tasks).not.toHaveAttribute("aria-current");

    expect(sites).toHaveTextContent("网站");
    expect(sites).toHaveTextContent("已部署应用");
    expect(sites).toHaveAttribute("data-product-control");

    expect(experts).toHaveTextContent("专家");
    expect(experts).toHaveTextContent("智能体团队");
    expect(experts).toHaveAttribute("data-product-feature", PRODUCT_CAPABILITIES.agents.id);
    expect(experts).toHaveAttribute("aria-current", "page");
    expect(experts).toHaveClass("bg-sidebar-active", "shadow-sidebar-active");

    expect(skills).toHaveTextContent("技能");
    expect(skills).toHaveTextContent("常用能力包");
    expect(skills).toHaveAttribute("data-product-feature", PRODUCT_CAPABILITIES.skills.id);

    expect(plugins).toHaveTextContent("插件");
    expect(plugins).toHaveTextContent("外部连接器");
    expect(plugins).toHaveAttribute("data-product-feature", PRODUCT_CAPABILITIES.connectors.id);

    // 6 项时 3x2 精致对称，无末项横跨
    expect(plugins).not.toHaveClass("col-span-2");
  });

  it("移动端默认渲染 Dock 态（1 步直达 + 独立 localStorage 键互不污染）", () => {
    localStorage.setItem(SIDEBAR_WORKSPACE_MODE_STORAGE_KEY, "bento");
    const cbs = makeCallbacks();
    render(<WorkspaceLauncher isMobile={true} {...cbs} boardActive />);

    const group = screen.getByTestId("sidebar-group-workspace");
    expect(group).toHaveAttribute("data-workspace-mode", "dock");

    const toggle = within(group).getByTestId("workspace-mode-toggle");
    expect(toggle).toHaveTextContent("展开卡片");
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    const dockBar = group.querySelector<HTMLElement>(".oc-ws-dock-bar");
    expect(dockBar).not.toBeNull();
    expect(dockBar?.style.gridTemplateColumns).toBe("repeat(6, minmax(0, 1fr))");

    const library = within(group).getByTestId("library-nav");
    const tasks = within(group).getByTestId("taskboard-nav");
    expect(library).toHaveTextContent("资料");
    expect(library).toHaveAttribute("aria-label", "资料库");
    expect(library).toHaveAttribute("title", "资料库");

    expect(tasks).toHaveTextContent("任务");
    expect(tasks).toHaveAttribute("aria-label", "我的任务");
    expect(tasks).toHaveAttribute("aria-current", "true");
    expect(tasks).toHaveClass("bg-sidebar-active", "shadow-sidebar-active");

    // 移动端切换为 bento 不污染桌面端存储键
    fireEvent.click(toggle);
    expect(localStorage.getItem(SIDEBAR_MOBILE_WORKSPACE_MODE_STORAGE_KEY)).toBe("bento");
    expect(localStorage.getItem(SIDEBAR_WORKSPACE_MODE_STORAGE_KEY)).toBe("bento");

    // 再切回 dock，桌面端存储键仍保持 bento
    fireEvent.click(screen.getByTestId("workspace-mode-toggle"));
    expect(localStorage.getItem(SIDEBAR_MOBILE_WORKSPACE_MODE_STORAGE_KEY)).toBe("dock");
    expect(localStorage.getItem(SIDEBAR_WORKSPACE_MODE_STORAGE_KEY)).toBe("bento");
  });

  it("点击切换 Dock ↔ Bento 并持久化，同时触发 onModeChange", () => {
    const cbs = makeCallbacks();
    const onModeChange = vi.fn();
    const { unmount } = render(
      <WorkspaceLauncher isMobile={false} {...cbs} onModeChange={onModeChange} />,
    );

    const toggle = screen.getByTestId("workspace-mode-toggle");
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-mode",
      "bento",
    );

    fireEvent.click(toggle);
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-mode",
      "dock",
    );
    expect(toggle).toHaveTextContent("展开卡片");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(localStorage.getItem(SIDEBAR_WORKSPACE_MODE_STORAGE_KEY)).toBe("dock");
    expect(onModeChange).toHaveBeenCalledTimes(1);
    expect(onModeChange).toHaveBeenLastCalledWith("dock");

    // 卸载重建后保持持久化的 dock 模式
    unmount();
    render(<WorkspaceLauncher isMobile={false} {...cbs} onModeChange={onModeChange} />);
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-mode",
      "dock",
    );

    // 再次点击切回 bento
    fireEvent.click(screen.getByTestId("workspace-mode-toggle"));
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-mode",
      "bento",
    );
    expect(localStorage.getItem(SIDEBAR_WORKSPACE_MODE_STORAGE_KEY)).toBe("bento");
    expect(onModeChange).toHaveBeenLastCalledWith("bento");
  });

  it("动态切换 isMobile 时自动同步对应端存储键的模式", () => {
    const cbs = makeCallbacks();
    const onModeChange = vi.fn();
    writeWorkspaceMode(false, "bento");
    writeWorkspaceMode(true, "dock");

    const { rerender } = render(
      <WorkspaceLauncher isMobile={false} {...cbs} onModeChange={onModeChange} />,
    );
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-mode",
      "bento",
    );

    rerender(<WorkspaceLauncher isMobile={true} {...cbs} onModeChange={onModeChange} />);
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-mode",
      "dock",
    );
    expect(onModeChange).toHaveBeenLastCalledWith("dock");

    // 移动端手动切为 bento 后切回桌面（桌面先预设为 dock），应同步读桌面存储键
    writeWorkspaceMode(false, "dock");
    fireEvent.click(screen.getByTestId("workspace-mode-toggle"));
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-mode",
      "bento",
    );

    rerender(<WorkspaceLauncher isMobile={false} {...cbs} onModeChange={onModeChange} />);
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute(
      "data-workspace-mode",
      "dock",
    );
  });

  it("Bento 与 Dock 模式下 6 个入口回调均可准确触发", () => {
    const cbs = makeCallbacks();
    render(<WorkspaceLauncher isMobile={false} {...cbs} />);

    // Bento 态触发 6 次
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

    // 切换到 Dock 态再次触发 6 次
    fireEvent.click(screen.getByTestId("workspace-mode-toggle"));
    fireEvent.click(screen.getByTestId("library-nav"));
    fireEvent.click(screen.getByTestId("taskboard-nav"));
    fireEvent.click(screen.getByTestId("sites-nav"));
    fireEvent.click(screen.getByTestId("experts-nav"));
    fireEvent.click(screen.getByTestId("skills-nav"));
    fireEvent.click(screen.getByTestId("plugins-nav"));

    expect(cbs.onOpenLibrary).toHaveBeenCalledTimes(2);
    expect(cbs.onOpenBoard).toHaveBeenCalledTimes(2);
    expect(cbs.onOpenSites).toHaveBeenCalledTimes(2);
    expect(cbs.onOpenExperts).toHaveBeenCalledTimes(2);
    expect(cbs.onOpenSkills).toHaveBeenCalledTimes(2);
    expect(cbs.onOpenPlugins).toHaveBeenCalledTimes(2);
  });

  it("奇数项在 Bento 态末项横跨整行，Dock 态列数按项数自适应", () => {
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

    fireEvent.click(screen.getByTestId("workspace-mode-toggle"));
    const dockBar = screen
      .getByTestId("sidebar-group-workspace")
      .querySelector<HTMLElement>(".oc-ws-dock-bar");
    expect(dockBar?.style.gridTemplateColumns).toBe("repeat(3, minmax(0, 1fr))");
  });

  it("readWorkspaceMode / writeWorkspaceMode 处理非法值回退默认", () => {
    expect(readWorkspaceMode(false)).toBe("bento");
    expect(readWorkspaceMode(true)).toBe("dock");

    localStorage.setItem(SIDEBAR_WORKSPACE_MODE_STORAGE_KEY, "invalid-mode");
    localStorage.setItem(SIDEBAR_MOBILE_WORKSPACE_MODE_STORAGE_KEY, "unknown");
    expect(readWorkspaceMode(false)).toBe("bento");
    expect(readWorkspaceMode(true)).toBe("dock");

    writeWorkspaceMode(false, "dock");
    writeWorkspaceMode(true, "bento");
    expect(readWorkspaceMode(false)).toBe("dock");
    expect(readWorkspaceMode(true)).toBe("bento");
  });
});

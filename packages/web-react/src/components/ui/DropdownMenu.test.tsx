import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./DropdownMenu";

afterEach(cleanup);

describe("DropdownMenu short-viewport height cap (OCV5-778)", () => {
  it("caps DropdownMenuContent and DropdownMenuSubContent to Radix available height with vertical scroll (INC-20261117-DROPDOWN-SHORT-VIEWPORT-CLIP)", () => {
    render(
      <DropdownMenu open>
        <DropdownMenuTrigger asChild>
          <button type="button">更多</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent data-testid="main-menu">
          <DropdownMenuItem>新建会话</DropdownMenuItem>
          <DropdownMenuSub open>
            <DropdownMenuSubTrigger>移至项目</DropdownMenuSubTrigger>
            <DropdownMenuSubContent data-testid="sub-menu">
              <DropdownMenuItem>外协采购</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    const mainMenu = screen.getByTestId("main-menu");
    const subMenu = screen.getByTestId("sub-menu");

    for (const menu of [mainMenu, subMenu]) {
      expect(menu.className).toContain("oc-dropdown-max-h");
      expect(menu.className).toContain(
        "max-h-[min(80dvh,var(--radix-dropdown-menu-content-available-height))]",
      );
      expect(menu.className).toContain("overflow-y-auto");
      expect(menu.className).toContain("overflow-x-hidden");
      expect(menu.className).toContain("overscroll-contain");
      expect(menu.className).not.toContain("overflow-hidden");
      expect(menu.className).toContain("origin-[var(--radix-popper-transform-origin)]");
      expect(menu.className).toContain("data-[state=closed]:oc-pop-out");
    }
  });

  it("allows callers with custom inner scroll containers to override max-h and overflow via className", () => {
    render(
      <DropdownMenu open>
        <DropdownMenuTrigger asChild>
          <button type="button">选择模型</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent data-testid="model-menu" className="flex max-h-[80vh] flex-col overflow-hidden">
          <DropdownMenuItem>GPT-6</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    const menu = screen.getByTestId("model-menu");
    expect(menu.className).toContain("max-h-[80vh]");
    expect(menu.className).not.toContain("oc-dropdown-max-h");
    expect(menu.className).not.toContain(
      "max-h-[min(80dvh,var(--radix-dropdown-menu-content-available-height))]",
    );
    expect(menu.className).toContain("overflow-hidden");
  });

  it("portals DropdownMenuSubContent outside DropdownMenuContent DOM box so parent overflow cannot clip or scroll-pollute it (OCV5-942)", () => {
    const onSelect = vi.fn();

    render(
      <DropdownMenu open>
        <DropdownMenuTrigger asChild>
          <button type="button">更多</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent data-testid="main-menu">
          <DropdownMenuItem>新建会话</DropdownMenuItem>
          <DropdownMenuSub open>
            <DropdownMenuSubTrigger>移动到项目</DropdownMenuSubTrigger>
            <DropdownMenuSubContent data-testid="sub-menu">
              <DropdownMenuItem onSelect={onSelect}>外协采购</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    const mainMenu = screen.getByTestId("main-menu");
    const subMenu = screen.getByTestId("sub-menu");

    expect(document.body.contains(mainMenu)).toBe(true);
    expect(document.body.contains(subMenu)).toBe(true);
    expect(mainMenu.contains(subMenu)).toBe(false);

    fireEvent.click(screen.getByRole("menuitem", { name: "外协采购" }));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});

describe("DropdownMenu compact-viewport inline submenu (OCV5-1565)", () => {
  function mockCompactMatchMedia(initialCompact: boolean) {
    const original = window.matchMedia;
    let compact = initialCompact;
    const listeners = new Set<() => void>();
    window.matchMedia = vi.fn((query: string) => ({
      get matches() {
        return (query === "(max-width: 639px)" || query === "(max-width: 639.98px)") && compact;
      },
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: (_type: string, cb: () => void) => {
        listeners.add(cb);
      },
      removeEventListener: (_type: string, cb: () => void) => {
        listeners.delete(cb);
      },
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    return {
      setCompact(next: boolean) {
        compact = next;
        for (const cb of listeners) cb();
      },
      restore() {
        window.matchMedia = original;
      },
    };
  }

  it("caps DropdownMenuContent and desktop DropdownMenuSubContent width to viewport", () => {
    render(
      <DropdownMenu open>
        <DropdownMenuTrigger asChild>
          <button type="button">更多</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent data-testid="main-menu">
          <DropdownMenuSub open>
            <DropdownMenuSubTrigger>帮助与反馈</DropdownMenuSubTrigger>
            <DropdownMenuSubContent data-testid="sub-menu" className="w-52 rounded-xl p-1.5">
              <DropdownMenuItem>帮助与案例</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    expect(screen.getByTestId("main-menu").className).toContain("max-w-[calc(100vw-2rem)]");
    expect(screen.getByTestId("sub-menu").className).toContain("max-w-[calc(100vw-2rem)]");
  });

  it("expands DropdownMenuSub inline inside parent menu on compact (<640px) viewports without closing parent or overflowing horizontally", () => {
    const mm = mockCompactMatchMedia(true);
    const onSelect = vi.fn();
    const onRootOpenChange = vi.fn();
    try {
      render(
        <DropdownMenu defaultOpen onOpenChange={onRootOpenChange}>
          <DropdownMenuTrigger asChild>
            <button type="button">账号菜单</button>
          </DropdownMenuTrigger>
          <DropdownMenuContent data-testid="main-menu" className="w-72">
            <DropdownMenuItem>设置</DropdownMenuItem>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-testid="help-trigger">帮助与反馈</DropdownMenuSubTrigger>
              <DropdownMenuSubContent data-testid="sub-menu" className="w-52 rounded-xl p-1.5">
                <DropdownMenuItem onSelect={onSelect}>帮助与案例</DropdownMenuItem>
                <DropdownMenuItem>意见反馈</DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuContent>
        </DropdownMenu>,
      );

      const mainMenu = screen.getByTestId("main-menu");
      const trigger = screen.getByTestId("help-trigger");
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      expect(trigger).toHaveAttribute("data-submenu-inline-trigger", "true");
      expect(screen.queryByTestId("sub-menu")).toBeNull();

      // 点击触发器在主菜单内展开，且不关闭主菜单
      fireEvent.click(trigger);
      expect(onRootOpenChange).not.toHaveBeenCalledWith(false);
      expect(trigger).toHaveAttribute("aria-expanded", "true");
      expect(trigger).toHaveAttribute("data-state", "open");

      const subMenu = screen.getByTestId("sub-menu");
      expect(mainMenu.contains(subMenu)).toBe(true);
      expect(subMenu).toHaveAttribute("data-submenu-inline", "true");
      expect(subMenu.className).not.toContain("w-52");
      expect(subMenu.className).not.toContain("oc-surface-popover");

      // 再次点击收起，仍不关闭主菜单
      fireEvent.click(trigger);
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByTestId("sub-menu")).toBeNull();
      expect(onRootOpenChange).not.toHaveBeenCalledWith(false);

      // 方向键右展开、左收起
      fireEvent.keyDown(trigger, { key: "ArrowRight" });
      expect(trigger).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByTestId("sub-menu")).toBeInTheDocument();
      fireEvent.keyDown(trigger, { key: "ArrowLeft" });
      expect(trigger).toHaveAttribute("aria-expanded", "false");

      // 展开后点击子项：触发回调并正常关闭主菜单
      fireEvent.click(trigger);
      fireEvent.click(screen.getByRole("menuitem", { name: "帮助与案例" }));
      expect(onSelect).toHaveBeenCalledTimes(1);
      expect(onRootOpenChange).toHaveBeenCalledWith(false);
    } finally {
      mm.restore();
    }
  });
});

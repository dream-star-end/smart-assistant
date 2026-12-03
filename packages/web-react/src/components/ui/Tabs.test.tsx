import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { expectAriaControlsResolvable } from "../../test/ariaControls";
import { Tabs } from "./Tabs";

afterEach(cleanup);

const ITEMS = [
  { value: "a", label: "概览" },
  { value: "b", label: "账单" },
  { value: "c", label: "记录" },
];

/** 仓内最普遍的调用形态:tablist 常在,但**只渲染当前面板**。 */
function OnlyActivePanel({ value }: { value: string }) {
  return (
    <>
      <Tabs value={value} onValueChange={() => {}} items={ITEMS} idBase="demo" aria-label="演示" />
      <div role="tabpanel" id={`demo-panel-${value}`} aria-labelledby={`demo-tab-${value}`}>
        面板内容
      </div>
    </>
  );
}

describe("Tabs aria-controls 只指向真实挂载的面板", () => {
  it("默认(调用方只渲染当前面板)不给未挂载的面板落悬空 IDREF", () => {
    render(<OnlyActivePanel value="a" />);
    expect(screen.getByRole("tab", { name: "概览" })).toHaveAttribute("aria-controls", "demo-panel-a");
    // 「账单」「记录」的面板此刻根本不在 DOM 里:落 aria-controls 等于给读屏一个死链。
    expect(screen.getByRole("tab", { name: "账单" })).not.toHaveAttribute("aria-controls");
    expect(screen.getByRole("tab", { name: "记录" })).not.toHaveAttribute("aria-controls");
    expectAriaControlsResolvable();
  });

  it("mountedPanels 声明的面板(常挂 hidden / 惰性保活)都拿到可解析的 aria-controls", () => {
    render(
      <>
        <Tabs
          value="a"
          onValueChange={() => {}}
          items={ITEMS}
          idBase="demo"
          mountedPanels={["a", "b"]}
          aria-label="演示"
        />
        <div role="tabpanel" id="demo-panel-a" aria-labelledby="demo-tab-a">
          A
        </div>
        <div role="tabpanel" id="demo-panel-b" aria-labelledby="demo-tab-b" hidden>
          B
        </div>
      </>,
    );
    expect(screen.getByRole("tab", { name: "概览" })).toHaveAttribute("aria-controls", "demo-panel-a");
    expect(screen.getByRole("tab", { name: "账单" })).toHaveAttribute("aria-controls", "demo-panel-b");
    // 未挂载的第三个面板仍然不落。
    expect(screen.getByRole("tab", { name: "记录" })).not.toHaveAttribute("aria-controls");
    expectAriaControlsResolvable();
  });

  it("加载态(一个面板都没挂)传 [] 时,连当前项也不落 aria-controls", () => {
    render(
      <Tabs
        value="a"
        onValueChange={() => {}}
        items={ITEMS}
        idBase="demo"
        mountedPanels={[]}
        aria-label="演示"
      />,
    );
    for (const name of ["概览", "账单", "记录"]) {
      expect(screen.getByRole("tab", { name })).not.toHaveAttribute("aria-controls");
    }
    // id 仍然要落:面板挂上来之后要靠它做 aria-labelledby 回指。
    expect(screen.getByRole("tab", { name: "概览" })).toHaveAttribute("id", "demo-tab-a");
    expectAriaControlsResolvable();
  });

  it("不传 idBase 时两个属性都不落(向后兼容)", () => {
    render(<Tabs value="a" onValueChange={() => {}} items={ITEMS} aria-label="演示" />);
    const tab = screen.getByRole("tab", { name: "概览" });
    expect(tab).not.toHaveAttribute("aria-controls");
    expect(tab).not.toHaveAttribute("id");
  });

  it("单行测量态渲染平滑滑动高亮底板，切 tab 时沿 2D translate + width 滑动；多行/grid 态安全回退", () => {
    const { container, rerender } = render(<Tabs value="a" onValueChange={() => {}} items={ITEMS} aria-label="演示" />);
    const tablist = screen.getByRole("tablist", { name: "演示" });
    expect(tablist).toHaveClass("isolate");

    const tabs = screen.getAllByRole("tab");
    const rects = [
      { left: 4, top: 4, width: 64, height: 32 },
      { left: 72, top: 4, width: 72, height: 32 },
      { left: 148, top: 4, width: 68, height: 32 },
    ];
    tabs.forEach((tab, idx) => {
      Object.defineProperty(tab, "offsetLeft", { configurable: true, get: () => rects[idx].left });
      Object.defineProperty(tab, "offsetTop", { configurable: true, get: () => rects[idx].top });
      Object.defineProperty(tab, "offsetWidth", { configurable: true, get: () => rects[idx].width });
      Object.defineProperty(tab, "offsetHeight", { configurable: true, get: () => rects[idx].height });
    });

    rerender(<Tabs value="b" onValueChange={() => {}} items={ITEMS} aria-label="演示" />);
    const thumb = container.querySelector("[data-tab-indicator]") as HTMLElement | null;
    expect(thumb).not.toBeNull();
    expect(thumb).toHaveClass("z-0");
    // 禁止 translate3d（会在 iOS Safari overflow-x-auto 下提升独立合成层遮盖兄弟文字）
    expect(thumb?.style.transform).toBe("translate(72px, 4px)");
    expect(thumb?.style.transform).not.toContain("translate3d");
    expect(thumb?.style.width).toBe("72px");

    // 按钮与标签文字恒处于滑块（z-0）之上
    for (const tab of screen.getAllByRole("tab")) {
      expect(tab).toHaveClass("relative", "z-10");
      const labelSpan = tab.querySelector("span");
      expect(labelSpan).not.toBeNull();
      expect(labelSpan).toHaveClass("relative", "z-10");
    }

    rerender(<Tabs value="c" onValueChange={() => {}} items={ITEMS} aria-label="演示" />);
    const movedThumb = container.querySelector("[data-tab-indicator]") as HTMLElement | null;
    expect(movedThumb?.style.transform).toBe("translate(148px, 4px)");
    expect(movedThumb?.style.width).toBe("68px");
    expect(movedThumb?.style.transition).toContain("220ms var(--ease-spring)");

    // 模拟多行折行态：安全回退为单按钮静态高光，移除滑动底板
    rects[2].top = 42;
    rerender(<Tabs value="a" onValueChange={() => {}} items={ITEMS} aria-label="演示" />);
    expect(container.querySelector("[data-tab-indicator]")).toBeNull();
    expect(screen.getByRole("tab", { name: "概览" })).toHaveClass("oc-segmented-thumb");
  });

  it("grid 模式下标签 span 同时保留 relative z-10 与省略号截断类", () => {
    render(<Tabs value="a" onValueChange={() => {}} items={ITEMS} layout="grid" aria-label="演示" />);
    const tab = screen.getByRole("tab", { name: "概览" });
    const labelSpan = tab.querySelector("span");
    expect(labelSpan).not.toBeNull();
    expect(labelSpan).toHaveClass("relative", "z-10", "min-w-0", "truncate");
  });

  it("underline 变体渲染极简 2px 底线页签，支持 header/md 档位与未测量回退底线", () => {
    const { container, rerender } = render(
      <Tabs value="a" onValueChange={() => {}} items={ITEMS} variant="underline" aria-label="底线演示" />,
    );
    const tablist = screen.getByRole("tablist", { name: "底线演示" });
    expect(tablist).toHaveAttribute("data-tabs-variant", "underline");
    expect(tablist).toHaveClass("border-b");
    expect(tablist).not.toHaveClass("oc-surface-recessed");
    expect(container.querySelector("[data-tab-static-underline]")).not.toBeNull();

    // header 档位默认不画外层底线，高度对齐 52px 顶栏
    rerender(
      <Tabs
        value="b"
        onValueChange={() => {}}
        items={ITEMS}
        variant="underline"
        size="header"
        aria-label="底线演示"
      />,
    );
    expect(screen.getByRole("tablist", { name: "底线演示" })).not.toHaveClass("border-b");
    expect(screen.getByRole("tab", { name: "账单" })).toHaveAttribute("data-active", "true");
  });
});

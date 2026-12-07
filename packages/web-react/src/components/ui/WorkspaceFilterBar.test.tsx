import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HORIZONTAL_SCROLL_EDGE_MASK } from "../../hooks/useHorizontalScrollFade";
import { WorkspaceCategoryPills, type WorkspaceFilterPill } from "./WorkspaceFilterBar";

afterEach(cleanup);

const PILLS: WorkspaceFilterPill[] = [
  { id: "all", label: "全部" },
  { id: "chat", label: "对话增强" },
  { id: "research", label: "科研写作" },
  { id: "dev", label: "代码开发" },
  { id: "office", label: "办公效率" },
  { id: "media", label: "影音创作" },
];

describe("WorkspaceCategoryPills 横向溢出边缘渐隐提示", () => {
  it("内容未溢出时不施加边缘渐隐遮罩", () => {
    render(
      <WorkspaceCategoryPills
        ariaLabel="技能分类筛选"
        testId="cat-pills"
        items={PILLS}
        value="all"
        onChange={() => {}}
      />,
    );
    const list = screen.getByTestId("cat-pills");
    expect(list).toHaveAttribute("data-scroll-fade", "none");
    expect(list.style.maskImage).toBe("");
  });

  it("内容横向溢出时按滚动位置动态切换 right / both / left 渐隐遮罩", () => {
    render(
      <WorkspaceCategoryPills
        ariaLabel="技能分类筛选"
        testId="cat-pills"
        variant="plugin"
        items={PILLS}
        value="all"
        onChange={() => {}}
      />,
    );
    const list = screen.getByTestId("cat-pills") as HTMLFieldSetElement;
    let scrollLeft = 0;
    Object.defineProperty(list, "clientWidth", { configurable: true, get: () => 240 });
    Object.defineProperty(list, "scrollWidth", { configurable: true, get: () => 520 });
    Object.defineProperty(list, "scrollLeft", {
      configurable: true,
      get: () => scrollLeft,
      set: (v: number) => {
        scrollLeft = v;
      },
    });

    // 起点：右侧渐隐
    fireEvent.scroll(list);
    expect(list).toHaveAttribute("data-scroll-fade", "right");
    expect(HORIZONTAL_SCROLL_EDGE_MASK.right).toContain("linear-gradient(to right");

    // 滑至中段：左右双侧渐隐
    scrollLeft = 120;
    fireEvent.scroll(list);
    expect(list).toHaveAttribute("data-scroll-fade", "both");
    expect(HORIZONTAL_SCROLL_EDGE_MASK.both).toContain("transparent, black");

    // 滑到底部：仅左侧渐隐，尾项完整清晰
    scrollLeft = 280;
    fireEvent.scroll(list);
    expect(list).toHaveAttribute("data-scroll-fade", "left");
    expect(HORIZONTAL_SCROLL_EDGE_MASK.left).toContain("linear-gradient(to left");
  });

  it("选中落入右侧渐隐区的分类项时自动横向滚动将其带入清晰视区", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <WorkspaceCategoryPills
        ariaLabel="专家分类筛选"
        testId="expert-pills"
        variant="expert"
        items={PILLS}
        value="all"
        onChange={onChange}
      />,
    );
    const list = screen.getByTestId("expert-pills") as HTMLFieldSetElement;
    const scrollToSpy = vi.fn();
    Object.defineProperty(list, "clientWidth", { configurable: true, get: () => 240 });
    Object.defineProperty(list, "scrollWidth", { configurable: true, get: () => 520 });
    Object.defineProperty(list, "scrollLeft", { configurable: true, get: () => 0 });
    list.scrollTo = scrollToSpy;

    const buttons = screen.getAllByRole("button");
    buttons.forEach((btn, i) => {
      Object.defineProperty(btn, "offsetLeft", { configurable: true, get: () => i * 86 });
      Object.defineProperty(btn, "offsetWidth", { configurable: true, get: () => 78 });
    });

    // 切换到位于右侧遮罩区/视口外的第 4 项
    rerender(
      <WorkspaceCategoryPills
        ariaLabel="专家分类筛选"
        testId="expert-pills"
        variant="expert"
        items={PILLS}
        value="dev"
        onChange={onChange}
      />,
    );

    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    const arg = scrollToSpy.mock.calls[0][0] as { left: number };
    expect(arg.left).toBeGreaterThan(0);
    expect(arg.left).toBeLessThanOrEqual(280);
  });
});

/**
 * Sheet 原语的显式关闭钮(media 审计 M-04 / X-M3):默认不渲染,开启后走 Radix Close 与遮罩 / Esc
 * 同一条 onOpenChange(false) 路径,可访问名由 closeLabel 给。
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { Sheet } from "./Sheet";

afterEach(cleanup);

test("默认不渲染关闭钮;内容与 sr 标题照常", () => {
  render(
    <Sheet open onOpenChange={() => {}} srTitle="测试面板">
      <p>抽屉内容</p>
    </Sheet>,
  );
  expect(screen.getByRole("dialog", { name: "测试面板" })).toBeInTheDocument();
  expect(screen.getByText("抽屉内容")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "关闭" })).not.toBeInTheDocument();
});

test("closeButton 开启 → 右上角关闭钮,点击回调 onOpenChange(false);closeLabel 决定可访问名", () => {
  const onOpenChange = vi.fn();
  render(
    <Sheet open onOpenChange={onOpenChange} side="bottom" closeButton closeLabel="关闭任务中心">
      <p>抽屉内容</p>
    </Sheet>,
  );
  const close = screen.getByRole("button", { name: "关闭任务中心" });
  expect(close).toHaveAttribute("title", "关闭任务中心");
  expect(close.className).toContain("absolute");
  fireEvent.click(close);
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

test("closeButton 不传 closeLabel → 默认「关闭」", () => {
  render(
    <Sheet open onOpenChange={() => {}} closeButton>
      <p>抽屉内容</p>
    </Sheet>,
  );
  expect(screen.getByRole("button", { name: "关闭" })).toBeInTheDocument();
});

test("left / bottom 抽屉具备安全区与 CSS keyframes 滑入滑出类（OCV5-817）", () => {
  const { rerender } = render(
    <Sheet open onOpenChange={() => {}} side="left" srTitle="左抽屉">
      <p>左</p>
    </Sheet>,
  );
  const leftDialog = screen.getByRole("dialog", { name: "左抽屉" });
  expect(leftDialog.className).toContain("pt-[env(safe-area-inset-top)]");
  expect(leftDialog.className).toContain("pl-[env(safe-area-inset-left)]");
  expect(leftDialog.className).toContain("data-[state=open]:oc-sheet-in-left");
  expect(leftDialog.className).toContain("data-[state=closed]:oc-sheet-out-left");

  rerender(
    <Sheet open onOpenChange={() => {}} side="bottom" srTitle="底抽屉">
      <p>底</p>
    </Sheet>,
  );
  const bottomDialog = screen.getByRole("dialog", { name: "底抽屉" });
  expect(bottomDialog.className).toContain("data-[state=open]:oc-sheet-in-bottom");
  expect(bottomDialog.className).toContain("data-[state=closed]:oc-sheet-out-bottom");
  expect(bottomDialog.className).toContain("pb-[env(safe-area-inset-bottom)]");
  expect(bottomDialog.className).toContain("[--oc-sheet-safe-b:0px]");
});

test("B-P1-1: 底部 Sheet 抓握条支持真实触摸下滑跟手位移、超过阈值关闭、不足阈值回弹", () => {
  const onOpenChange = vi.fn();
  render(
    <Sheet open onOpenChange={onOpenChange} side="bottom" srTitle="工作台抽屉">
      <p>正文内容</p>
    </Sheet>,
  );
  const dialog = screen.getByRole("dialog", { name: "工作台抽屉" });
  const handle = screen.getByTestId("sheet-drag-handle");

  const touch = (identifier: number, clientX: number, clientY: number) => ({
    touches: [{ identifier, clientX, clientY }],
    changedTouches: [{ identifier, clientX, clientY }],
  });

  // 1. 小幅慢速下滑（40px < 88px 阈值）：跟手位移，松手回弹不关闭
  let now = 1_000;
  const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    fireEvent.touchStart(handle, touch(1, 180, 100));
    now = 1_400;
    fireEvent.touchMove(handle, touch(1, 180, 140));
    expect(dialog).toHaveAttribute("data-dragging", "true");
    expect(dialog.style.transform).toBe("translate3d(0, 40px, 0)");
    fireEvent.touchEnd(handle, { changedTouches: [{ identifier: 1, clientX: 180, clientY: 140 }] });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(dialog.style.transform).toBe("translate3d(0, 0px, 0)");

    // 2. 下滑超过距离阈值（120px >= 88px）：关闭抽屉
    now = 2_000;
    fireEvent.touchStart(handle, touch(2, 180, 100));
    now = 2_500;
    fireEvent.touchMove(handle, touch(2, 180, 220));
    expect(dialog.style.transform).toBe("translate3d(0, 120px, 0)");
    fireEvent.touchEnd(handle, { changedTouches: [{ identifier: 2, clientX: 180, clientY: 220 }] });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  } finally {
    nowSpy.mockRestore();
  }
});

test("B-P1-1: 正文已向下滚动（scrollTop > 0）时不抢占下滑手势；回到顶部后允许下滑关闭；hideHandle/swipeToDismiss 可禁用", () => {
  const onOpenChange = vi.fn();
  const { rerender } = render(
    <Sheet open onOpenChange={onOpenChange} side="bottom" srTitle="滚动抽屉">
      <div data-testid="sheet-scroll-body" style={{ overflowY: "auto", height: 200 }}>
        <p>长正文</p>
      </div>
    </Sheet>,
  );
  const body = screen.getByTestId("sheet-scroll-body");
  Object.defineProperty(body, "scrollTop", { value: 60, configurable: true, writable: true });

  const touch = (identifier: number, clientX: number, clientY: number) => ({
    touches: [{ identifier, clientX, clientY }],
    changedTouches: [{ identifier, clientX, clientY }],
  });

  // 内部已滚动：向下滑不触发抽屉关闭
  fireEvent.touchStart(body, touch(3, 100, 100));
  fireEvent.touchMove(body, touch(3, 100, 240));
  fireEvent.touchEnd(body, { changedTouches: [{ identifier: 3, clientX: 100, clientY: 240 }] });
  expect(onOpenChange).not.toHaveBeenCalled();

  // 滚回顶部（scrollTop = 0）：向下滑超过阈值触发关闭
  Object.defineProperty(body, "scrollTop", { value: 0, configurable: true, writable: true });
  fireEvent.touchStart(body, touch(4, 100, 100));
  fireEvent.touchMove(body, touch(4, 100, 112));
  fireEvent.touchMove(body, touch(4, 100, 240));
  fireEvent.touchEnd(body, { changedTouches: [{ identifier: 4, clientX: 100, clientY: 240 }] });
  expect(onOpenChange).toHaveBeenCalledWith(false);

  // 全屏态禁用下滑手势并隐藏抓握条
  onOpenChange.mockClear();
  rerender(
    <Sheet open onOpenChange={onOpenChange} side="bottom" srTitle="滚动抽屉" swipeToDismiss={false} hideHandle>
      <div data-testid="sheet-scroll-body">
        <p>长正文</p>
      </div>
    </Sheet>,
  );
  expect(screen.queryByTestId("sheet-drag-handle")).not.toBeInTheDocument();
});

test("M-07: 左/右抽屉支持水平跟手滑关手势并绑定 --oc-visual-height 键盘避让", () => {
  const onOpenChange = vi.fn();
  const { rerender } = render(
    <Sheet open onOpenChange={onOpenChange} side="left" srTitle="左侧抽屉">
      <div data-testid="left-body">左侧内容</div>
    </Sheet>,
  );
  const leftDialog = screen.getByRole("dialog", { name: "左侧抽屉" });
  expect(leftDialog.style.height).toContain("--oc-visual-height");

  const leftBody = screen.getByTestId("left-body");
  fireEvent.touchStart(leftBody, {
    touches: [{ identifier: 10, clientX: 220, clientY: 160 }],
    changedTouches: [{ identifier: 10, clientX: 220, clientY: 160 }],
  });
  fireEvent.touchMove(leftBody, {
    touches: [{ identifier: 10, clientX: 205, clientY: 160 }],
    changedTouches: [{ identifier: 10, clientX: 205, clientY: 160 }],
  });
  fireEvent.touchMove(leftBody, {
    touches: [{ identifier: 10, clientX: 80, clientY: 162 }],
    changedTouches: [{ identifier: 10, clientX: 80, clientY: 162 }],
  });
  expect(leftDialog).toHaveAttribute("data-dragging", "true");
  expect(leftDialog.style.transform).toContain("translate3d(-");
  fireEvent.touchEnd(leftBody, {
    changedTouches: [{ identifier: 10, clientX: 80, clientY: 162 }],
  });
  expect(onOpenChange).toHaveBeenCalledWith(false);

  onOpenChange.mockClear();
  rerender(
    <Sheet open onOpenChange={onOpenChange} side="right" srTitle="右侧抽屉">
      <div data-testid="right-body">右侧内容</div>
    </Sheet>,
  );
  const rightBody = screen.getByTestId("right-body");
  fireEvent.touchStart(rightBody, {
    touches: [{ identifier: 11, clientX: 120, clientY: 160 }],
    changedTouches: [{ identifier: 11, clientX: 120, clientY: 160 }],
  });
  fireEvent.touchMove(rightBody, {
    touches: [{ identifier: 11, clientX: 135, clientY: 160 }],
    changedTouches: [{ identifier: 11, clientX: 135, clientY: 160 }],
  });
  fireEvent.touchMove(rightBody, {
    touches: [{ identifier: 11, clientX: 260, clientY: 162 }],
    changedTouches: [{ identifier: 11, clientX: 260, clientY: 162 }],
  });
  fireEvent.touchEnd(rightBody, {
    changedTouches: [{ identifier: 11, clientX: 260, clientY: 162 }],
  });
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

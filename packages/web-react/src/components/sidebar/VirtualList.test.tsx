import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { VirtualList } from "./VirtualList";
import type { FlatItem } from "./flattenItems";

afterEach(cleanup);

it("普通触屏滚动不重绘所有行，仍触发分页；跨阈值后按当前滚动位置窗口化", () => {
  const items: FlatItem[] = Array.from({ length: 100 }, (_, index) => ({
    kind: "header", label: String(index), key: String(index), height: 44,
  }));
  const renderItem = vi.fn((item: FlatItem) => item.key);
  const more = vi.fn();
  const list = (n: number) => (
    <VirtualList items={items.slice(0, n)} threshold={50} renderItem={renderItem} onEndReached={more} />
  );
  const view = render(list(50));
  const el = view.container.querySelector<HTMLElement>("[data-sidebar-list]")!;
  Object.defineProperty(el, "clientHeight", { value: 440 });
  renderItem.mockClear();
  for (const y of [120, 1200, 1710, 1750]) fireEvent.scroll(el, { target: { scrollTop: y } });
  expect(more).toHaveBeenCalledTimes(1);
  expect(renderItem).not.toHaveBeenCalled();
  view.rerender(list(100));
  expect(el.dataset.virtualized).toBe("true");
  expect(view.queryByText("0")).toBeNull();
  expect(view.getByText("40")).toBeInTheDocument();
  renderItem.mockClear();
  for (const y of [1751, 1752, 1753]) fireEvent.scroll(el, { target: { scrollTop: y } });
  expect(renderItem).not.toHaveBeenCalled();
  fireEvent.scroll(el, { target: { scrollTop: 3900 } });
  expect(view.getByText("99")).toBeInTheDocument();
  expect(more).toHaveBeenCalledTimes(2);
  view.rerender(<VirtualList items={items} threshold={50} renderItem={(item) => `更新 ${item.key}`} />);
  expect(view.getByText("更新 99")).toBeInTheDocument();
  view.rerender(list(10));
  expect(el.dataset.virtualized).toBe("false");
  expect(view.getByText("0")).toBeInTheDocument();
});

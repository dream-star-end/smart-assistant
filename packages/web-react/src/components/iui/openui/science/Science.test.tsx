import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { Science } from "./Science";
import OpenUiBlock from "../OpenUiBlock";

afterEach(cleanup);

it("never mounts until the program has settled", () => {
  const code = 'root = Col([v])\nv = Science("时延","vlbi")';
  const { container } = render(<OpenUiBlock code={code} live />);
  expect(container.querySelector("[data-oui-science]")).toBeNull();
});

it("recomputes the physical result and cursor when the source angle changes", () => {
  const view = render(<Science spec={{ mode: "vlbi", title: "基线" }} />);
  const angle = screen.getByRole("slider", { name: /夹角/ });
  const graph = view.container.querySelector("[data-science-plot]")!;
  const before = graph.innerHTML;
  fireEvent.change(angle, { target: { value: "90" } });
  expect(graph.innerHTML).not.toBe(before);
  expect(view.container.querySelector("[data-reading]")?.textContent).toContain("时延 0.00 μs");
  fireEvent.click(screen.getByRole("button", { name: "复位" }));
  expect(angle).toHaveValue("60");
  expect(view.container.querySelector("[data-science-plot]")!.innerHTML).toBe(before);
});

it("rejects incompatible analyses without mutating data or rendering input as markup", () => {
  const { container } = render(<Science spec={{ mode: "line", title: "<svg onload=alert(1)>", rows: [[1,2],[1,3]] }} />);
  const plot = container.querySelector("[data-science-plot]")!;
  expect(plot.querySelector("svg,script,foreignObject")).toBeNull();
  const before = plot.innerHTML;
  const kind = screen.getByRole("combobox", { name: "图形类型" });
  fireEvent.change(kind, { target: { value: "spectrum" } });
  expect(screen.getByRole("alert")).toHaveTextContent("已保留原图");
  expect(kind).toHaveValue("line");
  expect(plot.innerHTML).toBe(before);
});

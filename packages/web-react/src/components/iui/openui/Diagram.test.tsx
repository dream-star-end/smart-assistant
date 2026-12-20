import "@testing-library/jest-dom/vitest";
import { afterEach, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Diagram } from "./Diagram";
import { library } from "./library";
import { localProgram } from "./program";
import OpenUiBlock from "./OpenUiBlock";

afterEach(cleanup);

it("does not expose a false zero for an invalid square root and recovers on input", () => {
  const code = [
    "root = Col([control,metric])", "$v = 4",
    'control = Slider($v,"根号内",-1,4)',
    'metric = Metric("平方根",@Round(@Sqrt($v),2))',
  ].join("\n");
  render(<OpenUiBlock code={code} />);
  const control = screen.getByRole("slider");
  expect(screen.getByText("2")).toBeVisible();
  fireEvent.change(control, { target: { value: "-1" } });
  expect(screen.getByText("—")).toBeVisible();
  fireEvent.change(control, { target: { value: "4" } });
  expect(screen.getByText("2")).toBeVisible();
});

it("draws only host-owned SVG elements, labels dense scenes with a legible key", () => {
  const { container } = render(<Diagram title="结构" marks={[
    ["arrow", 10, 100, 140, 20, "amber"], ["dash", 20, 0, 170, 200],
    ["tri", 20, 130, 150, 60, 280, 130], ["box", 10, 11, 20, 30, "red"],
    ["dot", 140, 20, 6, "green"], ["ring", 150, 80, 50],
    ["label", 10, 3, "这条长标注应当完整显示，不截断读数 12345.67"],
  ]} />);
  const svg = screen.getByRole("img", { name: "结构" });
  expect(svg.querySelectorAll("line")).toHaveLength(2);
  expect(svg.querySelectorAll("circle")).toHaveLength(2);
  expect(svg.querySelector("polygon")).toHaveAttribute("points", "20 130 150 60 280 130");
  expect(svg.querySelector("rect")).toHaveAttribute("width", "20");
  expect(svg.querySelector("text")).toHaveTextContent("1");
  expect(container).toHaveTextContent("不截断读数 12345.67");
});

it.each([
  [["image", 0, 0, "https://example.invalid"]],
  [["line", 3, 4, 5, 6, "url(#unsafe)"]],
  [["line", 3, 4, 5, 6, "constructor"]],
  [["__proto__", 12, 3]],
  [["box", 319, 1, 20, 1]],
  [["box", 1, 1, -1, 1]],
  [["ring", 40, 50, Infinity]],
  [["dot", 40, 40, -2]],
  [["tri", 1, 2, 3, 4, 5, NaN]],
  [["label", 10, 10, {}]],
  [["line", 1, 2, 3, 4, "ink", "unexpected"]],
])("does not partially draw corrupt geometry (%#)", (mark) => {
  const { container } = render(<Diagram title="示意" marks={[["line", 20, 10, 80, 100], mark]} />);
  expect(container.querySelector("svg")).toBeNull();
  expect(container.querySelector("[data-diagram-fallback]")).toBeVisible();
});

it("bounds scene size and label work separately", () => {
  const { rerender } = render(<Diagram title="图" marks={Array(25).fill(["line", 0, 0, 1, 1])} />);
  expect(screen.queryByRole("img")).toBeNull();
  rerender(<Diagram title="图" marks={[["box", 1, 1, 50, 40], ...Array(9).fill(["label", 1, 1, "值"])]} />);
  expect(screen.queryByRole("img")).toBeNull();
});

it("moves a point using angular input and keeps the experiment editable through out-of-range geometry", () => {
  const code = [
    "root = Col([layout])", "$a = 0",
    'layout = Experiment([slide,dist],[scene])',
    'slide = Slider($a,"角度",0,180,90)',
    "x = 70 + 80 * @CosDeg($a)", "y = 100 - 80 * @SinDeg($a)",
    'dist = Metric("水平距离",@Round(@Abs(x - 70),2),"米")',
    'scene = Diagram("转动",[["dot",x,y,4]])',
  ].join("\n");
  const { container } = render(<OpenUiBlock code={code} />);
  const control = screen.getByRole("slider");
  expect(container.querySelector("circle")).toHaveAttribute("cx", "150");
  expect(screen.getByText("80米")).toBeVisible();
  fireEvent.change(control, { target: { value: "90" } });
  expect(screen.getByText("0米")).toBeVisible();
  expect(container.querySelector("circle")).toHaveAttribute("cy", "20");
  fireEvent.change(control, { target: { value: "180" } });
  expect(container.querySelector("circle")).toBeNull();
  fireEvent.change(control, { target: { value: "0" } });
  expect(container.querySelector("circle")).toHaveAttribute("cx", "150");
});

it("does not assign math calls component identity or accept unregistered functions", () => {
  const prefix = 'root = Col([Metric("根",@Sqrt(4)),Text("结果")])';
  const p = localProgram(prefix, false, library.components);
  if (p.kind !== "ready") throw new Error("missing math frame");
  expect(p.frame.capabilities).toEqual(["Col", "Metric", "Sqrt", "Text"]);
  expect(JSON.stringify(p.frame)).toContain('"componentId":"root.1"');
  for (const fn of ["Sqrt(4)", "@Sqrt(4,5)", "@SinDeg()", "@Script(4)", "@CosDegX(4)", "@Query(4)"]) {
    expect(localProgram(prefix.replace("@Sqrt(4)", fn), false, library.components).kind).toBe("invalid");
  }
});

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it } from "vitest";
import { palette, type Mark, type Figure } from "../types";
import { draw, Editor, baseStyle, readStyle } from "./index";

afterEach(cleanup);

function fig(rows: number[][]): Figure {
  return { title: "基线", xLabel: "时间 (s)", yLabel: "电压 (V)", zLabel: "",
    data: { rows, columns: ["t", "观测", "温度", "电阻"].slice(0, rows[0].length) } };
}
function check(marks: Mark[]) {
  expect(marks.length).toBeLessThanOrEqual(6500);
  let vertices = 0;
  for (const mark of marks) {
    if (mark.kind === "path") {
      vertices += mark.points.length;
      if (mark.points.some(([x, y]) => !(x >= 0 && x <= 900 && y >= 0 && y <= 540))) {
        throw new Error("path out of bounds");
      }
    } else if (!(mark.x >= 0 && mark.x <= 900 && mark.y >= 0 && mark.y <= 540)) throw new Error("point out of bounds");
  }
  expect(vertices).toBeLessThanOrEqual(30000);
}

it("reads only complete declarative styles; no CSS, bad limits or control codes", () => {
  expect(readStyle(JSON.parse(JSON.stringify(baseStyle)))).toEqual(baseStyle);
  for (const invalid of [
    { xRange: [9, 9] }, { yRange: [1, Infinity] }, { rightRange: [0, 10], logRight: true },
    { title: "A\u202eB" }, { annotation: "注".repeat(81) }, { title: null }, { font: "url(example)" },
    { palette: "constructor" }, { dots: true }, { legend: "any" }, { layout: 10 }, { dual: 1 },
    { size: 14.1 }, { lineWidth: NaN }, { lineWidth: 0 }, { dash: undefined }, { code: "hello" },
  ]) expect(() => readStyle({ ...baseStyle, ...invalid })).toThrow();
  expect(() => readStyle({})).toThrow();
});

it("uses physical units for log ticks and distinct y scales, applies custom typography to every label", () => {
  const style = { ...baseStyle, font: "Times New Roman" as const, dash: true, dual: true,
    logX: true, rightLabel: "温度 (K)", annotation: "A01" };
  const { xs, marks } = draw(fig([[1, 1, 200], [10, 3, 250], [100, 5, 300]]), "line", style);
  expect(xs[2] - xs[1]).toBeCloseTo(xs[1] - xs[0]);
  const labels = marks.filter(m => m.kind === "text");
  expect(labels.map(m => m.text)).toEqual(expect.arrayContaining([
    "时间 (s) · log₁₀", "温度 (K)", "电压 (V)", "A01", "左 · 观测", "右 · 温度", "10", "100",
  ]));
  expect(labels.every(m => m.font === style.font)).toBe(true);
  const traces = marks.filter(m => m.kind === "path" && m.dash && m.points.length === 3);
  expect(traces).toHaveLength(2);
  expect(traces[0]).toMatchObject({ stroke: palette[0] });
  expect(traces[1]).toMatchObject({ stroke: palette[1] });
  expect(traces[0]).toMatchObject({ points: "points" in traces[1] && traces[1].points });
  check(marks);
});

it("clips a manual range without joining hidden intervals, shows truncation and handles zero cursor", () => {
  const style = { ...baseStyle, yRange: [0, 1] as [number, number], legend: "off" as const };
  const { marks } = draw(fig([[0, 0], [1, 2], [2, 0]]), "line", style, { region: [2, 1], cursor: 0 });
  const traces = marks.filter(m => m.kind === "path" && m.stroke === palette[0]);
  expect(traces).toHaveLength(2);
  expect(marks.some(m => m.kind === "text" && m.text.includes("已裁切"))).toBe(true);
  expect(marks.some(m => m.kind === "circle" && m.r === 8)).toBe(true);
  expect(marks.some(m => m.kind === "rect" && m.x > 0 && m.w > 0)).toBe(true);
  expect(() => draw(fig([[1, 2], [2, 3]]), "line", style)).toThrow(/范围/);
  check(marks);
});

it("tracks the selected row rather than the first occurrence in a repeated-x scan", () => {
  const data = fig([[3, 0], [5, 2], [3, 4]]);
  const ring = (cursorRow: number) => draw(data, "line", baseStyle, { cursor: 3, cursorRow }).marks
    .find(m => m.kind === "circle" && m.r === 8);
  const a = ring(0), b = ring(2);
  if (a?.kind !== "circle" || b?.kind !== "circle") throw new Error("missing cursor");
  expect(a.x).toEqual(b.x);
  expect(a.y).toBeGreaterThan(b.y);
  expect(ring(-1)).toBeUndefined();
});

it("shows a clipped confidence polygon and raw observations instead of inventing a line between samples", () => {
  const data = fig([[0, 0, 1], [1, 2, 2], [2, 3, 3]]);
  const band = { columns: ["x", "lo", "hi"], rows: [[0, -1, 2], [1, 1, 3], [2, 2, 4]] };
  const { marks } = draw(data, "line", { ...baseStyle, yRange: [0, 3], xRange: [0.25, 1.5] }, { band });
  expect(marks.some(m => m.kind === "path" && m.closed && m.fill)).toBe(true);
  expect(marks.some(m => m.kind === "path" && m.stroke === palette[0])).toBe(false);
  expect(marks.some(m => m.kind === "circle" && m.fill === palette[0] && m.y > 100)).toBe(true);
  expect(() => draw(data, "line", { ...baseStyle, dual: true }, { band })).toThrow(/同一纵轴/);
  check(marks);
});

it("rejects invalid log, error bounds and oversized inputs rather than dropping measurements", () => {
  expect(() => draw(fig([[0, 1]]), "line", { ...baseStyle, logX: true })).toThrow(/对数/);
  expect(() => draw(fig([[1, 2, 2]]), "error", { ...baseStyle, logY: true })).toThrow(/对数/);
  expect(() => draw(fig([[1, 2, -1]]), "error", baseStyle)).toThrow(/非负/);
  const samples = Array.from({ length: 4096 }, (_, i) => [i, i % 5, i % 9, 3]);
  check(draw(fig(samples), "line", baseStyle).marks);
  check(draw(fig(samples.map(r => r.slice(0, 3))), "error", baseStyle).marks);
  expect(() => draw(fig(samples), "scatter", baseStyle)).toThrow(/6000/);
  expect(() => draw(fig(samples), "line", { ...baseStyle, dots: "show" })).toThrow(/图形过密/);
});

it("reactively edits title, line thickness and presets, rejecting a reversed manual range", () => {
  function Test() {
    const [style, change] = useState(baseStyle);
    return <Editor style={style} change={change} />;
  }
  render(<Test />);
  const title = screen.getByLabelText("图表标题");
  fireEvent.change(title, { target: { value: "输入响应" } });
  expect(title).toHaveValue("输入响应");
  const width = screen.getByLabelText("曲线线宽");
  fireEvent.change(width, { target: { value: "4" } });
  expect(width).toHaveValue("4");
  fireEvent.click(screen.getByRole("button", { name: "纸刊单栏" }));
  expect(screen.getByLabelText("字体")).toHaveValue("Times New Roman");
  expect(title).toHaveValue("输入响应");
  fireEvent.change(screen.getByLabelText("X 轴下限"), { target: { value: "9" } });
  fireEvent.change(screen.getByLabelText("X 轴上限"), { target: { value: "1" } });
  fireEvent.click(screen.getByRole("button", { name: "应用X 轴范围" }));
  expect(screen.getByRole("alert")).toHaveTextContent("上限应大于下限");
});

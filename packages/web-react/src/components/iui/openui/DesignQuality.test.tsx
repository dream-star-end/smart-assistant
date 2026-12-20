import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { Diagram } from "./Diagram";
import OpenUiBlock from "./OpenUiBlock";
import { crosses, throughPoint, type Obstacle } from "./diagramGeometry";
import { annotate } from "./diagramLabels";
import { Outcome } from "./Visuals";

afterEach(cleanup);

it("tests strokes, not just bounding boxes, and distinguishes a disk from an empty ring", () => {
  const label = { x: 100, y: 100, width: 30 };
  expect(crosses(label, [[0, 0, 160, 160]])).toBe(true);
  expect(crosses(label, [[0, 0, 200, 120]])).toBe(false);
  expect(crosses(label, [[100, 100, 100, 100]])).toBe(true);
  expect(crosses(label, [{ x: 100, y: 100, r: 40, filled: false }])).toBe(false);
  expect(crosses(label, [{ x: 100, y: 100, r: 40, filled: true }])).toBe(true);
  expect(crosses(label, [{ x: 100, y: 60, r: 40, filled: false }])).toBe(true);
});

it("keeps clear anchors fixed and moves obstructed labels off the ink", () => {
  const scene: Obstacle[] = [[30, 100, 290, 100], { x: 160, y: 100, r: 6, filled: true }];
  const labels = [{ x: 160, y: 100, text: "支点" }, { x: 100, y: 100, text: "杠杆" }, { x: 50, y: 42, text: "左侧" }];
  const result = annotate(labels, scene);
  expect(result.legend).toBe(false);
  expect(result.placed[2]).toMatchObject(labels[2]);
  for (const box of result.placed) expect(crosses(box, scene)).toBe(false);
});

it("uses non-overlapping keys even for eight identical anchors against a border", () => {
  const labels = Array.from({ length: 8 }, (_, i) => ({ x: 2, y: 2, text: "同一位置" + i }));
  const obstacles: Obstacle[] = [[0, 0, 0, 200], [0, 0, 320, 0]];
  const { placed, legend } = annotate(labels, obstacles);
  expect(legend).toBe(true);
  placed.forEach((p, i) => {
    expect(p.text).toBe(String(i + 1));
    expect(crosses(p, obstacles)).toBe(false);
    expect(placed.slice(0, i).some(q =>
      Math.abs(q.x - p.x) < (q.width + p.width) / 2 && Math.abs(q.y - p.y) < 18)).toBe(false);
  });
  expect(annotate(labels, obstacles).placed).toEqual(placed);
});

it("retains readable values in a dense diagram and does not treat captions as markup", () => {
  const values = Array.from({ length: 8 }, (_, i) => "测量值" + i + ".1973");
  const { container } = render(<Diagram title="图例" marks={[
    ["line", 10, 50, 300, 50], ...values.map(v => ["label", 10, 50, v]),
  ]} />);
  expect(container.querySelector("figure")).toHaveAttribute("data-label-mode", "legend");
  expect(container.querySelectorAll("text")).toHaveLength(8);
  values.forEach(v => expect(container).toHaveTextContent(v));
  expect(container.querySelector("path")).toBeTruthy();
});

it("interpolates the point, preserves a valid outside handle, and checks real X and Y extrema", () => {
  const curve = throughPoint(20, 170, 140, 50, 260, 170);
  expect(curve?.path).toBe("M 20 170 Q 140 -70 260 170");
  expect(curve?.chords[9].slice(-2)).toEqual([140, 50]);
  expect(throughPoint(10, 0, 150, 1, 300, 190)).toBeNull();
  expect(throughPoint(310, 80, 319, 100, 0, 120)).toBeNull();
});

it.each([
  ["curve", 10, 0, 150, 1, 300, 190],
  ["curve", 10, 60, NaN, 60, 70, 30],
  ["curve", 10, 60, 50, 20, "70", 60],
  ["curve", 10, 60, 50, 20, 70, 60, "url(x)"],
  ["measure", 30, 30, 30, 30, "空"],
  ["measure", 20, 1, 180, 1, "刻度越界"],
  ["measure", 20, 20, 180, 20, { text: "1" }],
  ["measure", 20, 20, 180, 20, Infinity],
])("does not paint a partially invalid %s", (...mark) => {
  const { container } = render(<Diagram title="示意" marks={[["dot", 50, 50, 5], mark]} />);
  expect(container.querySelector("[data-diagram-fallback]")).toBeVisible();
  expect(container.querySelector("svg")).toBeNull();
});

it("charges dimension captions to the label budget and escapes the text", () => {
  const mark = ["measure", 20, 130, 220, 130, "<image>"];
  const { container, rerender } = render(<Diagram title="尺寸" marks={[mark]} />);
  expect(container.querySelectorAll("line")).toHaveLength(3);
  expect(container.querySelector("image")).toBeNull();
  expect(container.querySelector("text")).toHaveTextContent("<image>");
  expect(container.querySelector("text")).not.toHaveAttribute("y", "130");
  rerender(<Diagram title="尺寸" marks={Array(9).fill(mark)} />);
  expect(container.querySelector("svg")).toBeNull();
});

it("keeps the original input focused while the primary result resolves and the graphic follows", () => {
  const before = [
    "root = Col([scene])", "$x = 2", "scene = Experiment([out,slide,area,side],[pic])",
    'slide = Slider($x,"长度",1,5)', 'area = Metric("覆盖",$x * 4,"平方米")',
    'side = Metric("宽度",4,"米")', "",
  ].join("\n");
  const after = before + [
    'out = Outcome("结余",3-$x,"米",$x > 3 ? "超长" : "可放下",$x > 3 ? "amber" : "green")',
    'pic = Diagram("剖面",[["curve",20,150,20+$x*20,40,20+$x*40,150],["measure",20,174,20+$x*40,174,$x+" 米"]])',
  ].join("\n");
  const { container, rerender } = render(<OpenUiBlock code={before} live />);
  const control = screen.getByRole("slider");
  control.focus();
  fireEvent.change(control, { target: { value: "4" } });
  rerender(<OpenUiBlock code={after} />);
  expect(control).toHaveFocus();
  expect(container.querySelectorAll("[data-reading]")).toHaveLength(2);
  expect(screen.getByText("超长")).toBeVisible();
  expect(screen.getByText("16平方米")).toBeVisible();
  expect(container.querySelector("path")).toHaveAttribute("d", "M 20 150 Q 100 -70 180 150");
  expect(container.querySelector("text")).toHaveTextContent("4 米");
  fireEvent.click(screen.getByRole("button", { name: "恢复默认值" }));
  expect(screen.getByText("可放下")).toBeVisible();
  expect(container.querySelector("text")).toHaveTextContent("2 米");
});

it("suppresses misleading verdicts and ignores unknown tone strings", () => {
  const { container, rerender } = render(<Outcome label="合计" value={NaN} detail="已达标" />);
  expect(container).toHaveTextContent("—");
  expect(container).not.toHaveTextContent("已达标");
  rerender(<Outcome label="合计" value={12} detail="安全" tone={"url(bad)" as "green"} />);
  expect(container.innerHTML).not.toContain("url(bad)");
  expect(container).toHaveTextContent("安全");
});

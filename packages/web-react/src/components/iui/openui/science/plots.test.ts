import { describe, expect, it } from "vitest";
import { isolines, lattice, ramp, tiles } from "./grid";
import { plot } from "./plots";
import { scale } from "./plotAxes";
import { palette, type Figure, type Mark } from "./types";

function data(rows: number[][], columns = ["距离", "振幅", "偏差", "第四列"].slice(0, rows[0]?.length)): Figure {
  return { title: "阵列实验", xLabel: "基线 (km)", yLabel: "时延 (ns)", zLabel: "功率 (dB)", data: { rows, columns } };
}

function bounded(marks: Mark[]) {
  expect(marks.length).toBeLessThanOrEqual(6500);
  const points = marks.flatMap(m => m.kind === "path" ? m.points : [[m.x, m.y]]);
  expect(points.length).toBeGreaterThan(0);
  expect(points.length).toBeLessThanOrEqual(30000);
  expect(points.every(([x, y]) => x >= 0 && x <= 900 && y >= 0 && y <= 540)).toBe(true);
  expect(marks.every(m => m.kind !== "text" || !/NaN|Infinity/.test(m.text))).toBe(true);
}

describe("scientific axes and ordered series", () => {
  it("preserves observation order, multiple series, units, titles and legend entries", () => {
    const fig = data([[0, 0, 1], [3, 2, 1], [1, 0, 2]], ["X", "基准", "对照"]);
    const marks = plot("line", fig);
    bounded(marks);
    expect(marks.flatMap(m => m.kind === "text" ? [m.text] : [])).toEqual(expect.arrayContaining(
      [fig.title, fig.xLabel, fig.yLabel, "基准", "对照"]));
    for (const color of palette.slice(0, 2)) {
      const trace = marks.find(m => m.kind === "path" && m.stroke === color && m.points.length === 3);
      if (trace?.kind !== "path") throw new Error("missing trace");
      const [a, b, c] = trace.points;
      expect(b[0]).toBeGreaterThan(c[0]);
      expect(c[0]).toBeGreaterThan(a[0]);
    }
  });

  it("highlights only the sampled angle, including a zero-degree cursor", () => {
    const fig = data([[0, 1], [0.5, 0.9], [1, 0.8]]);
    const cursor = (n: number) => plot("vlbi", fig, n).filter(m => m.kind === "circle" && m.r === 8);
    expect(cursor(0)).toHaveLength(1);
    expect(cursor(0.5)).toHaveLength(1);
    expect(cursor(0.25)).toHaveLength(0);
  });

  it("uses equal symmetric error extents and rejects negative or missing uncertainties", () => {
    const marks = plot("error", data([[1, 4, 2]]));
    const bar = marks.find(m => m.kind === "path" && m.points.length === 6);
    const symbol = marks.find(m => m.kind === "circle" && m.y > 100);
    if (bar?.kind !== "path" || symbol?.kind !== "circle") throw new Error("missing bar");
    expect(bar.points[0][1] - symbol.y).toBeCloseTo(symbol.y - bar.points[5][1]);
    expect(bar.points[3][1]).toBeLessThan(symbol.y);
    expect(() => plot("error", data([[1, 1, -1]]))).toThrow(/非负/);
    expect(() => plot("error", data([[1, 1]]))).toThrow(/三列/);
  });

  it("handles isolated points, microscopic spans and scientifically formatted axes", () => {
    for (const rows of [[[0, 0]], [[1e-120, -4], [3e-120, -4]], [[1e12, 0], [1e12 - 0.001, Number.MIN_VALUE]]]) {
      bounded(plot("scatter", data(rows)));
    }
    const shifted = scale([1e12 - 0.001, 1e12], "x", 0, 200, 6);
    expect(shifted.label).toContain("−");
    expect(new Set(shifted.labels.map(t => t.value)).size).toBe(shifted.labels.length);
    expect(scale([1e-8, 4e-8], "y", 400, 0, 5).labels[0].value).toContain("e-");
    expect(() => plot("line", data([[0, NaN]]))).toThrow(/数值/);
  });

  it("enforces output bounds without silent sampling or series loss", () => {
    const many = Array.from({ length: 4096 }, (_, i) => [i, i % 30, i % 9, i % 3]);
    bounded(plot("line", data(many)));
    bounded(plot("error", data(many.map(a => a.slice(0, 3)))));
    bounded(plot("scatter", data(many.slice(0, 2000))));
    expect(() => plot("scatter", data(many))).toThrow(/6000/);
    expect(() => plot("line", data([...many, many[0]]))).toThrow(/4096/);
  });
});

describe("rectilinear plots", () => {
  const points = [[0, 1, 2], [4, 1, 3], [4, 0, 1], [0, 0, 0]];
  it("indexes unordered observations by coordinate; missing, repeated and malformed cells fail closed", () => {
    expect(lattice(points)).toEqual({ xs: [0, 4], ys: [0, 1], z: [[0, 1], [2, 3]] });
    expect(() => lattice([...points, points[1]])).toThrow(/重复/);
    expect(() => lattice([...points, [3, 0, 1]])).toThrow(/不完整/);
    expect(() => lattice([...points, [4, 5, Infinity]])).toThrow(/数值/);
    expect(ramp(0)).not.toBe(ramp(1));
    const cells = tiles({ xs: [10, 20, 90], ys: [8, 4], z: [[0, 1, 2], [3, 4, 5]] }, ramp);
    expect(cells[1]).toMatchObject({ x: 15, y: 6, w: 40, h: 2 });
  });

  it("interpolates actual edge positions and resolves exact saddles by crossing", () => {
    const bounds = { xs: [0, 100], ys: [60, 0] };
    const levels = [{ value: 1, stroke: palette[0] }];
    const segment = isolines({ ...bounds, z: [[0, 4], [0, 4]] }, levels);
    expect(segment[0]).toMatchObject({ points: [[25, 60], [25, 0]] });
    const cross = isolines({ ...bounds, z: [[0, 2], [2, 0]] }, levels);
    expect(cross).toHaveLength(2);
    expect(cross[0]).toMatchObject({ points: [[50, 60], [50, 0]] });
    expect(cross[1]).toMatchObject({ points: [[100, 30], [0, 30]] });
    const constant = data(points.map(([x, y]) => [x, y, 3]));
    expect(plot("contour", constant).some(m => m.kind === "text" && m.text.includes("常量场"))).toBe(true);
    bounded(plot("heatmap", constant));
  });

  it("keeps worst-case checkerboard contours and color scales within the figure budget", () => {
    const samples = Array.from({ length: 1600 }, (_, i) => {
      const x = i % 40, y = Math.floor(i / 40);
      return [x, y, (x + y) % 2];
    });
    for (const mode of ["heatmap", "contour"] as const) bounded(plot(mode, data(samples)));
  });
});

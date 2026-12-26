import { expect, it } from "vitest";
import { ramp } from "./grid";
import { space, spatialDemo } from "./space";
import { clip, projection } from "./spaceGeometry";
import type { Figure, Mark, Mode, Point } from "./types";

const view = { yaw: 35, pitch: 30, zoom: 1 };
const figure = (mode: Mode): Figure => ({
  title: "空间示例", xLabel: "X (m)", yLabel: "Y (m)", zLabel: "Z (m)", data: spatialDemo(mode),
});

function onPaper(marks: Mark[]) {
  const pts: Point[] = [];
  for (const mark of marks) {
    if (mark.kind === "path") pts.push(...mark.points);
    else pts.push([mark.x, mark.y]);
  }
  expect(pts.length).toBeGreaterThan(0);
  expect(pts.length).toBeLessThan(30000);
  expect(pts.every(([x, y]) => x >= 0 && x <= 900 && y >= 0 && y <= 540)).toBe(true);
  expect(marks.length).toBeLessThan(6500);
}

it("preserves physical length ratios in an orthographic vector plot, projecting Z upwards", () => {
  const { project } = projection([[0, 0, 0], [4, 6, 2]], { yaw: 0, pitch: 0, zoom: 1 }, false);
  const a = project([0, 0, 0]), b = project([4, 0, 2]), c = project([0, 6, 0]);
  expect(c.at).toEqual(a.at);
  expect(c.depth).toBeLessThan(a.depth);
  expect(a.at[1] - b.at[1]).toBeGreaterThan(0);
  expect((b.at[0] - a.at[0]) / (a.at[1] - b.at[1])).toBeCloseTo(2);
});

it("retains axis units, camera changes and data without mutating user rows", () => {
  for (const mode of ["surface", "orbit", "vector"] as const) {
    const f = figure(mode), input = JSON.stringify(f);
    const a = space(mode, f, view), b = space(mode, f, { yaw: 180, pitch: -80, zoom: 1.5 });
    onPaper(a);
    onPaper(b);
    expect(a.find(m => m.kind === "text" && m.text === "X (m)")).toBeDefined();
    expect(a.find(m => m.kind === "path")).not.toEqual(b.find(m => m.kind === "path"));
    expect(JSON.stringify(f)).toEqual(input);
  }
});

it("draws far surfaces before near surfaces independently of row order", () => {
  const f = figure("surface");
  f.data.rows = [[1, 1, 1], [0, 1, 1], [1, 0, 0], [0, 0, 0]];
  const centers = space("surface", f, { yaw: 0, pitch: 0, zoom: 1 }).flatMap(mark =>
    mark.kind === "path" && mark.fill && mark.width === 0.7 ? [mark.fill] : []);
  expect(centers).toEqual([ramp(2 / 3), ramp(1 / 3)]);
});

it("clips both crossing segments and faces, retaining only visible geometry", () => {
  expect(clip([[-100, 111], [800, 111]])).toEqual([[24, 111], [608, 111]]);
  expect(clip([[-10, 151], [-10, 212]])).toEqual([]);
  const polygon = clip([[115, 201], [130, 790], [285, 201]], true);
  expect(polygon).toHaveLength(4);
  expect(polygon.every(p => p[1] <= 482)).toBe(true);
});

it("rejects invalid frames, incomplete lattices and excess vector rows", () => {
  const field = figure("vector");
  field.data.rows = Array(257).fill([0, 0, 0, 0, 1, 1]);
  expect(() => space("vector", field, view)).toThrow(/256/);
  field.data.rows = [[0, 0, 0, NaN, 1, 1]];
  expect(() => space("vector", field, view)).toThrow();
  const surface = figure("surface");
  surface.data.rows.pop();
  expect(() => space("surface", surface, view)).toThrow();
  expect(() => space("orbit", figure("orbit"), { ...view, zoom: Infinity })).toThrow();
});

it("keeps degenerate, tiny and dense samples finite and inside the vector budget", () => {
  const f = figure("vector");
  f.data.rows = [[0, 0, 0, 0, 0, 0]];
  onPaper(space("vector", f, view));
  const curve = figure("orbit");
  curve.data.rows = Array.from({ length: 4096 }, (_, i) => [Number.MIN_VALUE * i, 1, 2]);
  onPaper(space("orbit", curve, view));
  const surface = figure("surface");
  surface.data.rows = Array.from({ length: 1600 }, (_, i) => [i % 40, Math.floor(i / 40), i % 2 ? 1e12 : -1e12]);
  onPaper(space("surface", surface, { ...view, zoom: 1.5 }));
});

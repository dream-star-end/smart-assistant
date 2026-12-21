import { expect, it } from "vitest";
import { buildField, fieldTable, potential, wave } from "./fieldData";
import { gpuDefaults as base, readGPU } from "./settings";
import { transform, viewHeight, viewWidth } from "./projection";
import { spatialDemo } from "../space";
import type { Data } from "../types";

const grid: Data = {
  columns: ["x", "y", "z"],
  rows: [[3,5,8],[0,5,5],[3,-1,2],[0,-1,-1],[0,1,1],[3,1,4]],
};

it("validates replayed controls without accepting script, implicit play state or extreme transforms", () => {
  expect(readGPU(JSON.parse(JSON.stringify(base)))).toEqual(base);
  expect(readGPU({ ...base, yaw: 0.45, zoom: 1.33 }).zoom).toBe(1.33);
  for (const bad of [{ model: "custom" }, { opacity: -3 }, { yaw: 181 }, { zoom: 40 }, { clip: 1 },
    { height: 0 }, { cycle: NaN }, { angle: -180 }, { slice: 101 }, { shape: "__proto__" },
    { playing: true }, { shader: "not allowed" }, { scale: "constructor" }]) {
    expect(() => readGPU({ ...base, ...bad })).toThrow();
  }
});

it("keeps calibrated wave amplitude and field symmetries independent of the camera", () => {
  expect(wave(0,0,60,0)).toBe(1);
  expect(wave(0,0,90,90)).toBeCloseTo(0);
  expect(wave(0,0.5,60,0)).toBeCloseTo(0);
  expect(wave(0.5,1.1,0,0)).toBeCloseTo(-1);
  expect(potential(0,0.1,0.2)).toBe(0);
  expect(potential(0.6,0,0.5)).toBeCloseTo(8.98755179*(2-1/1.3));
  expect(potential(-0.6,0,0.5)).toBeCloseTo(-potential(0.6,0,0.5));
  const s = { ...base, model: "wave" as const, cycle: 73 };
  const sample = fieldTable(grid,s);
  expect(sample.rows).toHaveLength(37*37);
  expect(sample.rows.every(r => Math.abs(r[2]) <= 1)).toBe(true);
  const scene = buildField(sample,"line",s);
  expect(scene.faces).toHaveLength(36*36*6);
  expect(scene.range).toEqual([-1,1]);
  expect(fieldTable(grid,{ ...base, cycle:47 })).toBe(grid);
});

it("slices an irregular measured grid on actual Y coordinates, with fixed scales and no fabricated samples", () => {
  const raw = JSON.stringify(grid);
  const scene = buildField(grid, "surface", base);
  expect(scene.cut).toBe(1);
  expect(scene.slice.rows).toEqual([[0,1,1],[3,1,4]]);
  expect(scene.faces.length).toBe(12);
  const half = buildField(grid, "surface", { ...base,clip:true });
  expect(half.faces.length).toBe(6);
  expect(half.range).toEqual(scene.range);
  const zero = buildField(grid, "surface", { ...base,clip:true,slice:0 });
  expect(zero.faces).toHaveLength(0);
  expect(zero.dots).toHaveLength(2);
  expect(JSON.stringify(grid)).toBe(raw);
  expect(() => buildField({ ...grid, rows:grid.rows.slice(1) }, "surface", base)).toThrow();
  expect(buildField(grid,"surface",{ ...base,shape:"points" }).dots.length).toBe(grid.rows.length);
});

it("preserves 3D vector length, connects trajectories in order and keeps the camera affine", () => {
  const vector = buildField({ columns: ["x","y","z","u","v","w"], rows: [[1,1,1,3,4,0]] }, "vector", base);
  expect(vector.range).toEqual([5,5]);
  expect(vector.lines).toHaveLength(2);
  expect(vector.limits).toEqual([[1,4],[1,5],[1,1]]);
  const orbit = spatialDemo("orbit");
  expect(buildField(orbit,"orbit",base).lines).toHaveLength(2*(orbit.rows.length-1));
  const { project, scale } = transform({ ...base,yaw:0,pitch:0 });
  expect(project([1,0,1])).toEqual({ x:viewWidth/2+scale, y:viewHeight/2-scale, depth:0 });
  expect(() => fieldTable({ ...grid,rows:Array(4097).fill([0,1,2]) },base)).toThrow();
  expect(() => fieldTable({ ...grid,rows:[[1,2,Infinity]] },base)).toThrow();
});

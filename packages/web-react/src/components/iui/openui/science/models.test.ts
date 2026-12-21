import { expect, it } from "vitest";
import { compute, params } from "./models";
import type { Data } from "./types";

it("restores defaults, enforces model domains and bounds the whole data series", () => {
  for (const mode of ["wave", "interference", "vlbi", "array"] as const) {
    const spec = params(mode);
    expect(compute(mode, []).data.rows).toEqual(compute(mode, spec.map(p => p.value)).data.rows);
    for (const edge of ["min", "max"] as const) {
      const { rows } = compute(mode, spec.map(p => p[edge])).data;
      expect(rows.length).toBeLessThanOrEqual(4096);
      expect(rows.every(([x, y], i) => Number.isFinite(x) && Number.isFinite(y) &&
        (!i || x > rows[i - 1][0]))).toBe(true);
    }
    for (const n of [spec[0].min - 1, spec[0].max + 1, NaN, Infinity]) {
      expect(() => compute(mode, [n])).toThrow();
    }
    expect(() => compute(mode, [...spec.map(p => p.value), 1])).toThrow();
  }
  expect(params("spectrum")).toEqual([]);
  expect(() => compute("line", [])).toThrow();
  expect(() => compute("array", [3.5])).toThrow();
});

it("derives sine samples from amplitude, Hertz and degree phase", () => {
  const sample = compute("wave", [2, 3, 90]);
  expect(sample.data.rows[0][1]).toBeCloseTo(3);
  expect(sample.data.rows[256]).toEqual([0.25, -3]);
  expect(sample.reading).toContain("500 ms");
  expect(compute("wave", [2, 0]).data.rows.every(([, y]) => y === 0)).toBe(true);
});

it("converts mixed units for coherent slits and resolves the first dark fringe", () => {
  // 500 nm, 0.25 mm, 1 m: adjacent maxima are ~2 mm apart near x=0.
  const { data, reading } = compute("interference", [500, 0.25, 1]);
  expect(data.rows[1000]).toEqual([0, 1]);
  expect(data.rows[1100][1]).toBeCloseTo(0, 10);
  expect(data.rows[1200][1]).toBeCloseTo(1, 8);
  expect(data.rows[900][1]).toBeCloseTo(data.rows[1100][1]);
  expect(reading).toContain("2 mm");
  expect(compute("interference", [800, 0.05, 3]).reading).toContain("超出");
});

it("preserves unity at main and grating lobes, including visible endfire", () => {
  const broadside = compute("array", [4, 0.5, 0]);
  expect(broadside.data.rows[900]).toEqual([0, 1]);
  expect(broadside.data.rows[1200][1]).toBeCloseTo(0, 10);
  expect(broadside.reading).toContain("无栅瓣");
  const grating = compute("array", [8, 1, 30]);
  expect(grating.data.rows[600][1]).toBeCloseTo(1);
  expect(grating.data.rows[1200][1]).toBeCloseTo(1);
  expect(grating.reading).toContain("有栅瓣");
  expect(compute("array", [8, 1, 0]).data.rows[0][1]).toBe(1);
});

it("reports VLBI delay in microseconds and projected length in kilometers", () => {
  const sample = compute("vlbi", [1000]);
  expect(sample.data.rows[0][1]).toBeCloseTo(3335.640952, 6);
  expect(sample.data.rows.at(-1)).toEqual([90, 0]);
  expect(sample.reading).toContain("1667.82 μs");
  expect(sample.reading).toContain("866.03 km");
  expect(compute("vlbi", [1000, 90]).reading).toContain("1000.00 km");
});

function signal(n: number, amplitude: (i: number) => number): Data {
  return {
    columns: ["t", "x"],
    rows: Array.from({ length: n }, (_, i) => [10 + i / n, amplitude(i)]),
  };
}

it("normalizes one-sided amplitudes including DC, odd final bin and even Nyquist", () => {
  for (const n of [8, 9, 10, 31, 4095, 4096]) {
    const last = Math.floor(n / 2);
    const source = signal(n, i => 2 + 1.75 * Math.sin(4 * Math.PI * i / n) + Math.cos(last * 2 * Math.PI * i / n));
    const { data, reading, formula } = compute("spectrum", [], source);
    expect(data.rows.length).toBe(last + 1);
    expect(data.rows[last][0]).toBeCloseTo(last, 7);
    expect(data.rows[0][1]).toBeCloseTo(2, 9);
    expect(data.rows[2][1]).toBeCloseTo(1.75, 9);
    expect(data.rows[last][1]).toBeCloseTo(1, 9);
    expect(data.rows[1][1]).toBeCloseTo(0, 9);
    expect(formula).toContain("矩形窗");
    expect(reading).toContain("直流");
  }
  expect(compute("spectrum", [], signal(8, () => 0)).reading).toContain("全零");
});

it("matches a direct DFT at every bin without trimming or padding input data", () => {
  for (const n of [11, 18, 32]) {
    const input = signal(n, i => Math.cos(i * 0.442) - i / 17);
    const { rows } = compute("spectrum", [], input).data;
    for (const [k, [, magnitude]] of rows.entries()) {
      let x = 0, y = 0;
      for (const [i, [, sample]] of input.rows.entries()) {
        x += sample * Math.cos(2 * Math.PI * k * i / n);
        y -= sample * Math.sin(2 * Math.PI * k * i / n);
      }
      const scale = k === 0 || 2 * k === n ? 1 : 2;
      expect(magnitude).toBeCloseTo(Math.hypot(x, y) * scale / n, 10);
    }
  }
});

it("refuses invalid timestamps, unsupported sizes and non-numeric samples", () => {
  expect(() => compute("spectrum", [])).toThrow();
  for (const size of [7, 4097]) expect(() => compute("spectrum", [], signal(size, i => i))).toThrow();
  for (const row of [[10, 0], [10.23, 0], [10.25, NaN], [10.25, 1e13], [10.25, 2, 3]]) {
    const s = signal(8, i => i);
    s.rows[2] = row;
    expect(() => compute("spectrum", [], s)).toThrow();
  }
});

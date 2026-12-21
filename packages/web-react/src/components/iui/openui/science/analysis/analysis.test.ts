import { expect, it } from "vitest";
import type { Data } from "../types";
import { analyze, defaults } from "./index";

const pair = (rows: number[][]): Data => ({ columns: ["x","y"], rows });
const signal = (n: number, fs: number, y: (i: number) => number) =>
  pair(Array.from({ length: n }, (_, i) => [i / fs, y(i)]));
const tone = signal(256, 128, i => 2 * Math.sin(i * Math.PI / 8) + 0.5 * Math.cos(i * Math.PI * 21 / 64));
const amp = (y: number[], k: number) =>
  2 * y.reduce((s, v, i) => s + v * Math.sin(2 * Math.PI * k * i / y.length), 0) / y.length;

it("summarizes the second series without dropping flagged values or modifying source order", () => {
  const data = pair([[0,50],[1,2],[2,3],[3,1],[4,4]]);
  const stats = analyze("stats", data);
  expect(stats.data).toEqual(data);
  expect(stats.reading).toContain("均值 12");
  expect(stats.reading).toContain("中位数 3");
  expect(stats.warnings.join()).toContain("1 点");
  expect(analyze("stats", pair([[1,0]])).reading).toContain("样本标准差 未定义");
});

it("returns OLS residuals in acquisition order and pointwise mean intervals at sorted x", () => {
  // yhat = 0.9 + 0.9x; SSE = .7, Sxx=5, t(.975,2)=4.302653
  const fit = analyze("linear", pair([[3,4],[1,2],[2,2],[0,1]]));
  expect(fit.data.rows.map(r => r[0])).toEqual([0,1,2,3]);
  expect(fit.residuals?.rows[0][1]).toBeCloseTo(0.4, 12);
  expect(fit.data.rows[1][2]).toBeCloseTo(1.8, 12);
  const width = 4.302653 * Math.sqrt(0.35 * (0.25 + 0.25 / 5));
  expect(fit.band?.rows[1][1]).toBeCloseTo(1.8 - width, 9);
  expect(fit.band?.rows[1][2]).toBeCloseTo(1.8 + width, 9);
  expect(fit.reading).toContain("R² = 0.852632");
  expect(analyze("linear", pair([[0,1],[1,1]])).band).toBeUndefined();
});

it("resolves an offset quadratic and log-space fit and refuses a singular design", () => {
  const points = Array.from({ length: 12 }, (_,i) => [1e12 - i/8, i*i - 3*i + 1]);
  const quad = analyze("quadratic", pair(points));
  for (const [,e] of quad.residuals!.rows) expect(e).toBeCloseTo(0, 10);
  const exponential = analyze("exponential", pair([[0,3],[1,6],[2,12],[3,24]]));
  expect(exponential.data.rows[2][2]).toBeCloseTo(12, 10);
  expect(exponential.reading).toContain("R² = 1 ");
  expect(() => analyze("exponential", pair([[0,0],[1,2]]))).toThrow(/正/);
  expect(() => analyze("linear", pair([[1,1],[1,3]]))).toThrow(/横坐标/);
  expect(() => analyze("quadratic", pair([[1,2],[2,3],[1,4]]))).toThrow(/二次/);
  expect(analyze("linear", pair([[1,10],[2,10],[3,10]])).reading).toContain("未定义");
});

it.each(["rect", "hann", "hamming"] as const)("corrects %s coherent gain and normalizes PSD by squared window energy", window => {
  const options = { ...defaults, window };
  const fft = analyze("fft", tone, options);
  expect(fft.data.rows[16][0]).toBe(8);
  expect(fft.data.rows[16][1]).toBeCloseTo(2, 10);
  expect(fft.data.rows[42][1]).toBeCloseTo(0.5, 10);
  expect(fft.reading).toContain("12.0412 dB");
  const psd = analyze("psd", tone, options);
  const p = psd.data.rows.reduce((s, r) => s + r[1], 0) * 0.5;
  expect(p).toBeCloseTo((2 ** 2 + 0.5 ** 2) / 2, 10);
  const edges = signal(32, 32, i => 3 + (-1) ** i);
  const line = analyze("fft", edges, options);
  expect(line.data.rows[0][1]).toBeCloseTo(3, 10);
  expect(line.data.rows[16][1]).toBeCloseTo(1, 10);
  const ac = analyze("fft", edges, { ...options, detrend: true });
  expect(ac.data.rows[0][1]).toBeCloseTo(0, 10);
});

it("matches direct DFT at every bin of an odd-length record without padding the analysis grid", () => {
  const data = signal(37, 74, i => Math.sin(0.76*i) + i * 0.03);
  const fft = analyze("fft", data, { ...defaults, window: "rect" });
  fft.data.rows.forEach(([f,a], k) => {
    const re = data.rows.reduce((s,[t,y]) => s + y * Math.cos(2 * Math.PI * t * f), 0);
    const im = data.rows.reduce((s,[t,y]) => s + y * Math.sin(2 * Math.PI * t * f), 0);
    expect(f).toBeCloseTo(k * 2, 12);
    expect(a).toBeCloseTo(Math.hypot(re,im) * (k ? 2 : 1) / 37, 10);
  });
});

it("preserves moving peaks across STFT frames and bounds both axes, labelling aggregation", () => {
  const data = signal(256, 128, i => Math.sin(2 * Math.PI * i * (i < 128 ? 8 : 16) / 128));
  const { rows } = analyze("stft", data).data;
  expect(rows).toHaveLength(7 * 33);
  expect(rows[4][1]).toBe(8);
  expect(rows[4][2]).toBeCloseTo(1, 10);
  expect(rows[6 * 33 + 8][2]).toBeCloseTo(1, 10);
  expect(rows[6 * 33 + 4][2]).toBeCloseTo(0, 10);
  const dense = analyze("stft", signal(4096, 1024, i => Math.cos(i)), { ...defaults, size: 128 });
  expect(dense.data.rows).toHaveLength(1600);
  expect(dense.warnings.join()).toContain("分组");
  expect(analyze("stft", signal(16, 16, () => 0)).warnings.join()).toContain("缩短");
});

it("convolves symmetric FIRs, preserves DC at low pass and isolates the target tone", () => {
  const samples = signal(1024, 256, i => Math.sin(2*Math.PI*i/32) + Math.sin(2*Math.PI*i/4));
  const filtered = (k: "low" | "high" | "band") => analyze("filter", samples,
    { ...defaults, filter: k, high: 0.75 }).data.rows.slice(64,-64).map(r => r[2]);
  const low = filtered("low"), high = filtered("high"), band = filtered("band");
  expect(amp(low,28)).toBeCloseTo(1,2);
  expect(amp(low,224)).toBeCloseTo(0,2);
  expect(amp(band,224)).toBeCloseTo(1,2);
  expect(amp(band,28)).toBeCloseTo(0,2);
  expect(amp(high,224)).toBeCloseTo(1,2);
  const dc = analyze("filter", signal(32, 32, () => 3));
  expect(dc.data.rows.every(r => Math.abs(r[2] - 3) < 1e-10)).toBe(true);
});

it("reports normalized correlation with positive lag for a delayed third column", () => {
  const data = signal(16, 8, i => Number(i === 2));
  const dual = { columns: [...data.columns,"z"], rows: data.rows.map((r,i) => [...r, -2 * Number(i === 6)]) };
  expect(analyze("correlation", data).data.rows[15]).toEqual([0,1]);
  const [lag, value] = analyze("correlation", dual).data.rows[19];
  expect(lag).toBe(0.5);
  expect(value).toBeCloseTo(-1, 12);
  expect(() => analyze("correlation", signal(8, 8, () => 1), { ...defaults, detrend: true })).toThrow(/能量/);
});

it("refuses gaps, bad units of scale, NaNs, time reversal and out-of-domain settings", () => {
  const data = signal(16, 8, i => i);
  data.rows[3][0] += 0.002;
  for (const method of ["filter","fft","psd","stft","correlation"] as const) {
    expect(() => analyze(method, data)).toThrow(/采样/);
  }
  expect(() => analyze("fft", signal(32, -1, i => i))).toThrow(/递增/);
  expect(() => analyze("stats", signal(4097, 128, i => i))).toThrow();
  expect(() => analyze("linear", pair([[0,NaN],[1,2]]))).toThrow();
  expect(() => analyze("filter", tone, { ...defaults, filter: "band", high: 0.1 })).toThrow(/高截止/);
  expect(() => analyze("filter", tone, { ...defaults, cutoff: 0 })).toThrow();
  expect(() => analyze("stft", tone, { ...defaults, size: 8192 })).toThrow();
});

it("matches direct linear correlation including negative lags at a non-radix length", () => {
  const n = 173;
  const a = Array.from({ length: n }, (_, i) => Math.sin(i / 7) + i / n);
  const b = Array.from({ length: n }, (_, i) => Math.cos(i / 3) - i / n);
  const product = Math.hypot(...a) * Math.hypot(...b);
  const dual = { columns: ["t","a","b"], rows: a.map((v, i) => [i / 64, v, b[i]]) };
  const output = analyze("correlation", dual).data;
  expect(output.rows).toHaveLength(2 * n - 1);
  for (const [time, value] of output.rows) {
    const lag = time * 64;
    const direct = a.reduce((acc, v, i) => acc + v * (b[i + lag] ?? 0), 0) / product;
    expect(value).toBeCloseTo(direct, 12);
  }
  const long = analyze("correlation", signal(4096, 128, i => Math.sin(i)));
  expect(long.data.rows).toHaveLength(4095);
  expect(long.data.rows[2047][1]).toBeCloseTo(1, 12);
});

it("resolves a tied Hann DC and first bin as DC even on a long prime length", () => {
  const fft = analyze("fft", signal(4093, 20, () => 1));
  expect(fft.reading).toContain("@ 0 Hz");
  expect(fft.warnings.join()).toContain("直流");
});

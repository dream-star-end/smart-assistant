import type { Data } from "../types";

export type Method = "stats" | "linear" | "quadratic" | "exponential" | "fft" | "psd" | "stft" | "correlation" | "filter";
export type Options = {
  window: "rect" | "hann" | "hamming"; filter: "low" | "high" | "band";
  cutoff: number; high: number; size: number; detrend: boolean;
};
export const defaults: Options = {
  window: "hann", filter: "low", cutoff: 0.25, high: 0.65, size: 64, detrend: false,
};
export type Result = {
  data: Data; mode: "line" | "heatmap" | "scatter";
  xLabel: string; yLabel: string; zLabel?: string;
  reading: string; formula: string; warnings: string[]; residuals?: Data; band?: Data; sourceRows?: number[];
};

export function fmt(n: number) {
  if (!Number.isFinite(n)) throw new Error("计算超出数值范围，请改换单位");
  return Number(n.toPrecision(6)).toString();
}

// A compensated sum keeps small residuals when a series has a large offset.
export function sum(values: number[]) {
  let total = 0, correction = 0;
  for (const v of values) {
    const next = total + v;
    correction += Math.abs(total) >= Math.abs(v) ? (total - next) + v : (v - next) + total;
    total = next;
  }
  return total + correction;
}

export function center(values: number[]) {
  const diffs = values.map(v => v - values[0]);
  const shift = sum(diffs) / values.length;
  return { mean: sum(values) / values.length, deviations: diffs.map(v => v - shift) };
}

export const rms = (values: number[]) => Math.hypot(...values) / Math.sqrt(values.length);

// Same timing tolerance as the single-panel spectrometer. Correlation and
// filtering are no exception: their lag and cutoff labels require a real fs.
export function sampling(rows: number[][]) {
  const n = rows.length;
  if (n < 8) throw new Error("信号分析至少需要 8 个采样点");
  const start = rows[0][0], dt = (rows[n - 1][0] - start) / (n - 1);
  if (!(dt >= 5e-13)) throw new Error("时间须递增，采样间隔不得小于 0.5 皮秒");
  for (let i = 1; i < n; i++) {
    const step = rows[i][0] - rows[i - 1][0];
    const drift = rows[i][0] - start - dt * i;
    if (Math.max(Math.abs(step - dt), Math.abs(drift)) > dt * 0.001) {
      throw new Error("信号非等间隔采样，步长或累计误差超过采样间隔的 0.1%，请先重采样");
    }
  }
  return { dt, fs: 1 / dt };
}

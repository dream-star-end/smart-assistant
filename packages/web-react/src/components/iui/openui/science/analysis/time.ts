import { transform } from "../spectrum";
import type { Data } from "../types";
import { center, fmt, rms, sampling, sum, type Options, type Result } from "./common";

function detrended(values: number[], subtract: boolean) {
  return subtract ? center(values).deviations : values;
}

// Cross-correlation at lag k is the inverse transform of conj(Y) Z.
// Pad both inputs so the wraparound terms cannot enter any reported lag.
function products(y: number[], z: number[]) {
  const n = y.length;
  const size = 2 ** Math.ceil(Math.log2(2 * n - 1));
  const re = new Float64Array(size), im = new Float64Array(size);
  re.set(y);
  transform(re, im);
  const zr = z === y ? re : new Float64Array(size);
  const zi = z === y ? im : new Float64Array(size);
  if (z !== y) {
    zr.set(z);
    transform(zr, zi);
  }
  for (let i = 0; i < size; i++) {
    const a = re[i] * zr[i] + im[i] * zi[i];
    im[i] = re[i] * zi[i] - im[i] * zr[i];
    re[i] = a;
  }
  transform(re, im, true);
  return (lag: number) => re[lag < 0 ? size + lag : lag];
}

export function correlation(data: Data, o: Options): Result {
  const { dt } = sampling(data.rows);
  const n = data.rows.length, dual = data.columns.length === 3;
  const normalize = (i: number) => {
    const values = detrended(data.rows.map(r => r[i]), o.detrend);
    const norm = Math.hypot(...values);
    if (!norm) throw new Error("信号能量为零，无法计算归一化相关");
    return values.map(v => v / norm);
  };
  const y = normalize(1), z = dual ? normalize(2) : y;
  const limit = Math.min(2047, n - 1);
  const warnings: string[] = [];
  if (limit < n - 1) warnings.push("仅计算 ±2047 点以内的滞后");
  const rows: number[][] = [];
  const dotAt = products(y, z);
  let peak = 0, best = 0;
  for (let k = -limit; k <= limit; k++) {
    const v = Math.min(1, Math.max(-1, dotAt(k)));
    rows.push([k * dt, v]);
    const delta = Math.abs(v) - Math.abs(peak);
    if (delta > 1e-13 || (Math.abs(delta) <= 1e-13 && Math.abs(k) < Math.abs(best))) {
      peak = v;
      best = k;
    }
  }
  const xLabel = "滞后 (s)", yLabel = dual ? "归一化互相关" : "归一化自相关";
  return {
    mode: "line", data: { columns: [xLabel, yLabel], rows }, xLabel, yLabel, warnings,
    reading: Math.abs(peak) <= 1e-13 ? "所选滞后范围内无显著数值峰（|ρ| ≤ 10⁻¹³）" :
      `最大绝对值处 ρ = ${fmt(peak)} · 滞后 ${fmt(best * dt)} s（${best} 点）`,
    formula: (o.detrend ? "先减各列均值。" : "不去均值。") +
      "ρ[k] = Σ y[i] z[i+k] / (‖y‖₂ ‖z‖₂)，按全段能量归一化，区间外补零。" +
      (dual ? "正滞后表示第三列落后于第二列。" : "两列数据对纵轴做自相关。"),
  };
}

// Even-symmetric, odd-length FIR. A low-pass prototype has unit DC gain.
// Obtain a high pass by spectral inversion and a band pass by subtraction.
function kernel(radius: number, fraction: number) {
  const taps = Array.from({ length: 2 * radius + 1 }, (_, i) => {
    const k = i - radius;
    const ideal = k === 0 ? fraction : Math.sin(Math.PI * fraction * k) / (Math.PI * k);
    return ideal * (0.54 + 0.46 * Math.cos(Math.PI * k / radius));
  });
  const scale = sum(taps);
  return taps.map(v => v / scale);
}

export function filter(data: Data, o: Options): Result {
  const { fs } = sampling(data.rows);
  const { cutoff, high } = o;
  const band = o.filter === "band";
  if (band && !(high > cutoff)) throw new Error("带通的高截止频率必须大于低截止频率");
  const y = detrended(data.rows.map(r => r[1]), o.detrend);
  const n = y.length, radius = Math.min(64, Math.floor((n - 1) / 2));
  const lower = kernel(radius, cutoff);
  const upper = band ? kernel(radius, high) : [];
  const taps = lower.map((v, i) =>
    band ? upper[i] - v : o.filter === "high" ? Number(i === radius) - v : v);
  const filtered = y.map((_, i) => {
    let result = 0;
    for (let k = -radius; k <= radius; k++) {
      const j = i + k;
      const idx = j < 0 ? -j : j >= n ? 2 * (n - 1) - j : j;
      result += y[idx] * taps[k + radius];
    }
    return result;
  });
  const xLabel = "时间 (s)", yLabel = data.columns[1];
  const name = { low: "低通", high: "高通", band: "带通" }[o.filter];
  const interval = fmt(cutoff * fs / 2) + (band ? "–" + fmt(high * fs / 2) : "");
  const warnings = [`首尾各 ${radius} 个点依赖镜像延拓，注意边界效应`];
  if (Math.min(cutoff, band ? Math.min(high - cutoff, 1 - high) : 1 - cutoff) * taps.length < 6) {
    warnings.push("相对滤波器长度，过渡带可能过宽，请增大选段或调整截止频率");
  }
  return {
    mode: "line", xLabel, yLabel, warnings,
    data: { columns: [xLabel, o.detrend ? "输入（去均值）" : "输入", name], rows: data.rows.map(([x], i) => [x, y[i], filtered[i]]) },
    reading: `${name} ${interval} Hz · fs = ${fmt(fs)} Hz · RMS ${fmt(rms(y))} → ${fmt(rms(filtered))}`,
    formula: `${taps.length} 抽头 Hamming 窗 sinc，离线中心对齐；截止频率按奈奎斯特频率的比例设定，不是理想砖墙。`,
  };
}

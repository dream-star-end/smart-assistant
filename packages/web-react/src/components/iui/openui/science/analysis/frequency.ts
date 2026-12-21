import type { Data } from "../types";
import { spectrum } from "../spectrum";
import { center, fmt, sampling, sum, type Options, type Result } from "./common";

const windows = { rect: "矩形", hann: "Hann", hamming: "Hamming" };
const label = (o: Options) => `${windows[o.window]} 周期窗 · ${o.detrend ? "先去均值" : "保留直流"}`;

// Use the existing radix-2/Bluestein magnitude implementation for all lengths.
// The normalization below restores coherent gain in amplitude, not in power.
function bins(y: number[], dt: number, o: Options) {
  const n = y.length;
  const w = y.map((_, i) => {
    const c = Math.cos(2 * Math.PI * i / n);
    return o.window === "rect" ? 1 : o.window === "hann" ? (1 - c) / 2 : 0.54 - 0.46 * c;
  });
  const samples = o.detrend ? center(y).deviations : y;
  const peak = Math.max(...samples.map(Math.abs)) || 1;
  // Use a dimensionless index to avoid revalidating rounded timestamps on
  // small frames. Timing is checked for the entire trace prior to this step.
  const rows = samples.map((v,i) => [i, (v / peak) * w[i]]);
  const raw = spectrum({ columns: ["k","v"], rows }).data.rows;
  const weight = sum(w);
  const gain = weight / n;
  const enbw = sum(w.map(v => v * v)) / (dt * weight * weight);
  const amplitude = raw.map(r => r[1] * peak / gain);
  const density = amplitude.map((v, i) =>
    (v / Math.sqrt(enbw)) ** 2 / (i === 0 || i * 2 === n ? 1 : 2));
  return { amplitude, density, enbw };
}

// A constant input under a periodic Hann can give exactly equal corrected
// amplitudes at DC and the first bin. Prefer the lower bin within roundoff.
const argmax = (values: number[]) => values.reduce((best, v, i) => v > values[best] * (1 + 1e-12) ? i : best, 0);

export function spectrumAnalysis(method: "fft" | "psd", data: Data, o: Options): Result {
  const { rows } = data;
  const { dt, fs } = sampling(rows);
  const n = rows.length, df = fs / n;
  const samples = rows.map(r => r[1]);
  const { amplitude, density, enbw } = bins(samples, dt, o);
  const psd = method === "psd";
  const series = psd ? density : amplitude;
  const peak = argmax(series);
  const xLabel = "频率 (Hz)", yLabel = psd ? "功率谱密度 (幅值²/Hz)" : "单边幅值";
  const warnings: string[] = [];
  if (psd && !series[peak] && Math.max(...amplitude) > 0) throw new Error("功率谱低于数值下限，请先放大信号");
  // A windowed DC term can leak into the first bin. Estimate the concentration
  // of the strongest tone from the AC signal, and never present it as true SNR.
  const ac = o.detrend ? density : bins(center(samples).deviations, dt, o).density;
  const main = 1 + argmax(ac.slice(1));
  const radius = o.window === "rect" ? 0 : 1;
  const inside = ac.slice(Math.max(1, main - radius), main + radius + 1);
  const outside = ac.filter((_, k) => k && Math.abs(k - main) > radius);
  const signal = sum(inside), noise = sum(outside);
  const ratio = signal === 0 || !outside.length ? "无可用交流峰" :
    noise <= 1e-24 * signal ? "其余功率低于数值分辨率" :
      fmt(10 * Math.log10(signal / noise)) + " dB";
  const band = radius ? "及相邻一格" : "";
  if (!series[peak]) warnings.push("窗后信号为零，无法定位主频");
  else if (peak === 0) warnings.push("最大值为直流；观察交流峰可启用去均值");
  return {
    mode: "line", xLabel, yLabel, warnings,
    data: { columns: [xLabel, yLabel], rows: series.map((v, i) => [i * df, v]) },
    reading: (series[peak] ? `峰值 ${fmt(series[peak])} @ ${fmt(peak * df)} Hz` : "无峰") +
      ` · Δf ${fmt(df)} Hz · ENBW ${fmt(enbw)} Hz · 主峰与余谱比 ${ratio}`,
    formula: `按时间秒计，${label(o)}。` +
      (psd ? "单边周期图 2|X|²/(fs Σw²)" : "单边幅值 2|X|/Σw") +
      "，DC 和偶数点奈奎斯特频点不加倍。" +
      `比值按去均值后的非直流功率谱，最强频点${band}与其余频点的总功率比；含谐波和泄漏，不是仪器信噪比。`,
  };
}

type Group = { start: number; end: number; coordinate: number };
function partitions(values: number[]): Group[] {
  const count = Math.min(40, values.length);
  return Array.from({ length: count }, (_, i) => {
    const start = Math.floor(i * values.length / count);
    const end = Math.floor((i + 1) * values.length / count);
    return { start, end, coordinate: (values[start] + values[end - 1]) / 2 };
  });
}

export function spectrogram(data: Data, o: Options): Result {
  const { rows } = data;
  const { dt, fs } = sampling(rows);
  const n = rows.length;
  if (n < 16) throw new Error("时频图至少需要 16 个采样点");
  const width = Math.min(o.size, 2 ** Math.floor(Math.log2(n / 2)));
  const hop = width / 2;
  const warning = width !== o.size ? [`窗长已缩短至 ${width} 点，以便在选段内比较多个时刻`] : [];
  const count = Math.floor((n - width) / hop) + 1;
  const omitted = (n - width) % hop;
  if (omitted) warning.push(`尾部 ${omitted} 点未满一帧，未补零`);
  const y = rows.map(r => r[1]);
  const times = Array.from({ length: count }, (_, i) => rows[0][0] + (i * hop + (width - 1) / 2) * dt);
  const frequency = Array.from({ length: width / 2 + 1 }, (_, k) => k * fs / width);
  const frames = Array.from({ length: count }, (_, i) => bins(y.slice(i * hop, i * hop + width), dt, o).amplitude);
  const output: number[][] = [];
  const xs = partitions(times), ys = partitions(frequency);
  for (const x of xs) for (const f of ys) {
    let brightest = 0;
    for (let i = x.start; i < x.end; i++) {
      for (let k = f.start; k < f.end; k++) brightest = Math.max(brightest, frames[i][k]);
    }
    output.push([x.coordinate, f.coordinate, brightest]);
  }
  const aggregated = count > xs.length || frequency.length > ys.length;
  if (aggregated) warning.push("时频网格已分组取最大值，坐标为组中心，不代表精确峰位");
  const xLabel = "时间 (s)", yLabel = "频率 (Hz)", zLabel = aggregated ? "组内最大幅值" : "单边幅值";
  return {
    mode: "heatmap", xLabel, yLabel, zLabel, warnings: warning,
    data: { columns: [xLabel, yLabel, zLabel], rows: output },
    reading: `${count} 帧 · 每帧 ${width} 点 · 原始频点间隔 ${fmt(fs / width)} Hz · 步长 ${fmt(hop * dt)} s`,
    formula: `逐帧 ${label(o)}。50% 重叠，频谱按窗的相干增益校正，显示幅值而非功率。`,
  };
}

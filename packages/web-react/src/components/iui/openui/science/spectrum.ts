import type { Data } from "./types";

const tau = 2 * Math.PI;

// In-place radix-2 FFT. Only called with bounded, power-of-two work buffers.
export function transform(re: Float64Array, im: Float64Array, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    while (j & bit) { j ^= bit; bit >>= 1; }
    j ^= bit;
    if (i >= j) continue;
    [re[i], re[j]] = [re[j], re[i]];
    [im[i], im[j]] = [im[j], im[i]];
  }
  for (let span = 2; span <= n; span *= 2) {
    const delta = (inverse ? tau : -tau) / span;
    for (let offset = 0; offset < span / 2; offset++) {
      const c = Math.cos(delta * offset), s = Math.sin(delta * offset);
      for (let a = offset; a < n; a += span) {
        const b = a + span / 2;
        const x = re[b] * c - im[b] * s, y = im[b] * c + re[b] * s;
        re[b] = re[a] - x;
        im[b] = im[a] - y;
        re[a] += x;
        im[a] += y;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

function magnitudes(rows: number[][]) {
  const n = rows.length;
  const radixTwo = (n & (n - 1)) === 0;
  const size = radixTwo ? n : 2 ** Math.ceil(Math.log2(2 * n - 1));
  const re = new Float64Array(size), im = new Float64Array(size);
  if (radixTwo) {
    for (let i = 0; i < n; i++) re[i] = rows[i][1];
    transform(re, im);
  } else {
    // Bluestein: pad the convolution, NOT the observation. This preserves the
    // original frequency bins for any N. The final unit chirp cancels in |X|.
    const cr = new Float64Array(size), ci = new Float64Array(size);
    for (let i = 0; i < n; i++) {
      const phase = Math.PI * ((i * i) % (2 * n)) / n;
      const c = Math.cos(phase), s = Math.sin(phase);
      re[i] = rows[i][1] * c;
      im[i] = -rows[i][1] * s;
      cr[i] = c;
      ci[i] = s;
      if (i > 0) { cr[size - i] = c; ci[size - i] = s; }
    }
    transform(re, im);
    transform(cr, ci);
    for (let i = 0; i < size; i++) {
      const x = re[i] * cr[i] - im[i] * ci[i];
      im[i] = re[i] * ci[i] + im[i] * cr[i];
      re[i] = x;
    }
    transform(re, im, true);
  }
  return Array.from({ length: Math.floor(n / 2) + 1 }, (_, k) =>
    Math.hypot(re[k], im[k]) * (k === 0 || k * 2 === n ? 1 : 2) / n);
}

function samplePeriod(input: Data) {
  const { rows, columns } = input;
  if (!Array.isArray(rows) || rows.length < 8 || rows.length > 4096 ||
    !Array.isArray(columns) || columns.length !== 2) {
    throw new Error("频谱需要 8–4096 行、两列数据：时间（秒）和幅值。");
  }
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 2 ||
      !Number.isFinite(row[0]) || !Number.isFinite(row[1]) ||
      Math.abs(row[0]) > 1e12 || Math.abs(row[1]) > 1e12) {
      throw new Error("时间和幅值必须是绝对值不超过一万亿的有限数字。");
    }
  }
  const start = rows[0][0];
  const dt = (rows[rows.length - 1][0] - start) / (rows.length - 1);
  if (!(dt >= 5e-13)) throw new Error("时刻应递增，采样间隔不能小于 0.5 皮秒。");
  // Bound both local jitter and cumulative drift from the common time grid.
  for (let i = 1; i < rows.length; i++) {
    const step = rows[i][0] - rows[i - 1][0];
    const drift = rows[i][0] - start - dt * i;
    if (Math.max(Math.abs(step - dt), Math.abs(drift)) > dt * 0.001) {
      throw new Error("频谱要求等间隔采样，时间偏差超过采样间隔的 0.1%。请先重采样。");
    }
  }
  return dt;
}

const fmt = (x: number) => Number(x.toPrecision(6));

export function spectrum(input?: Data) {
  if (!input) throw new Error("请提供两列等间隔数据：时间（秒）和幅值。");
  const dt = samplePeriod(input);
  const n = input.rows.length;
  const df = 1 / (n * dt);
  const rows = magnitudes(input.rows).map((a, i) => [df * i, a]);
  const [frequency, amplitude] = rows.reduce((best, row) => row[1] > best[1] ? row : best);
  const peak = amplitude === 0 ? "全零信号" :
    `最大幅值 ${fmt(amplitude)}（${fmt(frequency)} Hz${frequency === 0 ? "，直流" : ""}）`;
  const xLabel = "频率 (Hz)", yLabel = "单边幅值（原单位）";
  return {
    data: { columns: [xLabel, yLabel], rows }, xLabel, yLabel,
    formula: "矩形窗，保留直流。单边幅值 2|X[k]|/N，直流与偶数点的奈奎斯特频点不加倍。",
    reading: `${peak} · 频点间隔 ${fmt(df)} Hz · N = ${n}`,
  };
}

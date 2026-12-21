import type { Data } from "../types";
import { center, fmt, rms, sum, type Result } from "./common";

export function statistics(data: Data): Result {
  const rows = data.rows.map(([x, y]) => [x, y]);
  const [xLabel, yLabel] = data.columns;
  const ordered = rows.map(r => r[1]).sort((a,b) => a-b);
  const n = ordered.length;
  const quantile = (p: number) => {
    const index = (n - 1) * p;
    const a = Math.floor(index);
    return ordered[a] + (ordered[Math.ceil(index)] - ordered[a]) * (index - a);
  };
  const { mean, deviations } = center(ordered);
  const sd = n === 1 ? "未定义" : fmt(Math.hypot(...deviations) / Math.sqrt(n - 1));
  const q1 = quantile(0.25), q3 = quantile(0.75), fence = 1.5 * (q3 - q1);
  const outside = ordered.filter(x => x < q1 - fence || x > q3 + fence).length;
  return {
    mode: "scatter", data: { columns: [xLabel, yLabel], rows }, xLabel, yLabel,
    reading: `n = ${n} · 均值 ${fmt(mean)} · 样本标准差 ${sd} · RMS ${fmt(rms(ordered))} · ` +
      `中位数 ${fmt(quantile(0.5))} · 极值 ${fmt(ordered[0])} 至 ${fmt(ordered[n - 1])} · 四分位距 ${fmt(q3 - q1)}`,
    formula: "对纵轴统计，样本方差分母 n−1。分位数按 (n−1)p 的相邻次序统计量线性插值。",
    warnings: outside ? [`${outside} 点落在 1.5 倍四分位距围栏外，仅提示，不剔除`] : [],
  };
}

// Two-sided 95% Student critical values. Small df tabulated; beyond 30
// use the normal-quantile expansion to third order in 1 / df.
function t95(df: number) {
  const table = [0,12.706205,4.302653,3.182446,2.776445,2.570582,2.446912,2.364624,2.306004,2.262157,2.228139,
    2.200985,2.178813,2.160369,2.144787,2.13145,2.119905,2.109816,2.100922,2.093024,2.085963,
    2.079614,2.073873,2.068658,2.063899,2.059539,2.055529,2.051831,2.048407,2.04523,2.042272];
  if (df <= 30) return table[df];
  const z = 1.959963984540054;
  return z + (z ** 3 + z) / (4 * df) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * df ** 2) +
    (3 * z ** 7 + 19 * z ** 5 + 17 * z ** 3 - 15 * z) / (384 * df ** 3);
}

function inner(a: number[], b: number[]) {
  return sum(a.map((v, i) => v * b[i]));
}

function term(value: number, variable: string) {
  return (value < 0 ? " − " : " + ") + fmt(Math.abs(value)) + variable;
}

export function regress(method: "linear" | "quadratic" | "exponential", data: Data): Result {
  const { rows } = data;
  const n = rows.length, quadratic = method === "quadratic", exponential = method === "exponential";
  if (n < (quadratic ? 3 : 2)) throw new Error("当前选段的样本数不足以拟合");
  const y = rows.map(r => r[1]);
  if (exponential && y.some(v => v <= 0)) throw new Error("指数拟合要求所有纵坐标为正");
  const target = exponential ? y.map(Math.log) : y;
  const { mean: avg, deviations: dy } = center(target);
  const { mean: mid, deviations: dx } = center(rows.map(r => r[0]));
  const radius = Math.max(...dx.map(Math.abs));
  if (radius === 0) throw new Error("横坐标没有变化，无法估计斜率");
  // Orthogonalize [1,t,t²] in a bounded coordinate to avoid solving the
  // ill-scaled normal equations of e.g. fine time steps on top of a Unix epoch.
  const t = dx.map(x => x / radius);
  const tt = inner(t, t);
  const c = tt / n;
  const b = inner(t.map(v => v * v), t) / tt;
  const q = t.map(v => v * v - c - b * v);
  const qq = inner(q,q);
  if (quadratic && qq <= 1e-18 * tt) throw new Error("二次项无法稳定求解，需至少三个分离的横坐标");
  const slope = inner(dy,t) / tt;
  const curvature = quadratic ? inner(dy,q) / qq : 0;
  const predictions = t.map((v, i) => {
    const fit = avg + slope * v + curvature * q[i];
    const yhat = exponential ? Math.exp(fit) : fit;
    if (!Number.isFinite(yhat) || (exponential && !yhat)) throw new Error("预测幅值超出表示范围，请检查数据量级");
    return yhat;
  });
  const errors = y.map((v, i) => v - predictions[i]);
  const rssRoot = Math.hypot(...errors);
  const total = Math.hypot(...center(y).deviations);
  const r2 = total ? fmt(1 - (rssRoot / total) ** 2) : "未定义（纵轴恒定）";
  const warnings: string[] = [];
  const [xLabel, yLabel] = data.columns;
  const order = rows.map((_, i) => i).sort((i, j) => rows[i][0] - rows[j][0]);
  const line = order.map(i => [rows[i][0], y[i], predictions[i]]);
  const residuals = { columns: [xLabel, "残差"], rows: rows.map(([x], i) => [x, errors[i]]) };
  const df = n - (quadratic ? 3 : 2);
  if (!df) warnings.push("残差自由度为零，不能据此判断拟合优度或估计区间");
  let band: Data | undefined;
  let extra = "";
  if (method === "linear" && df > 0) {
    const margin = t95(df) * rssRoot / Math.sqrt(df);
    band = { columns: [xLabel, "95% 下界", "95% 上界"], rows: order.map(i => {
      const half = margin * Math.sqrt(1 / n + t[i] ** 2 / tt);
      return [rows[i][0], predictions[i] - half, predictions[i] + half];
    }) };
    extra = " 95% 均值置信区间假定误差独立、正态且同方差，并非单次观测预测区间。";
  }
  let model: string;
  const beta = slope / radius;
  if (!quadratic && Number.isFinite(beta) && Math.abs(mid) < 100 * radius && Number.isFinite(avg - beta * mid)) {
    model = fmt(avg - beta * mid) + term(beta, "x");
  } else {
    // Keep the center as a full-precision offset from the first sample when
    // subtraction after rounding the centroid would distort the fit.
    model = fmt(avg - c * curvature) + term(slope - b * curvature, "t") +
      (quadratic ? term(curvature, "t²") : "");
    const offset = sum(rows.map(r => r[0] - rows[0][0])) / n;
    model += `；t = ((x − (${rows[0][0]})) − (${offset})) / ${radius}`;
  }
  return {
    mode: "line", data: { columns: [xLabel, "观测", "拟合"], rows: line }, xLabel, yLabel, residuals, band, sourceRows: order,
    reading: `R² = ${r2} · RMSE ${fmt(rms(errors))} · MAE ${fmt(sum(errors.map(Math.abs)) / n)} · n = ${n}`,
    formula: (exponential ? "对数域最小二乘 ln(y) = " : "最小二乘 y = ") + model +
      "。指标与残差均用原纵轴单位计算；残差 = 观测 − 拟合。" + extra, warnings,
  };
}

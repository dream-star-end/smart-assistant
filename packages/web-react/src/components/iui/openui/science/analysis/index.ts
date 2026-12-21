import type { Data } from "../types";
import { defaults, type Method, type Options, type Result } from "./common";
import { regress, statistics } from "./regression";
import { spectrumAnalysis, spectrogram } from "./frequency";
import { correlation, filter } from "./time";

export { defaults };
export type { Method, Options, Result };

export function analyze(method: Method, data: Data, options: Options = defaults): Result {
  if (!data || !Array.isArray(data.rows) || !data.rows.length || data.rows.length > 4096 ||
    !Array.isArray(data.columns) || ![2, 3].includes(data.columns.length) ||
    data.columns.some(s => typeof s !== "string" || !s.trim()) ||
    data.rows.some(r => !Array.isArray(r) || r.length !== data.columns.length ||
      !r.every(v => Number.isFinite(v) && Math.abs(v) <= 1e12))) {
    throw new Error("请选择 1–4096 行、2 或 3 列有效数据，绝对值不超过 10¹²");
  }
  if (!options || !["rect", "hann", "hamming"].includes(options.window) ||
    !["low", "high", "band"].includes(options.filter) ||
    ![options.cutoff, options.high].every(n => Number.isFinite(n) && n >= 0.01 && n <= 0.99) ||
    ![16, 32, 64, 128, 256].includes(options.size) || typeof options.detrend !== "boolean") {
    throw new Error("请检查窗函数、窗长、滤波方式和频率比例");
  }
  let result: Result;
  switch (method) {
    case "stats": result = statistics(data); break;
    case "linear": case "quadratic": case "exponential": result = regress(method, data); break;
    case "fft": case "psd": result = spectrumAnalysis(method, data, options); break;
    case "stft": result = spectrogram(data, options); break;
    case "correlation": result = correlation(data, options); break;
    case "filter": result = filter(data, options); break;
    default: throw new Error("请选择支持的分析方法");
  }
  if (method !== "correlation" && data.columns.length > 2) result.warnings.push("本项只使用前两列");
  for (const table of [result.data, result.residuals, result.band]) {
    if (table?.rows.some(r => !r.every(Number.isFinite))) throw new Error("结果超出数值范围，请更换单位后重试");
  }
  return result;
}

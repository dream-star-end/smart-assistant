import { checkData, clean, fileLimit, parseCsv } from "./csv";
import { compute, params } from "./models";
import { plot } from "./plots";
import { isMode, isModel, type Specification } from "./schema";
import { space, spatialDemo } from "./space";
import type { Data, Figure, Mode, View } from "./types";

export const names: Record<Mode, string> = {
  line: "折线", scatter: "散点", error: "误差棒", heatmap: "热力图", contour: "等高线",
  surface: "三维曲面", vector: "三维向量场", orbit: "三维轨迹", spectrum: "单边幅度谱",
  vlbi: "VLBI 时延", array: "线阵方向图", wave: "正弦波", interference: "双缝干涉",
};
export const camera: View = { yaw: 35, pitch: 30, zoom: 1 };
export const spatial = (mode: Mode) => mode === "surface" || mode === "orbit" || mode === "vector";
export type Session = {
  mode: Mode; title: string; input: Data | null; source: string;
  labels: string[]; view: View; values: number[];
};

function demo(mode: Mode): Data {
  if (spatial(mode)) return spatialDemo(mode);
  if (mode === "heatmap" || mode === "contour") return spatialDemo("surface");
  if (mode === "spectrum") {
    const rows = Array.from({ length: 256 }, (_, i) => [
      i / 256, Math.sin(Math.PI * i / 8) + 0.42 * Math.cos(Math.PI * i / 3.2),
    ]);
    return { columns: ["时间 (s)", "信号"], rows };
  }
  const error = mode === "error";
  return {
    columns: error ? ["x", "y", "σ"] : ["x", "A", "B"],
    rows: Array.from({ length: 15 }, (_, i) => [i, Math.exp(-i / 8) * Math.cos(i / 1.8),
      error ? 0.06 + i / 200 : Math.sin(i / 2) / 2]),
  };
}
function labelsOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 3) throw new Error("请检查坐标名称");
  return value.map(s => clean(s));
}
function calibrated(mode: Mode, given: unknown): number[] {
  const settings = params(mode);
  if (!Array.isArray(given) || given.length > settings.length) throw new Error("参数数量不符");
  return settings.map((p, i) => {
    const n = i < given.length ? given[i] : p.value;
    const tick = (n - p.min) / p.step;
    if (!Number.isFinite(n) || n < p.min || n > p.max || Math.abs(tick - Math.round(tick)) > 1e-6) {
      throw new Error(p.name + "需在 " + p.min + "–" + p.max + " 之间，步长 " + p.step);
    }
    return n;
  });
}

export function initial(spec: Specification): Session {
  const { mode, rows } = spec;
  if (!isMode(mode)) throw new Error("图形类型不支持");
  const labels = labelsOf(spec.labels ?? []);
  const title = clean(spec.title, 48);
  const note = spec.source === undefined ? "" : " · " + clean(spec.source, 140);
  const values = calibrated(mode, spec.params ?? []);
  if (isModel(mode)) {
    if (rows?.length || labels.length) throw new Error("模型自动定义坐标和采样，不能混入观测数据");
    return { mode, values, title, labels, input: null, source: "解析模型" + note, view: camera };
  }
  if (!rows?.length) {
    if (note || labels.length) throw new Error("缺少数据，请提供数值行或使用默认示例");
    return { mode, values, title, labels, input: demo(mode), source: "合成示例 · 非观测数据", view: camera };
  }
  const columns = ["x", "y", "z", "u", "v", "w"].slice(0, rows[0].length);
  return { mode, values, title, labels, input: checkData(columns, rows), source: "内联数据" + note, view: camera };
}

export function choices(n: number): Mode[] {
  if (n === 6) return ["vector"];
  if (n === 3) return ["line", "scatter", "error", "heatmap", "contour", "surface", "orbit"];
  if (n === 2) return ["line", "scatter", "spectrum"];
  if (n === 4) return ["line", "scatter"];
  throw new Error("请提供 2、3、4 列数值或 6 列向量");
}

export function evaluate(session: Session) {
  const { mode, title, input, values, labels, view, source } = session;
  const model = isModel(mode);
  if (model === !!input || (input && !choices(input.columns.length).includes(mode))) {
    throw new Error("数据维度与图形类型不匹配");
  }
  const result = model || mode === "spectrum" ? compute(mode, values, input ?? undefined) : null;
  const data = result?.data ?? input!;
  const [x, y, z] = data.columns;
  const multi = (mode === "scatter" || mode === "line") && data.columns.length > 2;
  const fig: Figure = {
    data, title: source.startsWith("合成示例") ? "示例 · " + title : title,
    xLabel: result?.xLabel ?? labels[0] ?? x,
    yLabel: result?.yLabel ?? labels[1] ?? (multi ? "数值" : y),
    zLabel: labels[2] ?? z ?? "z",
  };
  const marks = spatial(mode) ? space(mode, fig, view) : plot(mode, fig, mode === "vlbi" ? values[1] : undefined);
  if (!marks.length || marks.length > 6500 || marks.reduce((v,m) => v + (m.kind === "path" ? m.points.length : 0), 0) > 30000) {
    throw new Error("图形过密，请减少数据点");
  }
  return { marks, fig, reading: result?.reading, formula: result?.formula };
}

// A snapshot contains only the raw inputs and a bounded, versioned description,
// never executable code, a URL, DOM, SVG, or a previously computed output.
export function snapshot(s: Session) {
  const text = JSON.stringify({ format: "oc-science", version: 1, ...s });
  if (new TextEncoder().encode(text).length > fileLimit) throw new Error("实验文件超过 1 MiB，请减少输入行数");
  return text;
}

export function restore(text: string): Session {
  if (text.length > fileLimit) throw new Error("实验文件过大");
  const obj = JSON.parse(text);
  if (!obj || obj.format !== "oc-science" || obj.version !== 1 || !isMode(obj.mode) ||
    !obj.view || Object.keys(obj).some(k => !["format","version","title","mode","source","view","labels","values","input"].includes(k))) {
    throw new Error("不支持此实验文件，请使用科学图表导出的 JSON");
  }
  const { mode } = obj;
  const { yaw, pitch, zoom } = obj.view;
  if (![yaw, pitch, zoom].every(Number.isFinite) || Math.abs(yaw) > 180 || Math.abs(pitch) > 80 || zoom < 0.6 || zoom > 1.5) {
    throw new Error("视角参数超出范围");
  }
  const labels = labelsOf(obj.labels);
  if (isModel(mode) && (obj.input !== null || labels.length)) throw new Error("模型不能混入观测数据");
  return {
    mode, title: clean(obj.title, 48), source: clean(obj.source, 160), view: { yaw, pitch, zoom },
    input: isModel(mode) ? null : checkData(obj.input?.columns, obj.input?.rows),
    labels, values: calibrated(mode, obj.values),
  };
}

export async function readFile(file: File, preferred: Mode): Promise<Session> {
  if (!file.size || file.size > fileLimit) throw new Error("请选择不超过 1 MiB 的非空文件");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  if (/\.json$/i.test(file.name)) return restore(text);
  if (!/\.(csv|tsv)$/i.test(file.name)) throw new Error("接受 CSV、TSV 或实验 JSON");
  const input = parseCsv(text);
  const modes = choices(input.columns.length);
  const mode = modes.includes(preferred) ? preferred : modes[0];
  return {
    title: clean(file.name.replace(/\.[^.]+$/, "").slice(0, 48), 48), input, mode,
    source: "本地数据 · " + clean(file.name.slice(0, 120), 120), values: [], labels: [], view: camera,
  };
}

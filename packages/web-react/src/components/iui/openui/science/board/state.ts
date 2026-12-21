import { defaults, type Method, type Options } from "../analysis";
import { checkData, clean, fileLimit } from "../csv";
import { baseStyle, readStyle, type Style } from "../edition/style";
import { camera, evaluate, readFile, restore, snapshot, spatial, type Session } from "../experiment";
import { gpuDefaults, readGPU, type GPUSettings } from "../gpu/settings";
import { isModel, type BoardKind } from "../schema";
import type { Data } from "../types";

export const methods: Record<Method, string> = {
  stats: "描述统计", linear: "线性拟合", quadratic: "二次拟合", exponential: "指数拟合",
  fft: "幅度谱", psd: "功率谱密度", stft: "时频图", filter: "数字滤波", correlation: "相关分析",
};
export const units = { s: 1, ms: 1e-3, "μs": 1e-6, ns: 1e-9 };
export type Unit = keyof typeof units;
export type Tab = "analysis" | "field" | "large";
export type State = {
  session: Session; tab: Tab; method: Method; options: Options; style: Style; gpu: GPUSettings;
  zoom: boolean; first: number; last: number; cursor: number; series: number; unit: Unit;
};
export type Ledger = { now: State; versions: State[] };

export function dataFor(s: Session): Data {
  if (s.input) return s.input;
  return evaluate(s).fig.data;
}

export function initialize(session: Session, preset: BoardKind): State {
  const data = dataFor(session);
  const n = data.rows.length;
  const time = session.labels[0] || data.columns[0];
  const unit = /\bms\b|毫秒/i.test(time) ? "ms" : /[μµ]s|\bus\b|微秒/i.test(time) ? "μs" : /\bns\b|纳秒/i.test(time) ? "ns" : "s";
  const method: Method = Object.hasOwn(methods, preset) ? preset as Method : preset === "signal" || preset === "spectrum" || preset === "wave" ? "fft" :
    preset === "fit" ? "linear" : "stats";
  const tab = preset === "large" ? "large" : preset === "field" || spatial(session.mode) ? "field" : "analysis";
  return {
    session, tab, method, options: defaults, unit, gpu: { ...gpuDefaults, ...session.view,
      shape:preset === "cloud" ? "points" : "auto",
      model:preset === "waves" ? "wave" : preset === "dipole" ? "dipole" : "input" },
    zoom: false, first: 0, last: n - 1, series: 1,
    cursor: session.mode === "vlbi" ? session.values[1] * 2 : Math.floor((n - 1) / 2), style: baseStyle,
  };
}

export function segment(input: Data, source: string): State {
  const session: Session = { mode: "line", title: "长序列选段", labels: [], input: checkData(input.columns, input.rows),
    provenance: undefined, source: clean(source, 160), values: [], view: camera };
  return initialize(session, "linked");
}

const maxVersions = 6;
export function remember({ now, versions }: Ledger): Ledger {
  if (now.tab === "large") throw new Error("请先把长序列选段送回分析，再保存版本。");
  if (versions.length >= maxVersions) throw new Error("最多保存 6 个版本，先导出或移除旧版本。");
  return { now, versions: [now, ...versions] };
}

export const maxBytes = fileLimit * 4;
export function encode(book: Ledger) {
  const encodeState = (s: State) => {
    if (s.tab === "large") throw new Error("长序列请先选择区间送回分析。");
    return { ...s, session: JSON.parse(snapshot(s.session)) };
  };
  const text = JSON.stringify({
    format: "oc-research", version: 1, now: encodeState(book.now), versions: book.versions.map(encodeState),
  });
  if (new TextEncoder().encode(text).length > maxBytes) throw new Error("版本合计超过 4 MiB，请分批导出。");
  return text;
}

function object(x: unknown, keys: string[]) {
  if (!x || typeof x !== "object" || Array.isArray(x) ||
    Object.keys(x).length !== keys.length || !keys.every(k => Object.hasOwn(x, k))) {
    throw new Error("配置字段不完整或包含未知内容。");
  }
  return x as Record<string, unknown>;
}
function pick<T extends string>(x: unknown, values: readonly T[]): T {
  const found = values.find(v => v === x);
  if (found === undefined) throw new Error("选项无法识别。");
  return found;
}
function number(x: unknown, lo: number, hi: number, integer = true) {
  if (typeof x !== "number" || !Number.isFinite(x) || x < lo || x > hi || (integer && !Number.isInteger(x))) {
    throw new Error("输入超出允许范围。");
  }
  return x;
}
function decodeState(x: unknown): State {
  const v = object(x, ["session", "tab", "method", "options", "unit", "gpu", "first", "last", "cursor", "series", "style","zoom"]);
  const session = restore(JSON.stringify(v.session));
  // Imported provenance is informational only. Do not dereference its paths.
  const data = dataFor(session);
  const lo = number(v.first, 0, data.rows.length - 1);
  const opts = object(v.options, Object.keys(defaults));
  if (typeof v.zoom !== "boolean") throw new Error("缩放开关无效。");
  if (typeof opts.detrend !== "boolean" || ![16,32,64,128,256].includes(Number(opts.size))) throw new Error("采样选项无效。");
  return {
    session, tab: pick(v.tab, ["analysis", "field"]), method: pick(v.method, Object.keys(methods) as Method[]),
    zoom: v.zoom, style: readStyle(v.style), gpu: readGPU(v.gpu), first: lo,
    last: number(v.last, lo, data.rows.length - 1), cursor: number(v.cursor, 0, data.rows.length - 1),
    series: number(v.series, 1, session.mode === "error" ? 1 : data.columns.length - 1), unit: pick(v.unit, Object.keys(units) as Unit[]),
    options: { window: pick(opts.window, ["rect","hann","hamming"]), filter: pick(opts.filter, ["low","high","band"]),
      cutoff: number(opts.cutoff, 0.01, 0.99, false), high: number(opts.high, 0.01, 0.99, false),
      size: number(opts.size, 16, 256), detrend: opts.detrend },
  };
}

export function decode(text: string): Ledger {
  if (text.length > maxBytes) throw new Error("工作台文件过大。");
  const v = object(JSON.parse(text), ["format","version","now","versions"]);
  if (v.format !== "oc-research" || v.version !== 1 || !Array.isArray(v.versions) || v.versions.length > maxVersions) {
    throw new Error("不支持此工作台版本。");
  }
  return { now: decodeState(v.now), versions: v.versions.map(decodeState) };
}

export async function importBoard(file: File, current: State, versions: State[] = []): Promise<Ledger> {
  if (!file.size || file.size > maxBytes) throw new Error("请选择非空的工作台文件（最大 4 MiB）。");
  if (/\.json$/i.test(file.name)) {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    const obj = JSON.parse(text);
    if (obj?.format === "oc-research") return decode(text);
  }
  const preferred = current.tab === "field" ? "surface" : current.session.mode === "error" ? "error" : "line";
  const s = await readFile(file, preferred);
  const next = initialize(s, s.mode);
  if (next.tab === "analysis" && !isModel(s.mode) && current.tab === "analysis") next.method = current.method;
  return { now: next, versions };
}

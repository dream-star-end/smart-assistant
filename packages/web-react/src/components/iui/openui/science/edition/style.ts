import { clean } from "../csv";
import { color, ink, palette } from "../types";

export const palettes = {
  ocean: palette,
  contrast: [color(0, 85, 134), color(174, 64, 10), color(130, 72, 157)],
  warm: [color(162, 63, 29), color(20, 117, 98), color(101, 75, 154)],
  ink: [ink, color(88, 91, 97), color(129, 132, 139)],
};
export const fonts = ["Arial", "Times New Roman", "Courier New"] as const;
export type Range = [number, number] | null;
export type Style = {
  font: typeof fonts[number]; size: number; lineWidth: number;
  palette: keyof typeof palettes; legend: "top" | "bottom" | "off";
  layout: "single" | "double"; dash: boolean; dots: "auto" | "show" | "hide";
  grid: boolean; dual: boolean; logX: boolean; logY: boolean; logRight: boolean;
  title: string; xLabel: string; yLabel: string; rightLabel: string; annotation: string;
  xRange: Range; yRange: Range; rightRange: Range;
};

export const baseStyle: Style = {
  font: "Arial", size: 17, lineWidth: 2.4, palette: "ocean", legend: "top",
  layout: "double", dash: false, dots: "auto", grid: true, dual: false,
  logX: false, logY: false, logRight: false, title: "", xLabel: "", yLabel: "",
  rightLabel: "", annotation: "", xRange: null, yRange: null, rightRange: null,
};

export function checkedRange(v: unknown, log: boolean): Range {
  if (v === null) return null;
  if (!Array.isArray(v) || v.length !== 2 || !Number.isFinite(v[0]) ||
    !Number.isFinite(v[1]) || !(v[1] > v[0]) || !Number.isFinite(v[1] - v[0])) {
    throw new Error("坐标上限应大于下限，且范围应为有限数。");
  }
  if (log && !(v[0] > 0)) throw new Error("对数轴的上下限必须大于零。");
  return [v[0], v[1]];
}

// Imported styles are declarative data. No CSS, markup, named paths or classes.
export function readStyle(raw: unknown): Style {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
    Object.keys(raw).some(k => !Object.hasOwn(baseStyle, k)) ||
    Object.keys(baseStyle).some(k => !Object.hasOwn(raw, k))) {
    throw new Error("图形样式字段不完整或无法识别。");
  }
  const v = raw as Record<string, unknown>;
  const pick = <T extends string>(k: string, options: readonly T[]) => {
    const chosen = options.find(s => s === v[k]);
    if (!chosen) throw new Error("未知的图形样式。");
    return chosen;
  };
  const flag = (k: string) => {
    const b = v[k];
    if (typeof b !== "boolean") throw new Error("图形样式开关无效。");
    return b;
  };
  const label = (s: unknown, max: number) => s === "" ? "" : clean(s, max);
  const { size, lineWidth } = v;
  if (typeof size !== "number" || !Number.isInteger(size) || size < 12 || size > 24 ||
    typeof lineWidth !== "number" || !Number.isFinite(lineWidth) || lineWidth < 0.5 || lineWidth > 6) {
    throw new Error("字号需为 12–24 的整数，线宽需在 0.5–6 之间。");
  }
  const logX = flag("logX"), logY = flag("logY"), logRight = flag("logRight");
  return {
    font: pick("font", fonts), size, lineWidth, logX, logY, logRight,
    palette: pick("palette", ["ocean", "contrast", "warm", "ink"]),
    legend: pick("legend", ["top", "bottom", "off"]),
    layout: pick("layout", ["single", "double"]), dots: pick("dots", ["auto", "show", "hide"]),
    dash: flag("dash"), grid: flag("grid"), dual: flag("dual"),
    title: label(v.title, 60), annotation: label(v.annotation, 80),
    xLabel: label(v.xLabel, 32), yLabel: label(v.yLabel, 32), rightLabel: label(v.rightLabel, 32),
    xRange: checkedRange(v.xRange, logX), yRange: checkedRange(v.yRange, logY),
    rightRange: checkedRange(v.rightRange, logRight),
  };
}

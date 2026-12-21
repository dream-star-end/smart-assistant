import { grid, ink, muted, type Mark, type Point } from "./types";

export function text(x: number, y: number, value: string, size: number, width: number,
  anchor: "start" | "middle" | "end" = "start", color = ink): Mark {
  // Size for the artboard, not a particular DOM font or browser zoom.
  const units = Array.from(value).reduce((n, c) => n + (c.charCodeAt(0) > 127 || /[MW]/.test(c) ? 1.05 : 0.66), 0);
  return { kind: "text", x, y, text: value, size: Math.min(size, width / Math.max(units, 1)), anchor, color };
}

export function line(points: Point[], stroke: string, width = 1): Mark {
  return { kind: "path", points, stroke, width };
}

function numberLabel(v: number): string {
  if (v === 0) return "0";
  if (Math.abs(v) >= 100000 || Math.abs(v) < 0.001) {
    const [significand, exponent] = v.toExponential(4).split("e");
    return Number(significand) + "e" + Number(exponent);
  }
  return String(Number(v.toPrecision(5)));
}

function ticks(lo: number, hi: number, target: number) {
  const raw = (hi - lo) / target;
  const base = 10 ** Math.floor(Math.log10(raw));
  if (!base || base < 1e-300) return [lo, hi];
  const step = [1, 2, 2.5, 5, 10].map(k => k * base).find(n => n >= raw) ?? raw;
  const first = Math.ceil(lo / step);
  const values: number[] = [];
  // Iterate a bounded integer index, never increment a rounded float.
  for (let i = 0; i <= target; i++) {
    const v = (first + i) * step;
    if (lo <= v && v <= hi) values.push(v);
  }
  return values.length > 1 ? values : [lo, hi];
}

export function scale(values: number[], caption: string, a: number, b: number, target: number, inset = 0) {
  const min = Math.min(...values), max = Math.max(...values);
  const half = min === max ? (min === 0 ? 1 : Math.abs(min) * 0.1 || Number.MIN_VALUE) : 0;
  const low = min - half, high = max + half;
  const span = high - low;
  if (!(span > 0 && Number.isFinite(span))) throw new Error("坐标范围无效，请检查数据量级。");
  // Do not silently produce identical tick labels on a very large DC offset.
  // Only the displayed ticks are relative; projection uses the raw samples.
  const offset = Math.abs(low) / span > 100 ? low : 0;
  const label = offset ? caption + " − (" + String(offset) + ")" : caption;
  const start = a + Math.sign(b - a) * inset;
  const length = b - Math.sign(b - a) * inset - start;
  const fraction = (v: number) => (v - low) / span;
  const project = (v: number) => start + length * fraction(v);
  const labels = ticks(low - offset, high - offset, target).map(v => ({
    value: numberLabel(v), at: start + length * ((v - (low - offset)) / span),
  }));
  return { min, max, project, fraction, label, labels, format: (v: number) => numberLabel(v - offset) };
}

export type Box = { left: number; top: number; right: number; bottom: number };
type Scale = ReturnType<typeof scale>;

export function axes({ left, right, top, bottom }: Box, x: Scale, y: Scale, field: boolean) {
  const marks: Mark[] = [
    text(left, top - 18, y.label, 17, field ? 370 : 710),
    text((left + right) / 2, 516, x.label, 18, right - left, "middle"),
  ];
  for (const tick of x.labels) {
    if (!field) marks.push(line([[tick.at, top], [tick.at, bottom]], grid));
    marks.push(line([[tick.at, bottom], [tick.at, bottom + 7]], muted, 1.3),
      text(tick.at, bottom + 27, tick.value, 16, 96, "middle", muted));
  }
  for (const tick of y.labels) {
    if (!field) marks.push(line([[left, tick.at], [right, tick.at]], grid));
    marks.push(line([[left - 7, tick.at], [left, tick.at]], muted, 1.3),
      text(left - 13, tick.at + 5, tick.value, 16, left - 25, "end", muted));
  }
  if (field) marks.push(line([[left, bottom], [left, top], [right, top], [right, bottom]], grid));
  marks.push(line([[left, top], [left, bottom], [right, bottom]], muted, 1.5));
  return marks;
}

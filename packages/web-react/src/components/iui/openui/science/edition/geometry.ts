import { scale, type Box } from "../plotAxes";
import type { Point } from "../types";
import type { Range } from "./style";

export function axis(values: number[], manual: Range, log: boolean, caption: string,
  a: number, b: number, target: number) {
  const min = Math.min(...values), max = Math.max(...values);
  if (!Number.isFinite(min) || !Number.isFinite(max)) throw new Error("数值超限，请检查数据。");
  const cropped = !!manual && (manual[0] > min || manual[1] < max);
  if (!log) {
    const linear = scale(manual ?? [min, max], caption, a, b, target, manual ? 0 : 8);
    return { label: linear.label, labels: linear.labels, project: linear.project, cropped };
  }
  if (min <= 0) throw new Error("对数轴要求所有数据（含误差范围、置信带）严格为正。");
  let [low, high] = manual ?? [min, max];
  if (low === high) {
    low = Math.max(Number.MIN_VALUE, low / 10);
    high = Math.min(Number.MAX_VALUE, high * 10);
  }
  const start = Math.log10(low), end = Math.log10(high);
  if (!(end > start)) throw new Error("对数范围过窄，请改用线性轴。");
  const inset = manual ? 0 : Math.sign(b - a) * 8;
  const at = (t: number) => a + inset + t * (b - a - 2 * inset);
  const project = (value: number) => at((Math.log10(value) - start) / (end - start));
  const ticks: number[] = [];
  const stride = Math.max(1, Math.ceil((end - start) / target));
  for (let p = Math.ceil(start); p <= end; p += stride) ticks.push(10 ** p);
  // On a sub-decade window, place ticks uniformly in log space but print the
  // actual measurements, not their logarithms. Never accept duplicate labels.
  if (ticks.length < 2) {
    ticks.length = 0;
    ticks.push(low);
    for (let i = 1; i < target; i++) {
      const value = 10 ** (start + i / target * (end - start));
      if (value < high && value > ticks[ticks.length - 1]) ticks.push(value);
    }
    ticks.push(high);
  }
  const labels = ticks.map(v => ({ at: project(v), value: String(Number(v.toPrecision(5))) }));
  if (new Set(labels.map(t => t.value)).size !== labels.length) {
    throw new Error("对数刻度精度不足，请放宽范围或使用线性轴。");
  }
  return { label: caption + " · log₁₀", labels, project, cropped };
}

export function inside(p: Point, b: Box) {
  return p[0] >= b.left && p[0] <= b.right && p[1] >= b.top && p[1] <= b.bottom;
}

// Clip each segment independently and never join runs across a hidden section.
// Clamp after intersection to absorb sub-pixel rounding at the clipping plane.
export function runs(points: Point[], b: Box): Point[][] {
  const output: Point[][] = [];
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i - 1], dx = points[i][0] - x, dy = points[i][1] - y;
    let lo = 0, hi = 1;
    const edge = (d: number, space: number) => {
      if (d === 0) return space >= 0;
      if (d < 0) lo = Math.max(lo, space / d);
      else hi = Math.min(hi, space / d);
      return lo <= hi;
    };
    if (!edge(-dx, x - b.left) || !edge(dx, b.right - x) ||
      !edge(-dy, y - b.top) || !edge(dy, b.bottom - y)) continue;
    const interpolate = (t: number): Point => [
      Math.min(b.right, Math.max(b.left, x + t * dx)),
      Math.min(b.bottom, Math.max(b.top, y + t * dy)),
    ];
    const prev = output[output.length - 1];
    if (prev && inside(points[i - 1], b)) prev.push(interpolate(hi));
    else output.push([interpolate(lo), interpolate(hi)]);
  }
  return output;
}

// Sutherland–Hodgman clipping for a monotonically ordered confidence polygon.
export function clipBand(points: Point[], box: Box) {
  let output = points;
  function cut(dim: 0 | 1, edge: number, sign: number) {
    const input = output;
    output = [];
    let a = input[input.length - 1];
    for (const b of input) {
      const visible = (b[dim] - edge) * sign >= 0;
      if (visible !== ((a[dim] - edge) * sign >= 0)) {
        const t = (edge - a[dim]) / (b[dim] - a[dim]);
        output.push(dim === 0 ? [edge, a[1] + t * (b[1] - a[1])] : [a[0] + t * (b[0] - a[0]), edge]);
      }
      if (visible) output.push(b);
      a = b;
    }
  }
  cut(0, box.left, 1); cut(0, box.right, -1);
  cut(1, box.top, 1); cut(1, box.bottom, -1);
  return output;
}

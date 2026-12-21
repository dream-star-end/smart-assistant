import { color, type Mark, type Point } from "./types";

// Rectilinear samples; do not fill holes, silently average duplicates, or
// assume that consecutive rows are equally spaced / in plotting order.
export function lattice(rows: number[][]) {
  if (!Array.isArray(rows) || rows.length < 4 || rows.length > 1600 ||
    rows.some(r => !Array.isArray(r) || r.length !== 3 || !r.every(Number.isFinite))) {
    throw new Error("网格需要 x、y、z 三列数值，两个方向各 2–40 个坐标。");
  }
  const axis = (i: number) => [...new Set(rows.map(r => r[i]))].sort((a, b) => a - b);
  const xs = axis(0), ys = axis(1);
  if (xs.length < 2 || ys.length < 2 || xs.length > 40 || ys.length > 40) {
    throw new Error("网格的 x、y 方向各需要 2–40 个不同的坐标。");
  }
  const z = ys.map(() => xs.map(() => NaN));
  for (const [x, y, value] of rows) {
    const row = z[ys.indexOf(y)], i = xs.indexOf(x);
    if (Number.isFinite(row[i])) throw new Error("存在重复网格点，每个 (x, y) 只能有一个 z 值。");
    row[i] = value;
  }
  if (xs.length * ys.length !== rows.length) throw new Error("网格不完整，需为每个 (x, y) 组合提供一个 z 值。");
  return { xs, ys, z };
}

// Ordered luminance, dark violet through blue and teal to warm yellow.
// Coefficients are data encodings, not CSS chrome.
const stops = [[54, 26, 92], [51, 82, 145], [26, 138, 149], [87, 192, 125], [252, 225, 83]];
export function ramp(t: number): string {
  const u = (Number.isFinite(t) ? Math.max(0, Math.min(1, t)) : 0) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(u));
  const channel = (j: number) => stops[i][j] + (stops[i + 1][j] - stops[i][j]) * (u - i);
  return color(channel(0), channel(1), channel(2));
}

type Samples = { xs: number[]; ys: number[]; z: number[][] };

// Bounds are midpoints in projected coordinates, clipped at the outermost
// observations; irregularly spaced axes keep their true relative distances.
export function tiles({ xs, ys, z }: Samples, shade: (v: number) => string): Mark[] {
  const edges = (a: number[]) => [a[0], ...a.slice(1).map((v, i) => (a[i] + v) / 2), a[a.length - 1]];
  const x = edges(xs), y = edges(ys);
  return z.flatMap((row, j) => row.map((v, i): Mark => ({
    kind: "rect", x: x[i], y: y[j + 1], w: x[i + 1] - x[i], h: y[j] - y[j + 1], fill: shade(v),
  })));
}

export type Level = { value: number; stroke: string };

// Marching squares in screen coordinates, with linear edge interpolation and
// a bilinear asymptotic decider for checkerboard cells. A corner exactly on
// the level is classified consistently across adjoining cells.
export function isolines({ xs, ys, z }: Samples, levels: Level[]): Mark[] {
  const marks: Mark[] = [];
  for (const { value, stroke } of levels) {
    for (let j = 0; j < ys.length - 1; j++) {
      for (let i = 0; i < xs.length - 1; i++) {
        const a = z[j][i], b = z[j][i + 1], c = z[j + 1][i + 1], d = z[j + 1][i];
        if (value <= Math.min(a, b, c, d) || value > Math.max(a, b, c, d)) continue;
        const x = xs[i], y = ys[j], x1 = xs[i + 1], y1 = ys[j + 1];
        const crosses = (u: number, v: number) => (u < value) !== (v < value);
        const points: Point[] = [];
        if (crosses(a, b)) points.push([x + (x1 - x) * ((value - a) / (b - a)), y]);
        if (crosses(b, c)) points.push([x1, y + (y1 - y) * ((value - b) / (c - b))]);
        if (crosses(d, c)) points.push([x + (x1 - x) * ((value - d) / (c - d)), y1]);
        if (crosses(a, d)) points.push([x, y + (y1 - y) * ((value - a) / (d - a))]);
        function join(m: number, n: number) {
          const p = points[m], q = points[n];
          if (p[0] !== q[0] || p[1] !== q[1]) {
            marks.push({ kind: "path", points: [p, q], stroke, width: 2.5 });
          }
        }
        if (points.length === 2) join(0, 1);
        else if (points.length === 4) {
          const scale = Math.max(Math.abs(a - value), Math.abs(b - value), Math.abs(c - value), Math.abs(d - value));
          const det = ((a - value) / scale) * ((c - value) / scale) -
            ((b - value) / scale) * ((d - value) / scale);
          if (det === 0) { join(0, 2); join(1, 3); }
          else if (det > 0) { join(0, 1); join(2, 3); }
          else { join(0, 3); join(1, 2); }
        }
        // Callers retry with fewer complete levels. Never return a partial line.
        if (marks.length > 6000) throw new RangeError("等值线过密，请减少网格点。");
      }
    }
  }
  return marks;
}

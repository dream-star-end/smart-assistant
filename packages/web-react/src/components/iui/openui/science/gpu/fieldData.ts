import { lattice, ramp } from "../grid";
import { color, palette, type Data, type Mode } from "../types";
import type { GPUSettings } from "./settings";

export type XYZ = [number, number, number];
export type Extent = [number, number];
export type Vert = { p: XYZ; tint: string };
type Geometry = "surface" | "points" | "orbit" | "vector";

const rad = Math.PI / 180;
export function wave(x: number, y: number, angle: number, phase: number) {
  // Two plane waves with unit peak amplitude, wavelength 1 m and symmetric
  // directions ±angle/2 around the X axis. Return the mean displacement.
  return Math.cos(2 * Math.PI * x * Math.cos(angle * rad / 2) - phase * rad)
    * Math.cos(2 * Math.PI * y * Math.sin(angle * rad / 2));
}

export function potential(x: number, y: number, height: number) {
  // +1 nC at (0.6,0,0) m, −1 nC at (−0.6,0,0) m. Probe z >= 0.1 m.
  return 8.98755179 * (1 / Math.hypot(x - 0.6, y, height) - 1 / Math.hypot(x + 0.6, y, height));
}

export function fieldTable(data: Data, s: GPUSettings): Data {
  if (s.model === "input") {
    if (data.columns.length < 2 || data.columns.length > 6 || !data.rows.length || data.rows.length > 4096 ||
      data.rows.some(r => r.length !== data.columns.length || !r.every(n => Number.isFinite(n) && Math.abs(n) <= 1e12))) {
      throw new Error("三维查看需要 1–4096 行有限数值，绝对值不超过 10¹²");
    }
    return data;
  }
  const rows: number[][] = [];
  for (let j = -18; j <= 18; j++) for (let i = -18; i <= 18; i++) {
    const x = i / 10, y = j / 10;
    rows.push([x, y, s.model === "wave" ? wave(x, y, s.angle, s.cycle) : potential(x, y, s.height)]);
  }
  return { columns: ["x (m)", "y (m)", s.model === "wave" ? "归一化位移" : "电势 (V)"], rows };
}

export function shade(scale: GPUSettings["scale"], f: number) {
  const t = Math.max(0, Math.min(1, f));
  if (scale === "diverging") {
    return t < 0.5 ? color(32 + 395*t, 82 + 288*t, 164 + 143*t) :
      color(230 - 80*(t-0.5), 226 - 356*(t-0.5), 235 - 380*(t-0.5));
  }
  if (scale === "heat") return color(36 + 322*t, 18 + 212*t*t, 81 + 53*t - 100*t*t);
  return ramp(t);
}

function geometry(mode: Mode, s: GPUSettings, width: number): Geometry {
  if (s.shape !== "auto") return s.shape;
  if (s.model !== "input") return "surface";
  if (width === 6) return "vector";
  if (width === 2 || mode === "orbit") return "orbit";
  if (mode === "surface" || mode === "heatmap" || mode === "contour") return "surface";
  return "points";
}

const xyz = (r: number[]): XYZ => [r[0], r[1], r[2] ?? 0];
const end = (r: number[]): XYZ => [r[0] + r[3], r[1] + r[4], r[2] + r[5]];
function extent(v: number[]): Extent { return [Math.min(...v), Math.max(...v)]; }
function position(x: number, [a,b]: Extent) { return a === b ? 0.5 : (x - a) / (b - a); }

export function buildField(table: Data, mode: Mode, s: GPUSettings) {
  const { rows, columns } = table;
  const kind = geometry(mode, s, columns.length);
  if (kind === "vector" && (columns.length !== 6 || rows.length > 256)) {
    throw new Error("向量需 x、y、z、u、v、w 六列，最多 256 行");
  }
  if (kind === "surface" && columns.length !== 3) throw new Error("曲面需完整的 x、y、z 三列网格");
  const points = rows.map(xyz);
  if (kind === "vector") points.push(...rows.map(end));
  const limits = [0,1,2].map(i => extent(points.map(p => p[i])));
  const coords = [...new Set(rows.map(r => r[1]))].sort((a,b) => a-b);
  const cut = coords[Math.round((coords.length - 1) * s.slice / 100)];
  const slice = { columns, rows: rows.filter(r => r[1] === cut).sort((a,b) => a[0] - b[0]) };
  const visible = (y: number) => !s.clip || y <= cut;
  const values = rows.map((r,i) => kind === "vector" ? Math.hypot(r[3],r[4],r[5]) : (r[2] ?? i));
  let range = extent(values);
  // A fixed displacement range prevents apparent wobble from auto-rescaling.
  if (s.model === "wave") range = limits[2] = [-1, 1];
  const spans = limits.map(([a,b]) => b-a);
  const span = Math.max(...spans) || 1;
  const independent = kind === "surface" || columns.length === 2;
  const factors = spans.map((n,i) => independent ? (i === 2 ? 1.14 : 2) : 2 * (n / span));
  function vertex(p: XYZ, tint: string): Vert {
    return { p: p.map((x,i) => (position(x, limits[i]) - 0.5) * factors[i]) as XYZ, tint };
  }
  const tint = (value: number) => shade(s.scale, position(value, range));
  const dots: Vert[] = [], lines: Vert[] = [], faces: Vert[] = [], rim: Vert[] = [];
  if (kind === "surface") {
    const { xs, ys, z } = lattice(rows);
    const mesh = ys.map((y,j) => xs.map((x,i) => vertex([x,y,z[j][i]], tint(z[j][i]))));
    for (let j = 1; j < ys.length; j++) if (visible(ys[j])) {
      for (let i = 1; i < xs.length; i++) {
        const a = mesh[j-1][i-1], b = mesh[j-1][i], c = mesh[j][i], d = mesh[j][i-1];
        faces.push(a,b,c, a,c,d);
      }
    }
    if (!faces.length) dots.push(...mesh[0]);
  } else {
    const samples = rows.map((r,i) => vertex(xyz(r), tint(values[i])));
    rows.forEach((r,i) => {
      if (!visible(r[1])) return;
      const a = samples[i];
      if (kind === "vector") {
        const b = vertex(end(r), a.tint);
        lines.push(a,b);
        dots.push(b);
      } else {
        if (kind === "orbit" && i && visible(rows[i - 1][1])) lines.push(samples[i-1],a);
        if (kind === "points" || rows.length <= 128 || i === 0 || i === rows.length - 1) dots.push(a);
      }
    });
  }
  for (const p of slice.rows) rim.push(vertex(xyz(p),palette[1]));
  return { dots, lines, faces, rim, slice, cut, range, limits, kind, factors, independent };
}
export type FieldScene = ReturnType<typeof buildField>;

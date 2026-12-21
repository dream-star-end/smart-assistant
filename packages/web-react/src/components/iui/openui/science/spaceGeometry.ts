import type { Point, View } from "./types";

export type XYZ = [number, number, number];
export type Projected = { at: Point; depth: number };
const horizontal = [24, 608], vertical = [70, 482];

export function limits(values: number[]) {
  return { min: Math.min(...values), max: Math.max(...values) };
}
export type Limits = ReturnType<typeof limits>;

// Surface coordinates may have independent units. A trajectory or vector
// field is a metric space instead: apply one common orthographic scale.
export function projection(points: XYZ[], view: View, surface: boolean) {
  const ranges = [0, 1, 2].map(i => limits(points.map(p => p[i])));
  const lengths = ranges.map(r => r.max - r.min);
  const span = Math.max(...lengths);
  // Divide before multiplication, including for subnormal inputs.
  const width = lengths.map((n, i) => surface ? (i === 2 ? 1.3 : 2) : n / (span || 1) * 2);
  const unit = (v: number, i: number) => lengths[i] ? (v - ranges[i].min) / lengths[i] - 0.5 : 0;
  const yaw = view.yaw * Math.PI / 180, pitch = view.pitch * Math.PI / 180;
  const a = Math.cos(yaw), b = Math.sin(yaw), c = Math.cos(pitch), d = Math.sin(pitch);
  // Camera right, screen down and toward-viewer depth; Z is up.
  const axes: XYZ[] = [[a, b * d, b * c], [b, -a * d, -a * c], [0, -c, d]];
  const extent = (j: number) => axes.reduce((sum, e, i) =>
    sum + Math.abs(e[j]) * (lengths[i] > 0 ? width[i] : 0), 0);
  const scale = view.zoom * Math.min(560 / Math.max(1, extent(0)), 388 / Math.max(1, extent(1)));
  const project = (v: XYZ): Projected => {
    const p = v.map((n, i) => unit(n, i) * width[i]);
    const dot = (axis: number) => axes.reduce((s, e, i) => s + e[axis] * p[i], 0);
    return { at: [316 + scale * dot(0), 276 + scale * dot(1)], depth: dot(2) };
  };
  return { ranges, axes, project };
}

// Rectangular clipping lives in the geometry layer, not a browser-only clipPath:
// changing the zoom must keep slide shapes and downloaded paths in bounds too.
export function inside([x, y]: Point) {
  return x >= horizontal[0] && x <= horizontal[1] && y >= vertical[0] && y <= vertical[1];
}
const planes = [
  [0, horizontal[0], 1], [0, horizontal[1], -1],
  [1, vertical[0], 1], [1, vertical[1], -1],
];
export function clip(points: Point[], closed = false) {
  if (points.every(inside)) return points;
  let result = points;
  for (const [i, edge, side] of planes) {
    if (result.length < 2) return [];
    const output: Point[] = [];
    let prev = result[closed ? result.length - 1 : 0];
    for (const p of result) {
      const near = (p[i] - edge) * side >= 0;
      if (near !== ((prev[i] - edge) * side >= 0)) {
        const f = (edge - prev[i]) / (p[i] - prev[i]);
        const middle: Point = [0, 0];
        middle[i] = edge;
        middle[1 - i] = prev[1 - i] + f * (p[1 - i] - prev[1 - i]);
        output.push(middle);
      }
      if (near) output.push(p);
      prev = p;
    }
    result = output;
  }
  return result;
}

export function arrowHead(from: Point, to: Point): Point[] {
  const dx = to[0] - from[0], dy = to[1] - from[1];
  const length = Math.hypot(dx, dy);
  if (length < 2) return [];
  const a = Math.min(9 / length, 0.44);
  const wing = (side: number): Point => [
    to[0] - a * (dx + side * dy * 0.5),
    to[1] - a * (dy - side * dx * 0.5),
  ];
  return [wing(-1), to, wing(1)];
}

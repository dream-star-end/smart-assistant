// Orthographic camera: positive Y is up, positive depth points towards the eye.
// Shapes describe values only. All topology, lights, projection and paint are host owned.
const palette = {
  accent: "var(--accent-strong)", ink: "var(--fg)", muted: "var(--faint)",
  green: "var(--success)", amber: "var(--warning)", red: "var(--danger)",
};
type Vec = [number, number, number];
type Primitive = {
  color: string;
  index: number;
  depth: number;
} & (
  | { kind: "ball"; center: Vec; radius: number }
  | { kind: "face"; points: Vec[]; shade: number }
  | { kind: "line"; points: Vec[] }
);
type Camera = { yaw: number; pitch: number; zoom: number };
const rad = Math.PI / 180;
const average = (points: Vec[]) => points.reduce((sum, p) => sum + p[2], 0) / points.length;

function camera({ yaw, pitch }: Camera) {
  const a = (yaw % 360) * rad;
  const b = pitch * rad;
  const c = Math.cos(a), s = Math.sin(a), u = Math.cos(b), v = Math.sin(b);
  return (x: number, y: number, z: number): Vec => {
    const near = s * x + c * z;
    return [c * x - s * z, u * y - v * near, v * y + u * near];
  };
}

type Bounds = { center: Vec; half: Vec };

// A wall's centre may be closer to the eye than a door on that wall. A depth
// key alone then paints over the door. Use separating planes between solids
// first; use depth only for unconstrained order or cyclic/intersecting geometry.
function orderSolids(layers: Primitive[], bounds: Bounds[], eye: Vec) {
  const behind = bounds.map(() => new Set<number>());
  for (let i = 0; i < bounds.length; i++) {
    for (let j = 0; j < i; j++) {
      const a = bounds[i], b = bounds[j];
      let front = 0;
      for (let axis = 0; axis < 3; axis++) {
        const delta = a.center[axis] - b.center[axis];
        if (Math.abs(delta) + 1e-8 < a.half[axis] + b.half[axis]) continue;
        const side = Math.sign(delta * eye[axis]);
        // Opposite constraints cannot overlap along a single viewing ray.
        if (!side || Math.abs(eye[axis]) < 1e-8 || (front && side !== front)) { front = 0; break; }
        front = side;
      }
      if (front > 0) behind[i].add(j);
      if (front < 0) behind[j].add(i);
    }
  }
  const depth = bounds.map(({ center }) => center[0] * eye[0] + center[1] * eye[1] + center[2] * eye[2]);
  const pending = bounds.map((_, i) => i).sort((i, j) => depth[i] - depth[j]);
  const rank: number[] = [];
  while (pending.length) {
    const next = pending.findIndex(i => !behind[i].size);
    const [done] = pending.splice(Math.max(0, next), 1);
    rank[done] = bounds.length - pending.length;
    for (const i of pending) behind[i].delete(done);
  }
  layers.sort((a, b) => rank[a.index] - rank[b.index] || a.depth - b.depth);
}

// World coordinates stay within ±5 including the entire extent, not just the centre.
export function spatialScene(shapes: unknown[], view: Camera) {
  if (!Array.isArray(shapes) || !shapes.length || shapes.length > 16 ||
    ![view.yaw, view.pitch, view.zoom].every(Number.isFinite) ||
    Math.abs(view.pitch) > 75 || view.zoom < 0.7 || view.zoom > 1.4) return null;
  const rotate = camera(view);
  const layers: Primitive[] = [];
  const bounds: Bounds[] = [];
  let scale = 17 * view.zoom;
  function fit([x, y]: Vec, radius = 0) {
    // Always fit the solids; the floor can extend behind the viewport.
    scale = Math.min(scale, 134 / (Math.abs(x) + radius || 1), 120 / (Math.abs(y) + radius || 1));
  }
  for (const [index, entry] of shapes.entries()) {
    if (!Array.isArray(entry)) return null;
    const [kind, x, y, z, w, h, d] = entry;
    if (kind !== "ball" && kind !== "line" && kind !== "box" && kind !== "pyramid") return null;
    const size = kind === "ball" ? 5 : 7;
    if (entry.length !== size && entry.length !== size + 1) return null;
    const tone = entry.length === size ? "accent" : entry[size];
    if (typeof tone !== "string" || !Object.hasOwn(palette, tone)) return null;
    const color = palette[tone as keyof typeof palette];
    for (let i = 1; i < size; i++) if (!Number.isFinite(entry[i])) return null;
    if (kind === "line") {
      if (entry.slice(1, size).some(n => Math.abs(n) > 5) || (x === w && y === h && z === d)) return null;
      bounds.push({
        center: [(x + w) / 2, (y + h) / 2, (z + d) / 2],
        half: [Math.abs(x - w) / 2, Math.abs(y - h) / 2, Math.abs(z - d) / 2],
      });
      const start = rotate(x, y, z), end = rotate(w, h, d);
      fit(start);
      fit(end);
      layers.push({ kind, index, color, depth: (start[2] + end[2]) / 2, points: [start, end] });
      continue;
    }
    if (kind === "ball") {
      if (w <= 0 || Math.max(Math.abs(x), Math.abs(y), Math.abs(z)) + w > 5) return null;
      bounds.push({ center: [x, y, z], half: [w, w, w] });
      const center = rotate(x, y, z);
      fit(center, w);
      layers.push({ kind, index, color, depth: center[2], center, radius: w });
      continue;
    }
    if (Math.min(w, h, d) <= 0 || Math.abs(x) + w / 2 > 5 ||
      Math.abs(y) + h / 2 > 5 || Math.abs(z) + d / 2 > 5) return null;
    bounds.push({ center: [x, y, z], half: [w / 2, h / 2, d / 2] });
    const ring = (level: number) => [
      rotate(x - w / 2, level, z - d / 2), rotate(x + w / 2, level, z - d / 2),
      rotate(x + w / 2, level, z + d / 2), rotate(x - w / 2, level, z + d / 2),
    ];
    const base = ring(y - h / 2);
    const top = kind === "box" ? ring(y + h / 2) : [rotate(x, y + h / 2, z)];
    for (const p of [...base, ...top]) fit(p);
    function face(points: Vec[], normal: Vec) {
      const [nx, ny, nz] = rotate(...normal);
      const length = Math.hypot(nx, ny, nz);
      if (nz <= length * 1e-8) return; // cull rear and edge-on faces
      const light = (-0.53 * nx + 0.76 * ny + 0.36 * nz) / length;
      const shade = Math.round(30 + 24 * light);
      layers.push({ kind: "face", index, color, depth: average(points), points, shade });
    }
    face(base, [0, -1, 0]);
    if (kind === "box") face(top, [0, 1, 0]);
    const normals: Vec[] = [[0, d / 2, -h], [h, w / 2, 0], [0, d / 2, h], [-h, w / 2, 0]];
    normals.forEach(([nx, ny, nz], i) => {
      const j = (i + 1) % 4;
      const edge = kind === "box" ? [top[j], top[i]] : [top[0]];
      face([base[i], base[j], ...edge], [nx, kind === "box" ? 0 : ny, nz]);
    });
  }
  orderSolids(layers, bounds, [rotate(1, 0, 0)[2], rotate(0, 1, 0)[2], rotate(0, 0, 1)[2]]);
  const grid: Vec[][] = [];
  for (let i = -5; i <= 5; i++) {
    grid.push([rotate(i, -5, -5), rotate(i, -5, 5)], [rotate(-5, -5, i), rotate(5, -5, i)]);
  }
  const axes = [
    { name: "X", dir: rotate(1, 0, 0), color: palette.red },
    { name: "Y", dir: rotate(0, 1, 0), color: palette.green },
    { name: "Z", dir: rotate(0, 0, 1), color: palette.accent },
  ];
  return { scale, layers, grid, axes };
}

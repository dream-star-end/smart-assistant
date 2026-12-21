import { lattice, ramp } from "./grid";
import { arrowHead, clip, inside, limits, projection, type Limits, type XYZ } from "./spaceGeometry";
import { legend } from "./spaceLegend";
import { grid, muted, palette, paper, type Data, type Figure, type Mark, type Mode, type Point, type View } from "./types";

function normalize(n: number, limits: Limits) {
  return limits.min === limits.max ? 0.5 : (n - limits.min) / (limits.max - limits.min);
}

function coordinates(mode: Mode, data: Data) {
  const field = mode === "vector", width = field ? 6 : 3;
  if (data.columns.length !== width || data.rows.length < (field ? 1 : 2) ||
      data.rows.length > (field ? 256 : mode === "surface" ? 1600 : 4096)) {
    throw new Error(field ? "向量场需 x、y、z、u、v、w 六列，最多 256 行。" :
      mode === "surface" ? "曲面需 x、y、z 三列完整网格，最多 40×40。" : "轨迹需 x、y、z 三列，2–4096 行。");
  }
  const points: XYZ[] = [], magnitudes: number[] = [];
  for (const row of data.rows) {
    if (!Array.isArray(row) || row.length !== width) throw new Error("请检查三维数据的列数。");
    for (const v of row) if (!Number.isFinite(v) || Math.abs(v) > 1e12) {
      throw new Error("三维数据需为绝对值不超过 10¹² 的有限数。");
    }
    const [x, y, z, u, v, w] = row;
    points.push([x, y, z]);
    if (field) {
      points.push([x + u, y + v, z + w]);
      magnitudes.push(Math.hypot(u, v, w));
    }
  }
  return { points, magnitudes };
}

type Camera = ReturnType<typeof projection>;
function background({ ranges, project }: Camera) {
  const marks: Mark[] = [{ kind: "rect", x: 0, y: 0, w: 900, h: 540, fill: paper }];
  const low: XYZ = [ranges[0].min, ranges[1].min, ranges[2].min];
  function line(a: XYZ, b: XYZ, stroke: string, width: number) {
    const points = clip([project(a).at, project(b).at]);
    if (points.length === 2) marks.push({ kind: "path", points, stroke, width });
  }
  for (let i = 0; i < 2; i++) {
    const { min, max } = ranges[1 - i];
    if (min === max || ranges[i].min === ranges[i].max) continue;
    for (let k = 1; k <= 4; k++) {
      const a: XYZ = [...low];
      a[1 - i] = min + (max - min) * (k / 4);
      const b: XYZ = [...a];
      b[i] = ranges[i].max;
      line(a, b, grid, 1.3);
    }
  }
  for (let i = 0; i < 3; i++) {
    const high: XYZ = [...low];
    high[i] = ranges[i].max;
    if (low[i] !== high[i]) line(low, high, palette[i], 1.75);
  }
  return marks;
}

type Layer = { depth: number; mark: Mark };

// Split nonplanar quadrilaterals along a fixed diagonal. Draw from rear to
// front, with each triangle colored by the mean of its vertex heights.
function mesh(data: Data, { ranges, project }: Camera, layers: Layer[]) {
  const { xs, ys, z } = lattice(data.rows);
  const key = ranges[2];
  const nodes = ys.map((y, j) => xs.map((x, i) => ({
    ...project([x, y, z[j][i]]), level: normalize(z[j][i], key),
  })));
  type Node = typeof nodes[number][number];
  function triangle(a: Node, b: Node, c: Node) {
    const points = clip([a.at, b.at, c.at], true);
    if (points.length < 3) return;
    const fill = ramp((a.level + b.level + c.level) / 3);
    layers.push({ depth: (a.depth + b.depth + c.depth) / 3,
      mark: { kind: "path", points, closed: true, fill, stroke: fill, width: 0.7 } });
  }
  for (let j = 1; j < ys.length; j++) {
    for (let i = 1; i < xs.length; i++) {
      const a = nodes[j - 1][i - 1], b = nodes[j - 1][i], c = nodes[j][i], d = nodes[j][i - 1];
      triangle(a, b, c);
      triangle(a, c, d);
    }
  }
  return key;
}

function lines(points: XYZ[], magnitudes: number[], { project }: Camera, layers: Layer[]) {
  const vectors = magnitudes.length > 0;
  const key = vectors ? limits(magnitudes) : { min: 1, max: points.length };
  const samples = points.map(project);
  const dot = (at: Point, depth: number, fill: string, r: number) => {
    if (inside(at)) layers.push({ depth, mark: { kind: "circle", x: at[0], y: at[1], r, fill } });
  };
  for (let i = 1; i < samples.length; i += vectors ? 2 : 1) {
    const a = samples[i - 1], b = samples[i], depth = (a.depth + b.depth) / 2;
    const segment = clip([a.at, b.at]);
    if (segment.length !== 2) continue;
    const stroke = ramp(normalize(vectors ? magnitudes[(i - 1) / 2] : i + 0.5, key));
    layers.push({ depth, mark: { kind: "path", points: segment, stroke, width: vectors ? 2 : 3.1 } });
    if (vectors && inside(b.at)) {
      const head = clip(arrowHead(a.at, b.at), true);
      if (head.length >= 3) layers.push({ depth, mark: { kind: "path", points: head, closed: true, fill: stroke } });
      else dot(b.at, depth, stroke, 2.5);
    }
  }
  if (!vectors) {
    const first = samples[0], last = samples[samples.length - 1];
    dot(first.at, first.depth, ramp(0), 5);
    dot(last.at, last.depth, ramp(1), 5);
  }
  return key;
}

export function space(mode: Mode, fig: Figure, view: View): Mark[] {
  if (mode !== "surface" && mode !== "vector" && mode !== "orbit") throw new Error("请选择三维图类型。");
  if (![view.yaw, view.pitch, view.zoom].every(Number.isFinite) ||
      Math.abs(view.yaw) > 180 || Math.abs(view.pitch) > 80 || view.zoom < 0.6 || view.zoom > 1.5) {
    throw new Error("请复位三维视角。");
  }
  const { points, magnitudes } = coordinates(mode, fig.data);
  const camera = projection(points, view, mode === "surface");
  const layers: Layer[] = [];
  const key = mode === "surface" ? mesh(fig.data, camera, layers) : lines(points, magnitudes, camera, layers);
  const marks = background(camera);
  for (const layer of layers.sort((a, b) => a.depth - b.depth)) marks.push(layer.mark);
  if (!layers.length) marks.push({ kind: "text", x: 316, y: 277, text: "请缩小倍率或旋转视角", color: muted,
    size: 18, anchor: "middle" });
  return marks.concat(legend(mode, fig, view, camera.ranges, camera.axes, key));
}

// Synthetic examples only. The renderer never fills in missing user samples.
export function spatialDemo(mode: Mode): Data {
  const columns = ["X", "Y", "Z"];
  const rows: number[][] = [];
  if (mode === "orbit") {
    for (let i = 0; i <= 360; i++) {
      const a = i * Math.PI / 180, r = 2 + 0.6 * Math.cos(3 * a);
      rows.push([r * Math.cos(2 * a), r * Math.sin(2 * a), Math.sin(3 * a)]);
    }
  } else if (mode === "vector") {
    columns.push("U", "V", "W");
    for (const z of [-1.5, 0, 1.5]) for (let x = -3; x <= 3; x++) for (let y = -3; y <= 3; y++) {
      rows.push([x, y, z, y === 0 ? 0 : -y / 4, x / 4, 0.5 / (1 + x * x + y * y)]);
    }
  } else if (mode === "surface") {
    for (let j = -12; j <= 12; j++) for (let i = -12; i <= 12; i++) {
      const x = i / 3, y = j / 3, r = 2.2 * Math.hypot(x, y);
      rows.push([x, y, r ? Math.sin(r) / r : 1]);
    }
  } else throw new Error("没有对应的三维示例。");
  return { columns, rows };
}

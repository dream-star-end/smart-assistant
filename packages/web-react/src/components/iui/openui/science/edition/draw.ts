import { text, line, type Box } from "../plotAxes";
import { color, grid, ink, muted, paper, type Data, type Figure, type Mark, type Point } from "../types";
import { axis, clipBand, inside, runs } from "./geometry";
import { palettes, readStyle, type Style } from "./style";

type Extras = { cursor?: number; cursorRow?: number; observations?: boolean; band?: Data; region?: [number, number] };
type Mode = "line" | "scatter" | "error";

function bounded(rows: number[][], width: number) {
  if (!rows.length || rows.length > 4096 || width < 2 || width > 4 ||
    rows.some(r => !Array.isArray(r) || r.length !== width || !r.every(Number.isFinite))) {
    throw new Error("需要 1–4096 行、2–4 列有限数值。");
  }
}

function project(f: (v: number) => number) {
  return (n: number) => {
    const at = f(n);
    if (!Number.isFinite(at) || Math.abs(at) > 1e12) throw new Error("投影精度不足，请放宽坐标范围。");
    return at;
  };
}

function badge(s: Style, dual: boolean, band: boolean, cropped: boolean) {
  return [dual && "双 Y 轴", band && "95% 均值置信带", cropped && "手动范围 · 已裁切"].filter(Boolean).join("  /  ");
}

function legend(marks: Mark[], keys: string[], fills: string[], dual: boolean,
  mode: Mode, b: Box, style: Style, fontSize: number, observations: boolean) {
  if (style.legend === "off") return;
  const y = style.legend === "bottom" ? b.bottom + 85 : 74;
  const stride = (b.right - b.left) / keys.length;
  keys.forEach((s, i) => {
    const x = b.left + stride * i;
    const name = dual ? (i ? "右 · " : "左 · ") + s : s;
    const symbol = (observations && i === 0) || mode !== "line";
    if (!symbol) marks.push({ kind: "path", points: [[x, y], [x + 28, y]],
      width: style.lineWidth, stroke: fills[i], dash: style.dash });
    else if (mode === "error") marks.push(line([[x + 14, y - 8], [x + 14, y + 8]], fills[i], style.lineWidth));
    if (symbol || style.dots === "show") marks.push({ kind: "circle", x: x + 14, y, fill: fills[i], r: 4 });
    marks.push(text(x + 36, y + 5, name, fontSize, stride - 45, "start", ink));
  });
}

function layers(style: Style, fig: Figure, mode: Mode, extras: Extras) {
  const { rows, columns } = fig.data;
  bounded(rows, columns.length);
  const error = mode === "error";
  if (error && (columns.length !== 3 || rows.some(r => r[2] < 0))) {
    throw new Error("误差棒需要三列：横坐标、观测值和非负绝对误差。");
  }
  const keys = error ? [columns[1]] : columns.slice(1);
  if (mode === "scatter" && keys.length * rows.length > 6000) {
    throw new Error("散点总数超出 6000，请缩小选段。");
  }
  const dual = style.dual && keys.length > 1;
  const single = style.layout === "single";
  const size = style.size * (single ? 1.14 : 1);
  const fills = palettes[style.palette];
  const left = dual ? fills[0] : ink, right = fills[1];
  const b: Box = {
    left: 116, right: dual ? 784 : 848,
    top: style.legend === "top" ? 135 : 99,
    bottom: 467 - (style.legend === "bottom" ? 39 : 0) - (style.annotation ? 39 : 0),
  };
  const xs = rows.map(r => r[0]);
  const lows = error ? rows.flatMap(([, v, e]) => [v - e, v + e]) :
    dual ? rows.map(r => r[1]) : rows.flatMap(r => r.slice(1));
  let band: number[][] = [];
  if (extras.band) {
    bounded(extras.band.rows, 3);
    if (dual) throw new Error("观测值、拟合值与置信带须使用同一纵轴。");
    if (extras.band.rows.some(r => r[1] > r[2])) throw new Error("置信区间上下界顺序有误。");
    band = [...extras.band.rows].sort((u, v) => u[0] - v[0]);
    for (const r of band) lows.push(r[1], r[2]);
  }
  const rightNames = keys.slice(1).join(" / ");
  const leftName = style.yLabel || (dual && (!fig.yLabel || fig.yLabel === "数值") ? keys[0] : fig.yLabel || keys[0]);
  const x = axis([...xs, ...band.map(r => r[0])], style.xRange, style.logX,
    style.xLabel || fig.xLabel || columns[0], b.left, b.right, single ? 5 : 7);
  const y = axis(lows, style.yRange, style.logY, leftName, b.bottom, b.top, 5);
  const z = dual ? axis(rows.flatMap(r => r.slice(2)), style.rightRange, style.logRight,
    style.rightLabel || rightNames, b.bottom, b.top, 5) : undefined;

  const notice = badge(style, dual, !!band.length, x.cropped || y.cropped || !!z?.cropped);
  const marks: Mark[] = [
    { kind: "rect", x: 0, y: 0, w: 900, h: 540, fill: paper },
    text(26, 36, style.title || fig.title, size + 6, notice ? 490 : 846),
    line([[25, 51], [875, 51]], grid),
    text(b.left, b.top - 18, y.label, size, z ? 320 : 700, "start", left),
    text((b.left + b.right) / 2, b.bottom + 55, x.label, size, b.right - b.left, "middle"),
  ];
  if (notice) marks.push(text(874, 36, notice, 15, 338, "end", muted));
  if (style.annotation) marks.push(text(26, 523, style.annotation, size, 846, "start", muted));
  if (z) marks.push(text(b.right, b.top - 18, z.label, size, 320, "end", right));
  const observations = keys.length > 1 && (!!extras.observations || !!band.length);
  legend(marks, keys, fills, dual, mode, b, style, size, observations);
  const px = project(x.project), py = project(y.project);
  if (extras.region) {
    const [lo, hi] = extras.region;
    const start = Math.max(b.left, px(Math.min(lo, hi))), end = Math.min(b.right, px(Math.max(lo, hi)));
    if (start < end) marks.push({ kind: "rect", x: start, y: b.top, w: end - start, h: b.bottom - b.top, fill: color(222, 239, 252) });
  }
  if (band.length) {
    const high = band.map(([a,,c]): Point => [px(a), py(c)]);
    const low = band.map(([a,v]): Point => [px(a), py(v)]);
    const poly = clipBand([...high, ...low.reverse()], b);
    if (poly.length >= 3) marks.push({ kind: "path", points: poly, closed: true, fill: color(228, 232, 248) });
  }
  const tickSize = Math.min(21, size);
  for (const tick of x.labels) {
    if (style.grid) marks.push(line([[tick.at, b.top], [tick.at, b.bottom]], grid));
    marks.push(line([[tick.at, b.bottom], [tick.at, b.bottom + 6]], muted),
      text(tick.at, b.bottom + 26, tick.value, tickSize, (b.right - b.left) / (single ? 5 : 7) - 6, "middle", muted));
  }
  for (const tick of y.labels) {
    if (style.grid) marks.push(line([[b.left, tick.at], [b.right, tick.at]], grid));
    marks.push(line([[b.left - 6, tick.at], [b.left, tick.at]], left),
      text(b.left - 12, tick.at + 5, tick.value, tickSize, 96, "end", left));
  }
  if (z) {
    for (const tick of z.labels) marks.push(line([[b.right, tick.at], [b.right + 6, tick.at]], right),
      text(b.right + 12, tick.at + 5, tick.value, tickSize, 96, "start", right));
    marks.push(line([[b.right, b.top], [b.right, b.bottom]], right, 1.5));
  }
  marks.push(line([[b.left, b.top], [b.left, b.bottom]], left, 1.5),
    line([[b.left, b.bottom], [b.right, b.bottom]], ink, 1.5));
  return { marks, keys, b, fills, observations, xs: xs.map(px), py, rightY: z ? project(z.project) : py };
}

function bars(marks: Mark[], point: Point, row: number[], projectY: (v: number) => number,
  b: Box, stroke: string, width: number, compact: boolean) {
  const [x, y] = point;
  const low = projectY(row[1] - row[2]), high = projectY(row[1] + row[2]);
  if (x < b.left || x > b.right || high > b.bottom || low < b.top) return;
  const center = Math.max(b.top, Math.min(b.bottom, y));
  const points: Point[] = [[x, Math.min(low, b.bottom)], [x, Math.max(high, b.top)]];
  // Clipped ends have no cap, so a plot boundary never looks like a measured bound.
  if (!compact) {
    if (low <= b.bottom) points.unshift([x - 4, low], [x + 4, low]);
    if (high >= b.top) points.push([x - 4, high], [x + 4, high]);
  } else if (center === y) points.push([x, y], [x - 2, y], [x + 2, y]);
  marks.push(line(points, stroke, width));
}

export function draw(fig: Figure, mode: Mode, raw: Style, extras: Extras = {}): { marks: Mark[]; xs: number[] } {
  const style = readStyle(raw);
  const { marks, keys, b, fills, observations, xs, py, rightY } = layers(style, fig, mode, extras);
  // Use row identity when available; repeated x values are common during
  // back-and-forth scans. Never substitute a different row for an invalid index.
  const { cursor, cursorRow } = extras;
  const active = cursorRow === undefined ? (cursor === undefined ? -1 : fig.data.rows.findIndex(r => r[0] === cursor))
    : Number.isInteger(cursorRow) && cursorRow >= 0 && cursorRow < xs.length ? cursorRow : -1;
  const highlighted = active >= 0 && xs[active] >= b.left && xs[active] <= b.right;
  if (highlighted) marks.push({ ...line([[xs[active], b.top], [xs[active], b.bottom]], muted, 1.2), cursorOnly: true });
  const dataStart = marks.length;
  keys.forEach((_, n) => {
    const fill = fills[n], y = n ? rightY : py;
    const samples: Point[] = fig.data.rows.map((r, i) => [xs[i], y(r[n + 1])]);
    const compact = samples.length > 1000;
    const measured = observations && n === 0;
    if (mode === "line" && !measured && samples.length > 1) {
      for (const points of runs(samples, b)) marks.push({ kind: "path", points, stroke: fill,
        width: style.lineWidth, dash: style.dash });
    }
    const isolated = samples.length === 1 || samples.every(([x,v]) => x === samples[0][0] && v === samples[0][1]);
    const symbols = measured || mode === "scatter" || isolated || style.dots === "show" ||
      (style.dots === "auto" && (mode === "error" ? !compact : !observations && samples.length <= 40));
    samples.forEach((pt, i) => {
      if (mode === "error") bars(marks, pt, fig.data.rows[i], y, b, fill,
        compact ? Math.min(style.lineWidth, 1.5) : style.lineWidth, compact || !symbols);
      if (!inside(pt, b)) return;
      const [x, v] = pt;
      if (symbols) marks.push({ kind: "circle", x, y: v, r: compact ? 1.6 : 3.8, fill });
      if (highlighted && i === active) marks.push({ kind: "circle", cursorOnly:true, x, y: v, r: 8, fill: paper, stroke: fill },
        { kind: "circle", cursorOnly:true, x, y: v, r: 5, fill });
    });
  });
  if (marks.length === dataStart) throw new Error("指定范围内没有可显示的数据，请放宽范围。");
  if (marks.length > 6500 || marks.reduce((sum, m) => sum + (m.kind === "path" ? m.points.length : 0), 0) > 30000) {
    throw new Error("图形过密，请缩小选段或关闭数据点。");
  }
  for (const mark of marks) if (mark.kind === "text") mark.font = style.font;
  return { marks, xs };
}

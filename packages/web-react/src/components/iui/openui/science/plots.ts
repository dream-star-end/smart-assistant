import { isolines, lattice, ramp, tiles, type Level } from "./grid";
import { axes, line, scale, text, type Box } from "./plotAxes";
import { grid, muted, palette, paper, type Figure, type Mark, type Mode, type Point } from "./types";

function frame(title: string): Mark[] {
  return [
    { kind: "rect", x: 0, y: 0, w: 900, h: 540, fill: paper },
    { kind: "rect", x: 29, y: 17, w: 5, h: 26, fill: palette[0] },
    text(47, 39, title, 24, 816),
    line([[29, 56], [871, 56]], grid),
  ];
}

function legend(names: string[], left: number, width: number, scatter: boolean) {
  const marks: Mark[] = [];
  const stride = width / names.length;
  const split = names.some(s => Array.from(s).length * 16 > stride - 53);
  names.forEach((name, n) => {
    const at = left + n * stride, fill = palette[n];
    if (!scatter) marks.push(line([[at, 79], [at + 27, 79]], fill, 2.8));
    marks.push({ kind: "circle", x: at + 13.5, y: 79, r: 4, fill });
    const chars = Array.from(name);
    const wrap = chars.length * 16 > stride - 53;
    const mid = wrap ? Math.ceil(chars.length / 2) : chars.length;
    marks.push(text(at + 37, 84, chars.slice(0, mid).join(""), 16, stride - 50));
    if (wrap) marks.push(text(at + 37, 102, chars.slice(mid).join(""), 16, stride - 50));
  });
  return { marks, height: split ? 53 : 33 };
}

function cartesian(mode: Mode, fig: Figure, cursor?: number): Mark[] {
  const { columns, rows } = fig.data;
  const error = mode === "error", scatter = mode === "scatter";
  if (error && (columns.length !== 3 || rows.some(r => r[2] < 0))) {
    throw new Error("误差棒需要 x、y 和非负绝对误差三列。");
  }
  if (columns.length < 2 || columns.length > 4) throw new Error("需一列横坐标和 1–3 列观测值。");
  const names = error ? [columns[1]] : columns.slice(1);
  if (scatter && rows.length * names.length > 6000) {
    throw new Error("散点总数超过 6000，请减少数据行或系列。");
  }

  const marks = frame(fig.title);
  const box = { left: 115, top: 105, right: 839, bottom: 449 };
  if (names.length > 1 || (names[0] && names[0] !== fig.yLabel)) {
    const key = legend(names, box.left, box.right - box.left, scatter);
    marks.push(...key.marks);
    box.top += key.height;
  }
  const x = scale(rows.map(r => r[0]), fig.xLabel || columns[0], box.left, box.right, 7, 9);
  const limits = error ? rows.flatMap(([, y, e]) => [y - e, y + e]) : rows.flatMap(r => r.slice(1));
  const y = scale(limits, fig.yLabel || (names.length === 1 ? names[0] : "Y"), box.bottom, box.top, 5, 8);
  marks.push(...axes(box, x, y, false));
  const active = !scatter && !error && cursor !== undefined ? rows.findIndex(row => row[0] === cursor) : -1;
  if (active >= 0) {
    const at = x.project(rows[active][0]);
    marks.push(line([[at, box.top], [at, box.bottom]], palette[1], 1.6));
  }
  names.forEach((_, n) => {
    const fill = palette[n];
    // Preserve acquisition order, including duplicate x and non-monotonic scans.
    const data: Point[] = rows.map(r => [x.project(r[0]), y.project(r[n + 1])]);
    if (!scatter && !error && data.length > 1) {
      marks.push(line(data, fill, data.length > 1000 ? 1.8 : 2.6));
    }
    const dense = data.length > 1000;
    if (error) data.forEach(([a, b], i) => {
      const [, value, e] = rows[i];
      const low = y.project(value - e), high = y.project(value + e);
      if (dense) {
        // Compact uncapped bar with a transverse center tick; keep every sample.
        marks.push(line([[a, low], [a, high], [a, b], [a - 1.6, b], [a + 1.6, b]], fill, 1));
      } else {
        marks.push(line([[a - 5, low], [a + 5, low], [a, low], [a, high],
          [a - 5, high], [a + 5, high]], fill, 1.5));
      }
    });
    if (scatter || (error && !dense) || data.length <= 32) {
      for (const [px, py] of data) {
        marks.push({ kind: "circle", x: px, y: py, r: dense ? 1.65 : data.length > 160 ? 2.6 : 4.4, fill });
      }
    } else if (!error && data.every(([a, b]) => a === data[0][0] && b === data[0][1])) {
      marks.push({ kind: "circle", x: data[0][0], y: data[0][1], r: 4.4, fill });
    }
  });
  // Highlight observations only; a cursor between samples is not a measurement.
  if (active >= 0) {
    const sample = rows[active], at = x.project(sample[0]);
    names.forEach((_, n) => {
      const py = y.project(sample[n + 1]);
      marks.push({ kind: "circle", x: at, y: py, r: 8, fill: paper, stroke: palette[n] },
        { kind: "circle", x: at, y: py, r: 5, fill: palette[n] });
    });
  }
  return marks;
}

type Values = ReturnType<typeof scale>;

function colorBar(marks: Mark[], box: Box, z: Values) {
  const { top, bottom } = box, x = box.right + 24;
  if (z.min === z.max) {
    const mid = (top + bottom) / 2;
    marks.push({ kind: "rect", x, y: mid - 10, w: 18, h: 20, fill: ramp(0.5) },
      text(x + 24, mid + 5, z.format(z.min), 16, 110));
    return;
  }
  const count = 96, h = (bottom - top) / count;
  for (let i = 0; i < count; i++) {
    marks.push({ kind: "rect", x, y: bottom - (i + 1) * h, w: 17, h, fill: ramp(i / (count - 1)) });
  }
  for (const tick of z.labels) {
    marks.push(line([[x + 17, tick.at], [x + 23, tick.at]], muted),
      text(x + 29, tick.at + 5, tick.value, 15, 105, "start", muted));
  }
}

function contours(marks: Mark[], box: Box, z: Values, samples: Parameters<typeof isolines>[0]) {
  if (z.min === z.max) {
    marks.push(text((box.left + box.right) / 2, 280, "常量场，无等值线", 18, 430, "middle", muted));
    colorBar(marks, box, z);
    return;
  }
  for (const count of [7, 5, 3, 1]) {
    const levels: Level[] = [];
    for (let i = 1; i <= count; i++) {
      const t = i / (count + 1), value = z.min + (z.max - z.min) * t;
      if (value <= z.min || value >= z.max || levels.some(l => l.value === value)) continue;
      levels.push({ value, stroke: ramp(t) });
    }
    if (levels.length === 0) throw new Error("数值分辨率不足，无法插值等值线。");
    try {
      const lines = isolines(samples, levels);
      marks.push(...lines);
      for (const level of levels) {
        const at = z.project(level.value), x = box.right + 24;
        marks.push(line([[x, at], [x + 23, at]], level.stroke, 3.5),
          text(x + 30, at + 5, z.format(level.value), 15, 105, "start", muted));
      }
      return;
    } catch (err) {
      if (!(err instanceof RangeError) || count === 1) throw err;
    }
  }
}

function field(fig: Figure, heat: boolean): Mark[] {
  const { rows, columns } = fig.data;
  const { xs, ys, z } = lattice(rows);
  const box = { left: 115, top: 105, right: 716, bottom: 449 };
  const marks = frame(fig.title);
  const horizontal = scale(xs, fig.xLabel || columns[0], box.left, box.right, 5);
  const vertical = scale(ys, fig.yLabel || columns[1], box.bottom, box.top, 5);
  const values = scale(rows.map(r => r[2]), fig.zLabel || columns[2], box.bottom, box.top, 5);
  const samples = { xs: xs.map(horizontal.project), ys: ys.map(vertical.project), z };
  marks.push(text(866, box.top - 18, values.label, 17, 365, "end"));
  if (heat) {
    marks.push(...tiles(samples, v => ramp(values.fraction(v))));
    colorBar(marks, box, values);
  } else contours(marks, box, values, samples);
  marks.push(...axes(box, horizontal, vertical, true));
  return marks;
}

export function plot(mode: Mode, fig: Figure, cursor?: number): Mark[] {
  const { rows, columns } = fig.data;
  if (!rows.length || rows.length > 4096 || columns.length < 2 || columns.length > 4 ||
    rows.some(r => r.length !== columns.length || !r.every(Number.isFinite))) {
    throw new Error("需要 1–4096 行数值，各行列数须一致。");
  }
  switch (mode) {
    case "line": case "scatter": case "error": case "spectrum":
    case "wave": case "interference": case "array": case "vlbi": return cartesian(mode, fig, cursor);
    case "heatmap": case "contour": return field(fig, mode === "heatmap");
    default: throw new Error("此模式需要三维视图。");
  }
}

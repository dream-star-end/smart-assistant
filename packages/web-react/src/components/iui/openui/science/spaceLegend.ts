import { ramp } from "./grid";
import { arrowHead, type Limits, type XYZ } from "./spaceGeometry";
import { grid, ink, muted, palette, paper, type Figure, type Mark, type Mode, type Point, type View } from "./types";

function value(n: number): string {
  if (n === 0) return "0";
  return (Math.abs(n) >= 1e5 || Math.abs(n) < 0.001) ? n.toExponential(3) : String(Number(n.toPrecision(5)));
}

function rangeText({ min, max }: Limits) {
  if (min === max) return value(min);
  if (value(min) === value(max)) return "≈" + value(min) + "  Δ " + value(max - min);
  return value(min) + " … " + value(max);
}

// Keep all labels outside the spinning viewport. Each axis has its own
// indicator rather than three overlapping labels near a projected pole.
export function legend(mode: Mode, fig: Figure, view: View, ranges: Limits[], axes: XYZ[], key: Limits) {
  const marks: Mark[] = [];
  function text(x: number, y: number, label: string, size = 16, color = ink, anchor: "start" | "end" = "start") {
    marks.push({ kind: "text", x, y, text: label, color, anchor, size });
  }
  const rule = (points: Point[]) => marks.push({ kind: "path", points, stroke: grid, width: 1 });
  text(24, 36, fig.title, Math.min(24, Math.floor(846 / Math.max(1, Array.from(fig.title).length))));
  rule([[24, 53], [876, 53]]);
  rule([[628, 71], [628, 481]]);
  rule([[24, 498], [876, 498]]);
  const field = mode === "vector", surface = mode === "surface";
  text(650, 86, surface ? "曲面  ·  分轴归一化" : (field ? "向量场" : "轨迹") + "  ·  三轴等比例", 17);
  const labels = [fig.xLabel, fig.yLabel, fig.zLabel];
  for (let i = 0; i < 3; i++) {
    const y = 128 + i * 77, hue = palette[i];
    const [dx, dy, toward] = axes[i];
    const center: Point = [671, y], tip: Point = [671 + 19 * dx, y + 19 * dy];
    marks.push({ kind: "circle", x: 671, y, r: 22, fill: paper, stroke: grid });
    const head = arrowHead(center, tip);
    if (head.length) {
      marks.push({ kind: "path", points: [center, tip], stroke: hue, width: 2.4 });
      marks.push({ kind: "path", points: head, fill: hue, closed: true });
    } else {
      marks.push({ kind: "circle", x: 671, y, r: 5, fill: toward > 0 ? hue : paper, stroke: hue });
    }
    const label = Array.from(labels[i] || fig.data.columns[i] || "XYZ"[i]);
    const size = label.length > 10 ? 13 : 16;
    text(702, y + (label.length > 13 ? -2 : 5), label.slice(0, 13).join(""), size, hue);
    if (label.length > 13) text(702, y + 14, label.slice(13).join(""), size, hue);
    const range = rangeText(ranges[i]);
    text(650, y + 40, range, range.length > 25 ? 12 : 15, muted);
  }

  rule([[650, 337], [876, 337]]);
  text(650, 365, surface ? "Z 值 · 三角面均值" : field ? "向量模长" : "采样顺序 · 行号", 16);
  const uniform = key.min === key.max;
  for (let i = 0; i < (uniform ? 1 : 45); i++) {
    marks.push({ kind: "rect", x: 650 + i * 5, y: 379, w: uniform ? 225 : 5.3, h: 13,
      fill: ramp(uniform ? 0.5 : i / 44) });
  }
  text(650, 415, value(key.min), 14, muted);
  if (!uniform) text(875, 415, value(key.max), 14, muted, "end");
  text(650, 460, fig.data.rows.length + " 行  ·  正交投影", 16, muted);
  const angle = (v: number) => Number(v.toFixed(1)) + "°";
  text(24, 524, "方位 " + angle(view.yaw) + "   /   仰角 " + angle(view.pitch) + "   /   倍率 " +
    Number(view.zoom.toFixed(2)) + "×", 16, muted);
  text(876, 524, "底网格每轴四等分", 15, muted, "end");
  return marks;
}

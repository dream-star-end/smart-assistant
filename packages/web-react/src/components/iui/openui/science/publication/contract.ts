import type { Mark } from "../types";

export type Layout = "single" | "double";
export const mm = (layout: Layout) => layout === "single" ? 89 : 183;

export function validate(marks: Mark[], title: string) {
  if (marks.length > 6500 || title.length > 256 || !marks.length) throw new Error("科研图超出出版预算");
  let vertices = 0, chars = 0;
  const coord = (n: number) => Number.isFinite(n) && Math.abs(n) <= 100000;
  const color = (s: string | undefined) => s === undefined || /^#[\da-f]{6}$/i.test(s);
  for (const m of marks) {
    if (m.kind === "path") {
      vertices += m.points.length;
      if (vertices > 30000 || !m.points.length || !m.points.every(([x, y]) => coord(x) && coord(y)) ||
        (m.width !== undefined && !(m.width > 0 && m.width <= 256))) throw new Error("科研图线条无效或过密");
    } else if (!coord(m.x) || !coord(m.y)) throw new Error("科研图坐标无效");
    if (m.kind === "text") {
      chars += m.text.length;
      if (chars > 32000 || m.text.length > 256 || !color(m.color) || !m.color ||
        !(m.size > 0 && m.size <= 300)) throw new Error("科研图文字超限");
    } else {
      if (!color(m.fill) || !color(m.stroke)) throw new Error("科研图颜色无效");
      if (m.kind === "circle" && (!coord(m.r) || m.r < 0)) throw new Error("科研图半径无效");
      if (m.kind === "rect" && (!coord(m.w) || !coord(m.h) || m.w < 0 || m.h < 0)) {
        throw new Error("科研图矩形无效");
      }
    }
  }
}

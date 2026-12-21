import { useLayoutEffect, useRef, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import type { Mark, View } from "./types";

export function glyph(m: Mark, i: number) {
  if (m.kind === "path") return <path key={i} d={"M" + m.points.join("L") + (m.closed ? "Z" : "")}
    strokeDasharray={m.dash ? "7 4" : undefined} fill={m.fill ?? "none"} stroke={m.stroke} strokeWidth={m.width ?? 1} />;
  if (m.kind === "text") return <text key={i} x={m.x} y={m.y} fontFamily={m.font} fontSize={m.size}
    fill={m.color} textAnchor={m.anchor ?? "start"}>{m.text}</text>;
  if (m.kind === "circle") return <circle key={i} cx={m.x} cy={m.y} r={m.r} fill={m.fill} stroke={m.stroke} />;
  return <rect key={i} x={m.x} y={m.y} width={m.w} height={m.h} fill={m.fill} stroke={m.stroke} />;
}

type Drag = { start: View; x: number; y: number; id: number; width: number };
type Props = {
  svg: RefObject<SVGSVGElement | null>; marks: Mark[]; title: string; view: View;
  rotate?: (v: View) => void;
};
function turn(view: View, dx: number, dy: number): View {
  const yaw = Math.round(view.yaw + dx);
  return { ...view, yaw: ((yaw + 180) % 360 + 360) % 360 - 180,
    pitch: Math.min(80, Math.max(-80, Math.round(view.pitch + dy))) };
}

export function Plot({ svg, marks, title, view, rotate }: Props) {
  const drag = useRef<Drag | null>(null);
  const raf = useRef(0);
  useLayoutEffect(() => () => {
    drag.current = null;
    cancelAnimationFrame(raf.current);
  }, []);
  const begin = (e: PointerEvent<SVGSVGElement>) => {
    if (!rotate || drag.current || e.button !== 0 || !e.isPrimary) return;
    const width = e.currentTarget.getBoundingClientRect().width;
    if (!width) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { start: view, x: e.clientX, y: e.clientY, id: e.pointerId, width };
  };
  const move = (e: PointerEvent<SVGSVGElement>) => {
    const d = drag.current;
    if (!d || !rotate || d.id !== e.pointerId) return;
    const v = turn(d.start, (e.clientX - d.x) * 245 / d.width, (d.y - e.clientY) * 180 / d.width);
    cancelAnimationFrame(raf.current);
    if (e.type === "pointerup") rotate(v);
    else raf.current = requestAnimationFrame(() => rotate(v));
  };
  const end = (e: PointerEvent<SVGSVGElement>) => {
    if (drag.current?.id !== e.pointerId) return;
    cancelAnimationFrame(raf.current);
    if (e.type === "pointerup") move(e);
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const keys = (e: KeyboardEvent<SVGSVGElement>) => {
    if (!rotate || e.ctrlKey || e.altKey || e.metaKey) return;
    const dx = e.key === "ArrowRight" ? 5 : e.key === "ArrowLeft" ? -5 : 0;
    const dy = e.key === "ArrowUp" ? 5 : e.key === "ArrowDown" ? -5 : 0;
    if (dx || dy) { e.preventDefault(); rotate(turn(view, dx, dy)); }
  };
  return <svg data-science-plot="" role="img" ref={svg} viewBox="0 0 900 540" width="900" height="540"
    aria-label={title + (rotate ? "，拖动或方向键旋转" : "")} tabIndex={rotate ? 0 : undefined}
    strokeLinecap="round" strokeLinejoin="round" fontFamily="Arial, sans-serif"
    style={{ width: "100%", height: "auto", display: "block", cursor: rotate ? "grab" : undefined,
      touchAction: rotate ? "pan-y" : undefined, userSelect: rotate ? "none" : undefined }}
    onPointerDown={begin} onPointerMove={move} onPointerUp={end} onPointerCancel={end}
    onLostPointerCapture={end} onKeyDown={keys}>
    <title>{title}</title>
    {marks.map(glyph)}
  </svg>;
}

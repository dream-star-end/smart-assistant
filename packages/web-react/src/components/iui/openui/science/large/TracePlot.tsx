import { useRef, useState, type PointerEvent } from "react";
import { grid, ink, muted, palette, paper } from "../types";
import type { Frame, Interval, Sample } from "./protocol";

type Props = {
  frame: Frame; point: Sample; blocked: boolean;
  zoom: (range: Interval) => void; inspect: (i: number) => void;
};
type Drag = { index: number; x: number; id: number };
const compact = (v: number) => String(Number(v.toPrecision(5)));
const left = 100, width = 755, base = 244, height = 214;
type Press = PointerEvent<SVGSVGElement>;

export function TracePlot({ frame, point, blocked, zoom, inspect }: Props) {
  const { start, end, min, max, points } = frame;
  const drag = useRef<Drag | null>(null);
  const [brush, setBrush] = useState<[number,number]>();
  const span = end - start, range = max.y - min.y;
  const x = (index: number) => left + width * (span ? (index - start) / span : 0.5);
  const y = (value: number) => base - height * (range ? (value - min.y) / range : 0.5);
  const indexAt = (e: Press) => {
    const box = e.currentTarget.getBoundingClientRect();
    const frac = ((e.clientX - box.left) * 900 / Math.max(1, box.width) - left) / width;
    return Math.round(start + Math.min(1, Math.max(0, frac)) * span);
  };
  const begin = (e: Press) => {
    if (blocked || !e.isPrimary || e.button !== 0 || drag.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const index = indexAt(e);
    drag.current = { id: e.pointerId, index, x: e.clientX };
    inspect(index);
  };
  const move = (e: Press) => {
    if (blocked || !e.isPrimary || (drag.current && drag.current.id !== e.pointerId)) return;
    const index = indexAt(e);
    inspect(index);
    if (drag.current) setBrush([drag.current.index, index]);
  };
  const finish = (e: Press) => {
    const held = drag.current;
    if (!held || held.id !== e.pointerId) return;
    drag.current = null;
    setBrush(undefined);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (blocked || e.type !== "pointerup") return;
    const index = indexAt(e);
    if (Math.abs(e.clientX - held.x) < 5 || index === held.index) inspect(index);
    else zoom({ start: Math.min(index, held.index), end: Math.max(index, held.index) });
  };
  return <svg viewBox="0 0 900 310" role="img" data-trace-plot=""
    aria-label="沿样本序号查看数值，横向框选放大；也可用下方游标与按钮"
    className="block w-full min-w-0 select-none rounded-lg border border-border"
    style={{ touchAction: "pan-y", cursor: "crosshair" }}
    onPointerDown={begin} onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}>
    <rect width={900} height={310} fill={paper} />
    {[0, 0.5, 1].map(k => <line key={k} x1={left} y1={base - height * k}
      x2={left + width} y2={base - height * k} stroke={grid} strokeWidth={2} />)}
    {(range ? [max, min] : [min]).map(p => <text key={p.i} fill={muted} fontSize={18}
      textAnchor="end" x={left - 8} y={y(p.y) + 6}>{compact(p.y)}</text>)}
    <path d={"M" + points.map(p => x(p.i).toFixed(2) + "," + y(p.y).toFixed(2)).join("L")}
      fill="none" stroke={palette[0]} strokeWidth={2} strokeLinejoin="round" />
    {brush && <rect x={Math.min(x(brush[0]), x(brush[1]))} y={base-height}
      width={Math.abs(x(brush[0]) - x(brush[1]))} height={height} fill={palette[0]} opacity={0.18} />}
    <line x1={x(point.i)} x2={x(point.i)} y1={base-height} y2={base} stroke={palette[1]} strokeWidth={1.5} />
    <circle cx={x(point.i)} cy={y(point.y)} r={6} fill={palette[1]} stroke={paper} strokeWidth={2} />
    <text x={left} y={281} fontSize={21} fill={ink}>{start+1}</text>
    <text x={left + width} y={281} textAnchor="end" fontSize={21} fill={ink}>{end+1}</text>
    <text x={left + width/2} y={281} textAnchor="middle" fontSize={21} fill={muted}>样本序号</text>
  </svg>;
}

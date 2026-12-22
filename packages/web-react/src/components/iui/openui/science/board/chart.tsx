import { memo, useRef, useState, type PointerEvent } from "react";
import { button, row } from "../Controls";
import { glyph } from "../Plot";
import { palette, type Data } from "../types";
import { label, type Panel } from "./process";
import type { State } from "./state";

type Pointer = PointerEvent<SVGSVGElement>;
type Range = { id: number; index: number; start: number; end: number };
export type Change = (next: Partial<State>) => void;
const Drawing = memo(({ marks }: Pick<Panel, "marks">) => <>{marks.map(glyph)}</>);

function overview(svg: SVGSVGElement, px: number): number {
  const box = svg.getBoundingClientRect();
  return Math.min(900, Math.max(0, (px - box.left) * 900 / Math.max(1, box.width)));
}
export function closest(xs: number[], value: number) {
  let best = 0;
  for (let i = 1; i < xs.length; i++) if (Math.abs(xs[i] - value) < Math.abs(xs[best] - value)) best = i;
  return best;
}
const base = { display: "block", width: "100%", height: "auto" };
export function Subplot({ panel }: { panel: Panel }) {
  return <svg viewBox="0 0 900 540" role="img" aria-label={panel.title} style={base}
    strokeLinejoin="round" strokeLinecap="round" fontFamily="Arial, sans-serif">
    <Drawing marks={panel.marks} />
  </svg>;
}

export function Chart({ panel, state: s, update, data, zoom, magnify, compact }: {
  compact?: boolean;
  panel: Panel; state: State; update: Change; data: Data; zoom: boolean; magnify: (on: boolean) => void;
}) {
  const { xs, marks } = panel;
  const offset = zoom ? s.first : 0;
  const [box, show] = useState<Range>();
  const active = useRef<Range | undefined>(undefined);
  const start = (e: Pointer) => {
    if (!e.isPrimary || e.button !== 0 || active.current) return;
    const x = overview(e.currentTarget, e.clientX);
    e.currentTarget.setPointerCapture(e.pointerId);
    show(active.current = { id: e.pointerId, start: x, index: closest(xs, x) + offset, end: x });
  };
  function finish(e: Pointer) {
    const a = active.current;
    if (!a || a.id !== e.pointerId) return;
    active.current = undefined;
    show(undefined);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (e.type !== "pointerup") return;
    const px = overview(e.currentTarget, e.clientX);
    const i = closest(xs, px) + offset;
    const first = Math.min(i, a.index), last = Math.max(i, a.index);
    if (first === last || Math.abs(a.start - px) < 6) update({ cursor: i });
    else update({ first, last, cursor: last });
  }
  const { rows } = data;
  const from = rows[s.first], to = rows[s.last], point = rows[s.cursor];
  const all = s.first === 0 && s.last === rows.length - 1;
  const seek = (to: number) => update({ cursor: Math.min(offset + xs.length - 1, Math.max(offset, to)) });
  return <>
    <div className="overflow-hidden rounded-lg border border-border">
      <svg data-board-main="" viewBox="0 0 900 540" role="img" tabIndex={0}
        aria-label={panel.title + "，横拖选择区间，点击或用方向键读数"}
        fontFamily="Arial, sans-serif" strokeLinejoin="round" strokeLinecap="round"
        style={{ ...base, cursor: "crosshair", touchAction: "pan-y", userSelect: "none" }}
        onPointerDown={start} onPointerMove={e => {
          if (active.current?.id === e.pointerId) show({ ...active.current, end: overview(e.currentTarget, e.clientX) });
        }} onPointerUp={finish} onLostPointerCapture={finish} onPointerCancel={finish}
        onKeyDown={e => {
          if (e.altKey || e.metaKey || e.ctrlKey) return;
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault(); seek(s.cursor + (e.key === "ArrowLeft" ? -1 : 1));
          }
        }}>
        <Drawing marks={marks} />
        {box && <rect x={Math.min(box.start, box.end)} y={0} width={Math.abs(box.start-box.end)}
          height={540} opacity={0.18} fill={palette[0]} />}
      </svg>
    </div>
    {compact ? <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 tabular-nums wrap-anywhere">
      {data.columns.map((name,i) => <span key={name}>
        <span className="text-muted">{name} </span><b className="font-medium">{label(point[i])}</b>
      </span>)}
    </div> : <div className={row}>
      <span className="text-accent-strong tabular-nums">游标 #{s.cursor + 1} · x {label(point[0])} · y {label(point[s.series])}</span>
      <span className="text-muted tabular-nums">Δx {label(to[0]-from[0])} · Δy {label(to[s.series]-from[s.series])}</span>
    </div>}
    <div className={row}>
      <span className="text-muted">横拖选段 · 点击测量</span>
      {(!compact || !all || zoom) &&
      <div className="flex flex-wrap items-center gap-2">
        <button className={button} type="button" disabled={all && !zoom}
          onClick={() => { if (!zoom) seek(s.first); magnify(!zoom); }}>{zoom ? "概览" : "放大选段"}</button>
        <button className={button} type="button"
          onClick={() => { magnify(false); update({ first: 0, last: rows.length - 1 }); }}>全部样本</button>
      </div>}
    </div>
  </>;
}

export function RangeFields({ state: s, total, update }: { state: State; total: number; update: Change }) {
  return <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
    {(["first","last"] as const).map(k => (
      <label className="min-w-0 flex-1 text-muted" key={k}>{k === "first" ? "起点" : "终点"} #{s[k]+1}
        <input type="range" min={0} max={total-1} step={1} value={s[k]}
          aria-label={k === "first" ? "选段起点" : "选段终点"} className="w-full min-w-0 max-md:min-h-11"
          onChange={e => {
            const n = e.currentTarget.valueAsNumber;
            const i = k === "first" ? Math.min(n, s.last) : Math.max(n, s.first);
            update({ [k]: i, cursor: i });
          }} />
      </label>
    ))}
  </div>;
}

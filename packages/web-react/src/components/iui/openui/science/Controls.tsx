import { useState, type CSSProperties } from "react";
import { params } from "./models";
import { spatial, type Session } from "./experiment";
import type { Data } from "./types";

export const button = "min-h-11 cursor-pointer rounded-lg border border-border bg-surface px-3 text-meta font-medium hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
export const row = "flex flex-wrap items-center justify-between gap-2";
type Props = { state: Session; update: (s: Session) => void };

function Slider({ name, min, max, step, value, unit, change }: {
  name: string; min: number; max: number; step: number; value: number; unit: string;
  change: (n: number) => void;
}) {
  return <label className="grid min-w-0 grid-cols-1 gap-1 text-meta">
    <span className={row}><span>{name}</span>
      <output className="font-semibold text-accent-strong tabular-nums">{value} {unit}</output>
    </span>
    <input className="oc-iui-range min-w-0 max-md:min-h-11" type="range" aria-label={name}
      min={min} max={max} step={step} value={value}
      style={{ "--pct": ((value - min) / (max - min)) * 100 + "%" } as CSSProperties}
      onChange={e => change(e.currentTarget.valueAsNumber)} />
  </label>;
}

export function Controls({ state, update }: Props) {
  const { mode, view } = state;
  const settings = params(mode);
  if (spatial(mode)) return <div className="grid min-w-0 gap-2" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,148px),1fr))" }}>
    <Slider name="方位" value={view.yaw} min={-180} max={180} step={1} unit="°" change={yaw => update({ ...state, view: { ...view, yaw } })} />
    <Slider name="俯仰" value={view.pitch} min={-80} max={80} step={1} unit="°" change={pitch => update({ ...state, view: { ...view, pitch } })} />
    <Slider name="缩放" value={Math.round(view.zoom * 100)} min={60} max={150} step={1} unit="%" change={z => update({ ...state, view: { ...view, zoom: z / 100 } })} />
  </div>;
  if (!settings.length) return null;
  return <div className="grid min-w-0 gap-3" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,165px),1fr))" }}>
    {settings.map((p, i) => <Slider key={p.name} {...p} value={state.values[i]}
      change={n => update({ ...state, values: state.values.map((v, j) => i === j ? n : v) })} />)}
  </div>;
}

export function DataPreview({ data }: { data: Data }) {
  const [page, to] = useState(0);
  const last = Math.ceil(data.rows.length / 8) - 1;
  const current = Math.min(last, page);
  const offset = current * 8;
  return <div className="grid min-w-0 grid-cols-1 gap-2">
    <div className="overflow-x-auto">
      <table className="w-full text-right text-meta tabular-nums">
        <thead><tr>{data.columns.map((c, i) => <th key={i} className="px-2 py-1">{c}</th>)}</tr></thead>
        <tbody>{data.rows.slice(offset, offset + 8).map((r, i) => (
          <tr key={i}>{r.map((n,j) => <td className="whitespace-nowrap px-2 py-1" key={j}>{Number(n.toPrecision(8))}</td>)}</tr>
        ))}</tbody>
      </table>
    </div>
    {last > 0 && <div className={row}>
      <button type="button" className={button} disabled={!current} onClick={() => to(current - 1)}>上一页</button>
      <span>{current + 1} / {last + 1}</span>
      <button type="button" className={button} disabled={current === last} onClick={() => to(current + 1)}>下一页</button>
    </div>}
    <span className="text-muted">预览保留 8 位有效数字，CSV 保留计算值。</span>
  </div>;
}

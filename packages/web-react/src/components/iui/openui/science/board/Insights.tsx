import { type ReactNode, useState } from "react";
import { Controls, button, row } from "../Controls";
import { Editor, baseStyle } from "../edition";
import { compute } from "../models";
import { isModel } from "../schema";
import type { Data } from "../types";
import { Chart, RangeFields, Subplot, type Change } from "./chart";
import { Inspect } from "./Inspect";
import { Parameters } from "./parameters";
import { label, type Panel, signal } from "./process";
import type { State } from "./state";
import type { Result } from "../analysis";

type Props = {
  tools: ReactNode; state: State; data: Data; update: Change; panels: Panel[]; result?: Result; problem: string;
  zoom: boolean; magnify: (v:boolean) => void;
};
export function Insights({ tools, state:s, data, update, panels, result, problem, zoom, magnify }: Props) {
  const [editing, edit] = useState(false);
  const [detail, inspect] = useState(false);
  const [main, selected, output, residual] = panels;
  const model = isModel(s.session.mode) ? compute(s.session.mode, s.session.values) : undefined;
  const time = signal(s.method);
  const x = s.session.labels[0] || data.columns[0];
  const unit = s.session.labels[1] || data.columns[s.series];
  const unordered = data.rows.some((r,i) => i > 0 && r[0] <= data.rows[i-1][0]);
  return <>
    {main && <Chart panel={main} compact state={s} data={data} update={update} zoom={zoom} magnify={magnify} />}
    {model && <>
      <span className="font-medium text-accent-strong">{model.reading}</span>
      <Controls state={s.session} update={session => {
        const cursor = session.mode === "vlbi" ? session.values[1] * 2 : s.cursor;
        update({ session, cursor });
      }} />
    </>}
    {time && <span className="text-muted">按 {s.unit} 解读首列 {x}，分析前换算为秒。请核对采样单位。</span>}
    {problem && <div className="flex flex-wrap items-center gap-2" role="alert">
      <span className="text-danger-fg">{problem}</span>
      <button type="button" className={button} onClick={() => {
        magnify(false); update({ method:"stats", style:baseStyle, first:0, last:data.rows.length-1 });
      }}>恢复图表</button>
    </div>}
    {result && <>
      <div className="rounded-lg bg-accent-soft px-3 py-2 font-medium text-accent-strong tabular-nums wrap-anywhere"
        data-board-readout="">{result.reading}</div>
      {result.warnings.map((v,i) => <span key={i} className="text-warning-fg">{v}</span>)}
    </>}
    {output && s.method !== "stats" &&
      <div className="overflow-hidden rounded-lg border border-border" data-analysis-result="">
        <Subplot panel={output} />
      </div>}
    <div className={row}>
      <Inspect panels={panels} />
      <span className="text-muted tabular-nums">{s.last-s.first+1} / {data.rows.length} 点</span>
    </div>
    <details>
      <summary className="min-h-11 cursor-pointer py-2">图表详情</summary>
      <div className="grid min-w-0 grid-cols-1 gap-3">
        <Parameters state={s} data={data} update={update} />
        <div className={row}>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={button} aria-expanded={editing} onClick={() => edit(!editing)}>编辑图形</button>
            <button type="button" className={button} aria-expanded={detail} onClick={() => inspect(!detail)}>测量与校验</button>
          </div>
        </div>
        {editing && <Editor style={s.style} change={style => update({ style })} />}
        {detail && <div className="grid min-w-0 grid-cols-1 gap-2 rounded-lg border border-border p-3">
          <RangeFields state={s} total={data.rows.length} update={update} />
          <span>选段 #{s.first+1}–{s.last+1} · {x} / {unit} · {unordered ? "按采集行顺序，x 非严格递增" : "横坐标严格递增"}</span>
          {model && <span>{model.formula}</span>}
          <span className="text-muted">已校验有限数、列数和选段。请核对单位、校准和物理假设；来源说明不证明数值正确。</span>
        </div>}
        {result && <>
          <div className="grid min-w-0 gap-2" data-linked-plots=""
            style={{ gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,275px),1fr))" }}>
            {[selected, s.method === "stats" ? output : undefined, residual].map((p,i) => p && <div className="overflow-hidden rounded-lg border border-border" key={i}>
              <Subplot panel={p} />
            </div>)}
          </div>
          <span className="text-muted wrap-anywhere">{result.formula}</span>
          {detail && <details>
            <summary className="min-h-11 cursor-pointer py-2">计算结果 · {result.data.rows.length} 行</summary>
            <div style={{ maxHeight: 210, overflow: "auto" }}>
              <table className="w-full text-right text-meta tabular-nums">
                <thead><tr>{result.data.columns.map((c,i) => <th key={i}>{c}</th>)}</tr></thead>
                <tbody>{result.data.rows.slice(0,20).map((r,i) => <tr key={i}>{r.map((v,j) => <td key={j}>{label(v)}</td>)}</tr>)}</tbody>
              </table>
            </div>
            <span>预览前 20 行，导出 CSV 保留全部结果。</span>
          </details>}
        </>}
        {tools}
      </div>
    </details>
  </>;
}

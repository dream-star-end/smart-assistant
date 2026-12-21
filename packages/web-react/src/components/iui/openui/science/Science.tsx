import { useLayoutEffect, useRef, useState } from "react";
import { button, Controls, DataPreview, row } from "./Controls";
import { camera, choices, evaluate, initial, names, readFile, spatial, type Session } from "./experiment";
import { formats, save, artifact, type Format } from "./export";
import { Plot } from "./Plot";
import type { Specification } from "./schema";

function renderFigure(state: Session) {
  const result = evaluate(state);
  return { state, ...result };
}

function start(spec: Specification) {
  try { return { picture: renderFigure(initial(spec)) }; }
  catch (e) { return { message: problem(e) }; }
}

function problem(e: unknown) {
  if (e instanceof SyntaxError) return "实验文件格式有误，请选择导出的 JSON";
  if (e instanceof Error && /[\u4e00-\u9fff]/.test(e.message)) return e.message.slice(0, 160);
  return "请检查文件编码、数据格式和数值范围";
}

// Imported tables and controls exist only inside this answer, never inside
// the SDK's shared state, model context, draft source or transcript storage.
function Bench({ original }: { original: ReturnType<typeof renderFigure> }) {
  const [picture, present] = useState(original);
  const [baseline, remember] = useState(original);
  const [feedback, inform] = useState("");
  const [error, warn] = useState("");
  const [format, choose] = useState<Format>("svg");
  const [pending, busy] = useState(false);
  const [expanded, expand] = useState(false);
  const [generation, renew] = useState(0);
  const file = useRef<HTMLInputElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const op = useRef(0);
  useLayoutEffect(() => () => { op.current++; }, []);
  const { state, marks, fig, reading, formula } = picture;
  const { mode, view, input, source } = state;
  function update(s: Session) {
    if (pending) return;
    try {
      present(renderFigure(s));
      warn(""); inform("");
    } catch (e) { warn(problem(e)); }
  }
  function reset(origin: boolean) {
    op.current++;
    busy(false);
    warn(""); inform(""); expand(false);
    if (origin) remember(original);
    present(origin ? original : baseline);
    renew(n => n + 1);
  }
  async function operate(item?: File) {
    const id = ++op.current;
    busy(true); warn(""); inform("");
    try {
      if (item) {
        const s = await readFile(item, mode);
        if (id !== op.current) return;
        const next = renderFigure(s);
        remember(next); present(next); expand(false);
        renew(n => n + 1);
        inform(/\.json$/i.test(item.name) ? "已从实验文件复现" : "已在本机读取");
      } else if (svg.current) {
        const blob = await artifact(format, state, marks, fig.data, svg.current);
        if (id !== op.current) return;
        save(blob, format); inform("已生成 " + formats[format]);
      }
    } catch (e) {
      if (id === op.current) warn(item ? problem(e) : "导出失败，请重试或改用 SVG");
    } finally { if (id === op.current) busy(false); }
  }
  return <section className="grid min-w-0 grid-cols-1 gap-3 text-meta" data-oui-science="" data-mode={mode}
    data-yaw={view.yaw} data-pitch={view.pitch} aria-label={state.title}>
    <div className={row}>
      {input ? <select className={button} aria-label="图形类型" value={mode} disabled={pending}
        onChange={e => {
          const next = choices(input.columns.length).find(x => x === e.target.value);
          if (next) update({ ...state, mode: next, view: camera });
        }}>
        {choices(input.columns.length).map(m => <option key={m} value={m}>{names[m]}</option>)}
      </select> : <strong className="text-section font-semibold">{names[mode]}</strong>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={button} onClick={() => reset(false)}>复位</button>
        <input type="file" ref={file} hidden aria-label="选择科研数据" accept=".csv,.tsv,.json"
          onChange={e => {
            const f = e.currentTarget.files?.[0];
            e.currentTarget.value = "";
            if (f) void operate(f);
          }} />
        <button type="button" className={button} disabled={pending} onClick={() => file.current?.click()}>导入数据</button>
      </div>
    </div>
    <div className="overflow-hidden rounded-lg border border-border">
      <Plot svg={svg} key={generation + ":" + mode} marks={marks} title={state.title} view={view}
        rotate={spatial(mode) && !pending ? v => update({ ...state, view: v }) : undefined} />
    </div>
    <div className={row + " text-muted"}>
      <span className="min-w-0 flex-1 wrap-anywhere" data-source="">{source}</span>
      <span>{fig.data.rows.length} {mode === "spectrum" ? "个频点" : "行"}{spatial(mode) && " · 拖动旋转"}</span>
    </div>
    {reading && <div className="rounded-lg bg-accent-soft px-3 py-2 font-medium text-accent-strong tabular-nums" data-reading="">{reading}</div>}
    <Controls state={state} update={update} />
    {formula && <div className="text-muted wrap-anywhere">{formula}</div>}
    <div className={row}>
      <button className={button} type="button" aria-expanded={expanded}
        onClick={() => expand(!expanded)}>{expanded ? "收起详情" : "数据与说明"}</button>
      <div className="flex flex-wrap items-center gap-2">
        <select className={button} aria-label="导出格式" value={format} disabled={pending}
          onChange={e => choose(e.target.value as Format)}>
          {Object.entries(formats).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
        <button type="button" className={button} disabled={pending} onClick={() => void operate()}>导出</button>
      </div>
    </div>
    {pending && <span role="status">正在处理…</span>}
    {feedback && <span role="status" className="text-muted">{feedback}</span>}
    {error && <span role="alert" className="text-danger-fg">{error}。已保留原图。</span>}
    {baseline !== original && <button type="button" className={button} onClick={() => reset(true)}>返回原始实验</button>}
    {expanded && <div className="grid min-w-0 grid-cols-1 gap-2">
      <span className="text-muted">CSV / TSV 首行列名，最多 4096 行、1 MiB。只在本机处理，不上传。实验 JSON 含原始数据、参数及视角，导入可复现；CSV 为当前图表的计算结果。</span>
      <span className="text-muted">频谱：等间隔秒、幅值。误差棒：x、y、绝对误差。网格：完整 x、y、z。向量：x、y、z、u、v、w。PDF 为 300 dpi 位图，编辑图元请选择 SVG 或 PPTX。</span>
      <DataPreview key={generation + ":" + mode} data={fig.data} />
    </div>}
  </section>;
}

export function Science({ spec }: { spec: Specification }) {
  const [seed] = useState(() => start(spec));
  return seed.picture ? <Bench original={seed.picture} /> :
    <div role="alert" className="text-meta text-muted">{seed.message}</div>;
}

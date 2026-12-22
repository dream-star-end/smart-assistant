import { button, row } from "../../Controls";
import { engines, example, type Draft, type Engine } from "./model";

const field = "min-h-11 min-w-0 rounded-lg border border-border-control bg-surface px-2 text-body";

type Props = {
  draft: Draft; change:(d: Draft) => void; disabled:boolean; submit:() => void;
  rows:number; columns:number;
};

export function Editor({ draft:d, change, disabled, submit, rows, columns }: Props) {
  function update(index:number, pair:[string,string]) {
    const fields = d.fields.slice();
    fields[index] = pair;
    change({ ...d,fields });
  }
  function switchTo(engine:Engine) {
    // A language switch may replace a pristine example, never a user's edited source.
    const script = !d.parentId && d.script === example(d.engine).script ? example(engine).script : d.script;
    change({ ...d,engine,script });
  }
  return <fieldset disabled={disabled} className="grid min-w-0 grid-cols-1 gap-2">
    <div className="flex flex-wrap items-center gap-2">
      <select className={button} aria-label="计算引擎" value={d.engine} onChange={e => switchTo(e.target.value as Engine)}>
        {Object.entries(engines).map(([k,label]) => <option value={k} key={k}>{label}</option>)}
      </select>
      <input className={field + " flex-1"} value={d.title} maxLength={48} aria-label="计算名称"
        onChange={e => change({ ...d,title:e.target.value })} />
    </div>
    {d.parentId && <div className={row}>
      <span className="text-muted">基于 {d.parentId.slice(0,8)} 重算，保留原任务。</span>
      <button type="button" className={button} onClick={() => change(example(d.engine))}>回到示例</button>
    </div>}
    {d.fields.map(([name,value],i) => <div key={i} className="grid min-w-0 items-center gap-2"
      style={{ gridTemplateColumns:"minmax(0,1fr) minmax(0,1fr) auto" }}>
      <input className={field} aria-label={"参数名 " + (i+1)} value={name} maxLength={32} placeholder="参数名"
        onChange={e => update(i,[e.target.value,value])} />
      <input className={field + " tabular-nums"} type="number" step="any" aria-label={"参数 " + name}
        value={value} onChange={e => update(i,[name,e.target.value])} />
      <button type="button" className={button} aria-label={"移除参数 " + name}
        onClick={() => change({ ...d, fields:d.fields.filter((_,n) => i !== n) })}>移除</button>
    </div>)}
    <div className={row}>
      <button type="button" disabled={d.fields.length >= 32} className={button}
        onClick={() => change({ ...d, fields:[...d.fields,["",""]] })}>添加参数</button>
      {rows > 0 && <label className="flex min-h-11 cursor-pointer items-center gap-1">
        <input type="checkbox" checked={d.input === "selection"} disabled={columns > 4}
          onChange={e => change({ ...d,input:e.target.checked ? "selection" : "none" })} />
        上传当前选段 · {rows} 行 × {columns} 列
      </label>}
      {d.previous && <label className="flex min-h-11 cursor-pointer items-center gap-1">
        <input type="checkbox" checked={d.input === "previous"}
          onChange={e => change({ ...d,input:e.target.checked ? "previous" : "none" })} />
        沿用上次输入
      </label>}
    </div>
    {!d.parentId && d.script === example(d.engine).script && <span className="text-muted">
      {d.input === "selection" ? "首列作为 x，第二列乘以 sin(2π × frequency × x)。" : "合成 256 点正弦波，采样率 256 Hz，frequency 为频率（Hz）。"}
    </span>}
    <details key={d.parentId ?? "sample"} open={d.parentId ? true : undefined}>
      <summary className="min-h-11 cursor-pointer py-2">查看与编辑脚本</summary>
      <textarea className="w-full min-w-0 rounded-lg border border-border-control bg-surface p-2 font-mono text-body"
        spellCheck={false} rows={8} aria-label="计算脚本" value={d.script}
        onChange={e => change({ ...d,script:e.target.value })} />
      <div className="text-muted wrap-anywhere">
        从 params.json 读参数；选段写入 input.csv。请输出 result.csv，首行列名，2–4 列、最多 4096 行、1 MiB。可打印 PROGRESS 30 更新进度。
      </div>
    </details>
    <div className={row}>
      <span className="min-w-0 flex-1 text-muted wrap-anywhere">
        提交脚本和参数{d.input !== "none" ? "及所选数据" : ""}到隔离环境，请先核对内容。
      </span>
      <button type="button" onClick={submit} className={button + " text-accent-strong"}>
        {d.parentId ? "提交重算" : "提交计算"}
      </button>
    </div>
  </fieldset>;
}

import { useState } from "react";
import { button, row } from "../Controls";
import { methods, type Ledger, type State } from "./state";
import { calculate, label, message } from "./process";
import { dataFor } from "./state";

function describe(s: State) {
  if (s.tab === "field") {
    const g = s.gpu;
    return "三维 · " + g.model + " · " + g.yaw + "° / " + g.pitch + "° · 截面 " + g.slice + "%";
  }
  const values = s.session.values.length ? " · 参数 " + s.session.values.join(" / ") : "";
  return methods[s.method] + " · 行 " + (s.first+1) + "–" + (s.last+1) + values;
}

function summary(s: State) {
  if (s.tab === "field") return describe(s);
  try {
    const d = dataFor(s.session);
    return calculate(s, d).reading;
  } catch (e) { return message(e); }
}

function Compare({ a,b }: { a: State; b: State }) {
  const comparable = a.tab === "analysis" && b.tab === "analysis" && a.method === b.method
    && a.unit === b.unit && a.series === b.series && a.session.input === b.session.input && a.session.mode === b.session.mode;
  return <div className="grid min-w-0 grid-cols-1 gap-2 rounded-lg bg-hover p-3">
    <div>当前 · {summary(a)}</div>
    <div>记录 · {summary(b)}</div>
    {comparable && a.session.values.length > 0 && <span>
      参数变化 · {a.session.values.map((v,i) => label(v-b.session.values[i])).join(" / ")}
    </span>}
    <span className="text-muted">对照仅列两次读数，请核对来源、单位和参数。</span>
  </div>;
}

export function History({ book, apply }: { book: Ledger; apply: (v: Ledger) => void }) {
  const [selected, select] = useState<number>();
  return <div className="grid min-w-0 grid-cols-1 gap-2">
    {!book.versions.length && <span>还没有保存的版本。</span>}
    {book.versions.map((v,i) => <div key={i} className="grid min-w-0 grid-cols-1 gap-2 rounded-lg border border-border p-2">
      <span className="font-medium wrap-anywhere">{book.versions.length-i} · {v.session.title} · {describe(v)}</span>
      <span className="text-muted wrap-anywhere">{v.session.source}</span>
      <div className={row}>
        <button className={button} type="button" onClick={() => apply({ ...book, now:v })}>恢复版本</button>
        <button className={button} type="button" onClick={() => select(selected === i ? undefined : i)}>对照读数</button>
        <button className={button} type="button"
          onClick={() => apply({ ...book, versions:book.versions.filter((_,j) => j !== i) })}>移除记录</button>
      </div>
      {selected === i && <Compare a={book.now} b={v} />}
    </div>)}
    <span className="text-muted">版本只保存在本次工作台中。替换文件或离开前请导出 JSON。</span>
  </div>;
}

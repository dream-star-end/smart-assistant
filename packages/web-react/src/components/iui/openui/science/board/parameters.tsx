import { button, row } from "../Controls";
import type { Data } from "../types";
import { methods, units, type State } from "./state";
import type { Change } from "./chart";
import { signal } from "./process";

export function Parameters({ state: s, data, update }: { state: State; data: Data; update: Change }) {
  const opt = s.options, time = signal(s.method), windowed = ["fft", "psd", "stft"].includes(s.method);
  return <div className="grid min-w-0 grid-cols-1 gap-2">
    <div className={row}>
      <select aria-label="分析方法" className={button} value={s.method} onChange={e => update({ method: e.target.value as State["method"] })}>
        {Object.entries(methods).map(([v,l]) => <option key={v} value={v}>{l}</option>)}
      </select>
      {data.columns.length > 2 && s.session.mode !== "error" &&
        <select aria-label="分析列" className={button} style={{ maxWidth: "100%" }} value={s.series}
          onChange={e => update({ series: Number(e.target.value) })}>
          {data.columns.slice(1).map((v,i) => <option value={i+1} key={i}>{v}</option>)}
        </select>}
      {time && <label className="flex items-center gap-1">时间列
        <select aria-label="时间单位" className={button} value={s.unit}
          onChange={e => update({ unit: e.target.value as State["unit"] })}>
          {Object.keys(units).map(v => <option key={v}>{v}</option>)}
        </select>
      </label>}
      {windowed && <select aria-label="窗函数" className={button} value={opt.window}
        onChange={e => update({ options: { ...opt, window: e.target.value as typeof opt.window } })}>
        <option value="rect">矩形窗</option><option value="hann">Hann 窗</option><option value="hamming">Hamming 窗</option>
      </select>}
      {s.method === "stft" && <label>窗长 <select aria-label="窗长" value={opt.size} className={button}
        onChange={e => update({ options: { ...opt, size: Number(e.target.value) } })}>
        {[16,32,64,128,256].map(n => <option key={n}>{n}</option>)}
      </select></label>}
      {s.method === "filter" && <select aria-label="滤波类型" className={button} value={opt.filter}
        onChange={e => update({ options: { ...opt, filter: e.target.value as typeof opt.filter } })}>
        <option value="low">低通</option><option value="high">高通</option><option value="band">带通</option>
      </select>}
      {time && <label className="flex min-h-11 items-center gap-2"><input type="checkbox" checked={opt.detrend}
        onChange={e => update({ options: { ...opt, detrend: e.target.checked } })} />去均值</label>}
    </div>
    {s.method === "filter" && (["cutoff","high"] as const).map(k => k === "high" && opt.filter !== "band" ? null :
      <label key={k}>{k === "high" ? "上限" : opt.filter === "band" ? "下限" : "截止频率"} · {Math.round(opt[k]*100)}% 奈奎斯特频率
        <input className="w-full min-w-0 max-md:min-h-11" type="range" min={0.01} max={0.99} step={0.01} value={opt[k]}
          onChange={e => update({ options: { ...opt, [k]: e.target.valueAsNumber } })} />
      </label>)}
  </div>;
}

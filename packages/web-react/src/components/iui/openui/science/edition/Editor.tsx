import { useState } from "react";
import { button, row } from "../Controls";
import { baseStyle, checkedRange, fonts, readStyle, type Range, type Style } from "./style";

const control = button + " w-full min-w-0";
const grid = { display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,145px),1fr))", gap: "10px" };
const field = "grid min-w-0 grid-cols-1 gap-1 text-meta";

function AxisRange({ name, value, log, change }: {
  name: string; value: Range; log: boolean; change: (next: Range) => void;
}) {
  const [lo, lower] = useState(value ? String(value[0]) : "");
  const [hi, upper] = useState(value ? String(value[1]) : "");
  const [hint, warn] = useState("");
  const adjust = (v: Range) => {
    try {
      const range = checkedRange(v, log);
      change(range);
      warn("");
      if (!range) { lower(""); upper(""); }
    } catch (e) { warn(e instanceof Error ? e.message : "请检查范围。"); }
  };
  return <div className={field}>
    <div className="text-muted">{name}{log ? " · 对数" : ""}</div>
    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto auto", gap: "4px" }}>
      <input type="number" step="any" aria-label={name + "下限"} className={control}
        value={lo} placeholder="下限" onChange={e => lower(e.target.value)} />
      <input type="number" step="any" aria-label={name + "上限"} className={control}
        value={hi} placeholder="上限" onChange={e => upper(e.target.value)} />
      <button type="button" className={button} aria-label={"应用" + name + "范围"}
        disabled={!lo || !hi} onClick={() => adjust([Number(lo), Number(hi)])}>应用</button>
      <button type="button" className={button} aria-label={name + "自动范围"}
        onClick={() => adjust(null)}>自动</button>
    </div>
    {hint && <span role="alert" className="text-danger-fg">{hint}</span>}
  </div>;
}

const presets: { label: string; changes: Partial<Style> }[] = [
  { label: "纸刊单栏", changes: { font: "Times New Roman", layout: "single", size: 20, grid: false,
    palette: "ink", lineWidth: 3, legend: "top" } },
  { label: "纸刊双栏", changes: { font: "Times New Roman", layout: "double", size: 16, grid: false,
    palette: "contrast", lineWidth: 1.5, legend: "bottom" } },
  { label: "演示", changes: { font: "Arial", layout: "double", size: 22, grid: true,
    palette: "warm", lineWidth: 4, legend: "top" } },
];

export function Editor({ style, change }: { style: Style; change: (s: Style) => void }) {
  const [message, hint] = useState("");
  const apply = (patch: Partial<Style>) => {
    try {
      const next = { ...style, ...patch };
      readStyle(next);
      change(next);
      hint("");
    } catch (e) { hint(e instanceof Error ? e.message : "请检查选项。"); }
  };
  function dropdown<T extends keyof Style>(label: string, key: T, choices: readonly (readonly [Style[T], string])[]) {
    return <label className={field}>
      <span>{label}</span>
      <select aria-label={label} value={String(style[key])} className={control}
        onChange={e => {
          const item = choices.find(([v]) => String(v) === e.target.value);
          if (item) apply({ [key]: item[0] });
        }}>
        {choices.map(([v, name]) => <option value={String(v)} key={String(v)}>{name}</option>)}
      </select>
    </label>;
  }
  function edit(name: string, key: "title" | "annotation" | "xLabel" | "yLabel" | "rightLabel", max = 32) {
    return <label className={field}>
      <span>{name}</span>
      <input type="text" className={control} aria-label={name} value={style[key]} maxLength={max}
        placeholder={key === "annotation" ? "选填" : "沿用原图"} onChange={e => apply({ [key]: e.target.value })} />
    </label>;
  }
  function toggle(label: string, key: "grid" | "dash" | "dual" | "logX" | "logY" | "logRight") {
    return <label className="flex min-h-11 cursor-pointer items-center gap-2">
      <input type="checkbox" aria-label={label} checked={style[key]} onChange={e => apply({ [key]: e.target.checked })} />
      {label}
    </label>;
  }
  function range(name: string, key: "xRange" | "yRange" | "rightRange", log: boolean) {
    return <AxisRange key={key + ":" + style[key]} name={name} value={style[key]} log={log} change={r => apply({ [key]: r })} />;
  }

  const widths = [...new Set([0.8, 1.5, 2.4, 3, 4, 5, 6, style.lineWidth])].sort((a, b) => a - b);
  return <div data-figure-editor="" className="grid min-w-0 grid-cols-1 gap-3 text-meta">
    <div className={row}>
      <span className="flex flex-wrap gap-1">
        {presets.map(p => <button type="button" key={p.label} className={button}
          onClick={() => apply(p.changes)}>{p.label}</button>)}
      </span>
      <button type="button" className={button} onClick={() => apply(baseStyle)}>恢复样式</button>
    </div>
    <div style={grid}>
      {edit("图表标题", "title", 60)}
      {edit("图注", "annotation", 80)}
    </div>
    <div style={grid}>
      {dropdown("字体", "font", fonts.map(v => [v, v] as const))}
      {dropdown("字号", "size", Array.from({ length: 13 }, (_, i) => [12 + i, String(12 + i)] as const))}
      {dropdown("曲线线宽", "lineWidth", widths.map(v => [v, String(v)] as const))}
      {dropdown("配色", "palette", [["ocean","海蓝"],["warm","赤陶"],["contrast","高对比"],["ink","灰阶"]])}
      {dropdown("数据点", "dots", [["auto","自动"],["show","显示"],["hide","隐藏折线点"]])}
      {dropdown("图例", "legend", [["top","上方"],["bottom","下方"],["off","隐藏"]])}
    </div>
    <div className="flex flex-wrap items-center gap-3">
      {toggle("网格", "grid")}
      {toggle("虚线", "dash")}
      {toggle("双 Y 轴", "dual")}
    </div>
    {style.dual && <span className="text-muted">多系列时第一列因变量用左轴，其余用右轴。请核对单位；拟合和置信带需同轴。</span>}
    <div style={grid}>
      {edit("X 轴标题", "xLabel")}
      {edit("Y 轴标题", "yLabel")}
      {style.dual && edit("右轴标题", "rightLabel")}
    </div>
    <div className="flex flex-wrap items-center gap-3">
      {toggle("X 轴对数", "logX")}
      {toggle("Y 轴对数", "logY")}
      {style.dual && toggle("右轴对数", "logRight")}
    </div>
    <span className="text-muted">坐标范围只影响显示，不改变计算选段。对数轴要求所有取值为正。</span>
    {range("X 轴", "xRange", style.logX)}
    {range("Y 轴", "yRange", style.logY)}
    {style.dual && range("右轴", "rightRange", style.logRight)}
    {message && <span role="alert" className="text-danger-fg">{message}</span>}
  </div>;
}

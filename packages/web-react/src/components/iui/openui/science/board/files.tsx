import { useLayoutEffect, useRef, useState } from "react";
import { button, row } from "../Controls";
import { csvText } from "../csv";
import { artifact, save } from "../export";
import { type Mark } from "../types";
import { compose, message, printed, type Panel } from "./process";
import { dataFor, encode, importBoard, type Ledger } from "./state";

const formats = {
  svg: "SVG 矢量图", vector: "PDF 矢量图", tiff: "TIFF 600 dpi", tex: "LaTeX 插图包",
  pptx: "PPTX 可编辑", png: "PNG 高清图", csv: "分析结果 CSV", raw: "原始选段 CSV", json: "工作台 JSON",
};
type Kind = keyof typeof formats;

function vector(marks: Mark[]) {
  const ns = "http://www.w3.org/2000/svg";
  const root = document.createElementNS(ns, "svg");
  function add(node: SVGElement, attrs: Record<string, string | number | undefined>) {
    for (const [k,v] of Object.entries(attrs)) if (v !== undefined) node.setAttribute(k,String(v));
  }
  add(root, { viewBox: "0 0 900 540", width: 900, height: 540, "stroke-linecap": "round",
    "stroke-linejoin": "round", "font-family": "Arial, sans-serif" });
  for (const m of marks) {
    const el = document.createElementNS(ns, m.kind);
    if (m.kind === "text") {
      el.textContent = m.text;
      add(el, { x:m.x, y:m.y, "font-size":m.size, "font-family":m.font, "text-anchor":m.anchor, fill:m.color });
    } else {
      add(el, { fill:m.fill ?? "none", stroke:m.stroke });
      if (m.kind === "path") add(el, { d:"M" + m.points.join("L") + (m.closed ? "Z" : ""),
        "stroke-width":m.width, "stroke-dasharray":m.dash ? "7 4" : undefined });
      else if (m.kind === "rect") add(el, { x:m.x, y:m.y, width:m.w, height:m.h });
      else add(el, { cx:m.x, cy:m.y, r:m.r });
    }
    root.appendChild(el);
  }
  return root;
}

async function output(kind: Kind, book: Ledger, panels: Panel[], choice: number) {
  const s = book.now;
  if (kind === "json") return new Blob([encode(book)], { type: "application/json" });
  const panel = panels[choice] ?? panels[0];
  if (!panel) throw new Error("请先选择图形。");
  if (kind === "raw" || kind === "csv") {
    const input = dataFor(s.session);
    const data = kind === "raw" ? { columns: input.columns, rows:input.rows.slice(s.first,s.last+1) } : panels[2]?.data;
    if (!data) throw new Error("尚无有效分析结果。");
    return new Blob([csvText(data)], { type: "text/csv;charset=utf-8" });
  }
  const marks = choice === -1 ? compose(panels, s) : printed(panel);
  if (kind === "tex" || kind === "vector" || kind === "tiff") {
    const { publication } = await import("../publication");
    return publication(kind, marks, panel.title, s.style.layout);
  }
  return artifact(kind, s.session, marks, panel.data, kind === "svg" ? vector(marks) : undefined);
}

export function Files({ book, panels, restore }: { book: Ledger; panels: Panel[]; restore: (l: Ledger) => void }) {
  const [kind, choose] = useState<Kind>("svg");
  const [target, select] = useState(0);
  const [busy, lock] = useState(false);
  const [error, warn] = useState("");
  const [notice, info] = useState("");
  const file = useRef<HTMLInputElement>(null);
  const active = useRef(0);
  useLayoutEffect(() => () => { active.current++; }, []);
  const exporting = book.now.tab === "analysis";
  const format = exporting ? kind : "json";
  const i = target >= panels.length || panels.length < 2 ? 0 : target;
  async function run(item?: File) {
    const id = ++active.current;
    lock(true); warn(""); info("");
    try {
      if (item) {
        const next = await importBoard(item, book.now, book.versions);
        if (id !== active.current) return;
        restore(next); select(0);
        info("已读取文件 · 来源说明由文件提供");
      } else {
        const blob = await output(format, book, panels, i);
        if (id !== active.current) return;
        const ext = format === "vector" ? "pdf" : format === "tex" ? "zip" : format === "raw" ? "csv" : format;
        save(blob, ext); info("已生成 " + formats[format]);
      }
    } catch (e) {
      if (id === active.current) warn(message(e));
    } finally { if (id === active.current) lock(false); }
  }
  return <div className="grid min-w-0 grid-cols-1 gap-2">
    <div className={row}>
      <input ref={file} type="file" hidden accept=".csv,.tsv,.json" aria-label="打开工作台文件" onChange={e => {
        const f = e.currentTarget.files?.[0]; e.currentTarget.value = "";
        if (f) void run(f);
      }} />
      <button type="button" disabled={busy} className={button} onClick={() => file.current?.click()}>打开文件</button>
      <div className="flex flex-wrap items-center gap-2">
        {exporting && !["json","raw","csv"].includes(kind) && <select aria-label="导出范围" value={i}
          className={button} onChange={e => select(+e.target.value)}>
          {panels.map((_,n) => <option key={n} value={n}>{["主图","选段","分析图","残差图"][n]}</option>)}
          {panels.length > 1 && <option value={-1}>组合图</option>}
        </select>}
        {exporting && <select aria-label="工作台导出格式" className={button} value={kind}
          onChange={e => choose(e.target.value as Kind)}>
          {Object.entries(formats).map(([k,v]) => <option value={k} key={k}>{v}</option>)}
        </select>}
        <button type="button" className={button} disabled={busy || (format !== "json" && !panels.length)}
          onClick={() => void run()}>导出工作台</button>
      </div>
    </div>
    <span className="text-muted">打开 CSV、TSV 或实验 JSON。{format === "json" ? "JSON 含输入与版本，分享前请脱敏。" :
      "导出工作台 JSON 可保存数据、参数和版本。"}</span>
    {busy && <span role="status">正在处理…</span>}
    {notice && <span role="status">{notice}</span>}
    {error && <span role="alert" className="text-danger-fg">{error}</span>}
  </div>;
}

import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { button, row } from "../Controls";
import type { Data } from "../types";
import { centerOn, segmentLimit, type Frame, type Interval, type Job, type Reply, type Sample } from "./protocol";
import { openTrace } from "./runner";
import { TracePlot } from "./TracePlot";

type Props = { accept: (data: Data, source: string) => void };

function download(blob: Blob) {
  const link = document.createElement("a");
  link.download = "trace-selection.csv";
  link.href = URL.createObjectURL(blob);
  try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(link.href), 30000); }
}

function Navigator({ frame, point, busy, send }: {
  frame: Frame; point: Sample; busy: boolean; send: (job: Job) => void;
}) {
  const { start, end, total, columns, source, group, points, max, min } = frame;
  const count = end - start + 1;
  const range = { start, end };
  function zoom(bounds: Interval, focus?: number) {
    send({ kind: "zoom", ...bounds, focus });
  }
  function pan(direction: number) {
    const from = Math.min(total - count, Math.max(0, start + direction * Math.ceil(count / 2)));
    zoom({ start: from, end: from + count - 1 }, point.i + from - start);
  }
  const inspect = (index: number) => send({ kind: "inspect", index });
  return <>
    <div className={row}>
      <span className="text-muted wrap-anywhere">{source}</span>
      <strong className="tabular-nums" data-trace-count="">总计 {total.toLocaleString("zh-CN")} 点 · 当前 {count.toLocaleString("zh-CN")} 点</strong>
    </div>
    <TracePlot key={start + ":" + end} frame={frame} point={point} blocked={busy} zoom={zoom} inspect={inspect} />
    <div className={row + " text-muted"}>
      <span>{group > 1 ? "每 " + group + " 点保留最小与最大值 · 绘制 " + points.length + " 点" : "当前逐点绘制"}</span>
      <span>横拖框选放大 · 轻点读数</span>
    </div>
    <output data-trace-reading="" className="rounded-lg bg-accent-soft px-3 py-2 text-accent-strong tabular-nums wrap-anywhere">
      第 {point.i + 1} 点 · {columns[0]} = {point.x} · {columns[1]} = {point.y}
    </output>
    <input type="range" min={start + 1} max={end + 1} value={point.i + 1} step={1}
      disabled={busy || count === 1} aria-label="采样游标" className="oc-iui-range min-w-0 max-md:min-h-11"
      style={{ "--pct": 100 * (point.i - start) / Math.max(1, count - 1) + "%" } as CSSProperties}
      onChange={e => inspect(e.currentTarget.valueAsNumber - 1)} />
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className={button} disabled={busy || !start} onClick={() => pan(-1)}>左移</button>
      <button type="button" className={button} disabled={busy || end + 1 >= total} onClick={() => pan(1)}>右移</button>
      <button type="button" className={button} disabled={busy || count <= 2}
        onClick={() => zoom(centerOn(total, point.i, Math.max(2, count / 4)), point.i)}>放大游标处</button>
      <button type="button" className={button} disabled={busy}
        onClick={() => zoom(centerOn(total, max.i, Math.min(count, segmentLimit)), max.i)}>定位峰值</button>
      <button type="button" className={button} disabled={busy} onClick={() => zoom({ start: 0, end: total - 1 })}>还原范围</button>
    </div>
    <span className="text-muted tabular-nums wrap-anywhere">区间最小 {min.y}（第 {min.i + 1} 点） · 最大 {max.y}（第 {max.i + 1} 点）</span>
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className={button} disabled={busy} onClick={() => send({ kind: "csv", ...range })}>选段 CSV</button>
      <button type="button" className={button} disabled={busy || count > segmentLimit}
        onClick={() => send({ kind: "accept", ...range })}>送回分析</button>
      <span className="text-muted">按原始数值导出；区间不超过 4096 点可送回分析。</span>
    </div>
  </>;
}

export function Traces({ accept }: Props) {
  const picker = useRef<HTMLInputElement>(null);
  const listener = useRef(accept);
  const owner = useRef<ReturnType<typeof openTrace> | null>(null);
  const [frame, setFrame] = useState<Frame>();
  const [point, setPoint] = useState<Sample>();
  const [busy, pending] = useState(false);
  const [info, notify] = useState("");
  const [error, warn] = useState("");
  const release = useCallback(() => {
    owner.current?.dispose();
    owner.current = null;
    setFrame(undefined); setPoint(undefined);
    pending(false); notify(""); warn("");
  }, []);
  useLayoutEffect(() => { listener.current = accept; }, [accept]);
  useLayoutEffect(() => {
    window.addEventListener("pagehide", release);
    return () => {
      window.removeEventListener("pagehide", release);
      owner.current?.dispose();
      owner.current = null;
    };
  }, [release]);

  function deliver(reply: Reply) {
    if (reply.kind === "progress") { notify("正在读取 " + reply.percent + "%"); return; }
    if (reply.kind === "sample") { setPoint(reply.point); return; }
    pending(false); notify("");
    if (reply.kind === "error") { warn(reply.message); return; }
    if (reply.kind === "frame") { setFrame(reply.frame); setPoint(reply.frame.cursor); return; }
    try {
      if (reply.kind === "csv") { download(reply.blob); notify("已生成原始选段 CSV"); }
      else listener.current(reply.data, reply.source);
    } catch (e) {
      warn(e instanceof Error && /[\u4e00-\u9fff]/.test(e.message) ? e.message.slice(0, 140) : "选段处理失败，请重试");
    }
  }
  function send(job: Job) {
    if (busy) return;
    try {
      owner.current ??= openTrace(deliver, reason => { release(); warn(reason); });
      if (job.kind !== "inspect") {
        pending(true); warn("");
        notify(job.kind === "load" ? "正在准备采样数据…" : "");
      }
      owner.current.send(job);
    } catch (e) {
      pending(false); notify("");
      warn(e instanceof Error ? e.message : "无法启动大表计算");
    }
  }
  return <section data-science-traces="" aria-label="大表探索" data-total={frame?.total ?? 0}
    data-count={frame ? frame.end - frame.start + 1 : 0} aria-busy={busy}
    className="grid min-w-0 grid-cols-1 gap-2 text-meta">
    <div className="flex flex-wrap items-center gap-2">
      <input hidden ref={picker} type="file" accept=".csv,.tsv" aria-label="选择大表 CSV" onChange={e => {
        const file = e.currentTarget.files?.[0];
        e.currentTarget.value = "";
        if (file) send({ kind: "load", file });
      }} />
      <button type="button" className={button} disabled={busy} onClick={() => picker.current?.click()}>导入大表</button>
      <button type="button" className={button} disabled={busy} onClick={() => send({ kind: "load" })}>百万点示例</button>
      {(frame || busy || error) && <button type="button" className={button} onClick={release}>释放数据</button>}
    </div>
    <span className="text-muted">本机读取 UTF-8 CSV / TSV，首行两个列名，最多 100 万行、64 MiB。按行号绘制第二列，不上传。</span>
    {error && <span role="alert" className="text-danger-fg">{error}</span>}
    {info && <span role="status" className="text-muted">{info}</span>}
    {frame && point && <Navigator frame={frame} point={point} busy={busy} send={send} />}
  </section>;
}

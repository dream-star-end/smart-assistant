import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { button, row } from "../Controls";
import { csvText } from "../csv";
import { save } from "../export";
import type { Data, Mode } from "../types";
import { buildField, fieldTable } from "./fieldData";
import { useGesture } from "./gesture";
import { fmt, height, width } from "./projection";
import { geometry, models, scales, gpuDefaults, type GPUSettings } from "./settings";
import { useFieldStage } from "./stage";

type Props = { data: Data; mode: Mode; settings: GPUSettings; change: (s: GPUSettings) => void };
const backendName = { webgl: "WebGL", canvas: "Canvas", error: "绘制失败", idle: "待显示" };
const gridStyle = { gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,156px),1fr))" };

function Knob({ title, min, max, step = 1, unit, value, update }: {
  title:string; min:number; max:number; step?:number; unit:string; value:number; update:(n:number)=>void;
}) {
  return <label className="grid min-w-0 grid-cols-1 gap-1 text-meta">
    <span className={row}><span>{title}</span><span className="text-accent-strong tabular-nums">{value}{unit}</span></span>
    <input type="range" aria-label={title} aria-valuetext={value+unit} className="oc-iui-range min-w-0 max-md:min-h-11"
      value={value} step={step} min={min} max={max} onChange={e => update(e.currentTarget.valueAsNumber)}
      style={{ "--pct": 100 * (value-min)/(max-min) + "%" } as CSSProperties} />
  </label>;
}

export function Field({ data, mode, settings: s, change }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const token = useRef(0);
  const [issue,report] = useState("");
  useLayoutEffect(() => () => { token.current++; },[data,mode,s.model]);
  const { model, shape, clip, slice, scale, angle, height:probe, cycle } = s;
  const result = useMemo(() => {
    try {
      const state = { ...gpuDefaults, model, shape, clip, slice, scale, angle, height:probe, cycle };
      const table = fieldTable(data,state);
      return { scene:buildField(table,mode,state), count:table.rows.length };
    } catch (e) {
      return { problem:e instanceof Error ? e.message : "请检查输入数据" };
    }
  },[data,mode,model,shape,clip,slice,scale,angle,probe,cycle]);
  const scene = result.scene;
  const { backend, reduced, playing, play, allow } = useFieldStage(canvas,scene,s,change);
  const gestures = useGesture(s,change);
  const update = (patch: Partial<GPUSettings>) => {
    if (patch.model || patch.cycle!==undefined || patch.shape) play(false);
    report(""); change({ ...s, ...patch });
  };

  function png() {
    const node = canvas.current;
    if (!node || node.width <= 1 || backend === "idle" || backend === "error") return;
    play(false);
    const request = ++token.current;
    try {
      node.toBlob(blob => {
        if (request !== token.current || canvas.current!==node) return;
        try {
          if (blob) { save(blob,"png"); report(""); }
          else report("设备未生成 PNG，请重试");
        } catch { report("图片保存失败，请重试"); }
      },"image/png");
    } catch { report("无法生成 PNG，请重试"); }
  }
  function csv() {
    if (!scene) return;
    play(false);
    try { save(new Blob([csvText(scene.slice)], { type:"text/csv;charset=utf-8" }),"csv"); report(""); }
    catch { report("截面数据保存失败，请重试"); }
  }
  const values = scene?.slice.rows.map(r=>r[2]??r[0]) ?? [];
  return <section data-science-field="" data-model={model} data-backend={backend}
    data-yaw={s.yaw} data-pitch={s.pitch} data-phase={cycle} data-playing={playing}
    className="grid min-w-0 grid-cols-1 gap-3 text-meta">
    <div className={row}>
      <div className="flex flex-wrap items-center gap-2">
        <select className={button} aria-label="场景来源" value={model}
          onChange={e => update({ model:e.currentTarget.value as GPUSettings["model"], shape:"auto" })}>
          {Object.entries(models).map(([k,v])=><option key={k} value={k}>{v}</option>)}
        </select>
        <select className={button} aria-label="几何类型" value={shape}
          onChange={e => update({shape:e.currentTarget.value as GPUSettings["shape"]})}>
          {Object.entries(geometry).map(([k,v])=><option key={k} value={k}
            disabled={(k==="vector" && (model!=="input" || data.columns.length!==6 || data.rows.length>256)) ||
              (k==="surface" && model==="input" && data.columns.length!==3)}>{v}</option>)}
        </select>
      </div>
      <span className="text-muted">{backendName[backend]}{result.count ? " · " + result.count + " 点" : ""}</span>
    </div>
    {result.problem && <span role="alert">{result.problem}。请改用点云或匹配输入。</span>}
    {scene && <>
      <canvas data-field-canvas="" ref={canvas} tabIndex={0} width="1" height="1" {...gestures}
        aria-label={models[model] + "，拖动或用方向键旋转"} className="block w-full min-w-0 rounded-lg border border-border focus-visible:ring-2 focus-visible:ring-ring"
        style={{ aspectRatio: width+"/"+height, cursor:"grab",touchAction:"pan-y",userSelect:"none" }} />
      {backend==="error" && <span role="alert">设备当前无法绘制画布，可导出截面数据。</span>}
      <div className={row}>
        <select className={button} aria-label="色阶" value={s.scale}
          onChange={e => update({ scale:e.currentTarget.value as GPUSettings["scale"] })}>
          {Object.entries(scales).map(([k,v])=><option key={k} value={k}>{v}</option>)}
        </select>
        <label className="flex min-h-11 cursor-pointer items-center gap-2">
          <input type="checkbox" checked={s.clip} onChange={e => update({ clip:e.currentTarget.checked })} />
          剖切 · 只看 Y ≤ 截面
        </label>
      </div>
      <div className="grid min-w-0 gap-3" style={gridStyle}>
        <Knob title="截面位置" min={0} max={100} unit="%" value={slice} update={n=>update({slice:n})} />
        <Knob title="场景缩放" min={60} max={250} step={5} unit="%" value={Math.round(s.zoom*100)} update={n=>update({zoom:n/100})} />
        <Knob title="不透明度" min={10} max={100} step={5} unit="%" value={Math.round(s.opacity*100)} update={n=>update({opacity:n/100})} />
      </div>
      <div data-slice="" className="rounded-lg bg-accent-soft px-3 py-2 text-accent-strong tabular-nums wrap-anywhere">
        Y = {fmt(scene.cut)} · {values.length} 点 · {scene.slice.columns[2] ?? scene.slice.columns[0]}：
        {fmt(Math.min(...values))} 至 {fmt(Math.max(...values))}
      </div>
    </>}
    {model==="wave" && <>
      <div className="grid min-w-0 gap-3" style={gridStyle}>
        <Knob title="波源交角" min={0} max={180} unit="°" value={angle} update={n=>update({angle:n})} />
        <Knob title="波场相位" min={0} max={360} unit="°" value={cycle} update={n=>update({cycle:n})} />
      </div>
      <div className={row}>
        <button className={button} type="button" disabled={!allow} onClick={()=>play(!playing)}>
          {playing ? "暂停波场" : "播放波场"}
        </button>
        <span className="text-muted">{reduced ? "已减少动态效果，可手动调整相位" : "演示速度，每周期约 4 秒"}</span>
      </div>
      <span className="text-muted">理论模型，未使用输入数据。两列对称平面波，λ = 1 m；位移为 cos(2πx cos(θ/2) − φ) cos(2πy sin(θ/2))，θ 为交角，φ 为相位。</span>
    </>}
    {model==="dipole" && <>
      <Knob title="测量高度" min={0.1} max={2} step={0.05} unit=" m" value={probe} update={n=>update({height:n})} />
      <span className="text-muted">真空理论电势，未使用输入数据。±1 nC 电荷分别位于 x = ±0.6 m，y = z = 0。V = kq(1/r₊ − 1/r₋)，以无穷远为零点。</span>
    </>}
    {model==="input" && <span className="text-muted">首三列为坐标，只有两列时 Z = 0。向量以起点归入截面，连线按原行序。橙色为实际采样 Y 层，位置按层序选择，不做插值。</span>}
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className={button} disabled={!scene || backend==="idle" || backend==="error"} onClick={png}>导出视图 PNG</button>
      <button type="button" className={button} disabled={!scene} onClick={csv}>导出截面 CSV</button>
      <button type="button" className={button} onClick={()=>update(gpuDefaults)}>重置场景</button>
    </div>
    {issue && <span role="alert">{issue}</span>}
  </section>;
}

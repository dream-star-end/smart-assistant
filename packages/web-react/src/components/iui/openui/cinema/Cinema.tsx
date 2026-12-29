import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Maximize, Minimize, Pause, Play, RotateCcw, Waves } from "lucide-react";
import type { Theme } from "./effects";
import { type Film, parseFilm, theme } from "./layers";
import { Immersion } from "./Immersion";
import { useReduced, useStage } from "./stage";
import { useCamera } from "./view";

type Props = {
  title: string; layers: unknown; palette?: Theme; note?: string;
  duration?: number; initialTime?: number; onTime?: (value: number) => void;
};
const button = "inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-meta font-medium hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50";
const line = "flex flex-wrap items-center justify-between gap-2";

function Knob({ name, min, max, step, value, unit, change }: {
  name: string; min: number; max: number; step: number; value: number; unit: string;
  change: (n: number) => void;
}) {
  return (
    <label className="flex min-w-0 items-center gap-2 text-meta" style={{ flex: "1 1 230px" }}>
      <span className="shrink-0 text-muted">{name}</span>
      <input type="range" className="oc-iui-range min-w-0 flex-1 max-md:min-h-11"
        aria-label={name} value={value} min={min} max={max} step={step}
        style={{ "--pct": 100 * (value - min) / (max - min) + "%" } as CSSProperties}
        onChange={e => change(e.currentTarget.valueAsNumber)} />
      <span className="min-w-11 text-accent-strong tabular-nums">{Number(value.toFixed(1))}{unit}</span>
    </label>
  );
}

function Player({ film, title, palette = "ember", note, duration = 60, initialTime = 0, onTime }: Props & { film: Film }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [full, expand] = useState(false);
  const [tools, reveal] = useState(false);
  const focus = full && !tools;
  const exit = useCallback(() => { expand(false); reveal(false); }, []);
  const [playing, play] = useState(false);
  const [time, seek] = useState(initialTime);
  const [rate, speed] = useState(1);
  const [tint, select] = useState(palette);
  const [pulse, flash] = useState(-1);
  const controls = useCamera(full);
  const pause = useCallback(() => { play(false); flash(-1); }, []);
  const reduced = useReduced(pause);
  const { camera, preview } = controls;
  const { failed, visible } = useStage(canvas, film, { ...camera, preview, palette: tint, time, pulse, reduced }, full, pause);
  const bursting = pulse >= 0;
  useLayoutEffect(() => { onTime?.(time); }, [onTime, time]);
  useLayoutEffect(() => {
    if (time >= duration) play(false);
  }, [time, duration]);
  useLayoutEffect(() => {
    if ((!playing && !bursting) || reduced || failed) return;
    let raf = 0, last = performance.now();
    function advance(now: number) {
      if (document.hidden) { pause(); return; }
      if (now - last >= 32) {
        const dt = Math.min(0.15, (now - last) / 1000);
        last = now;
        if (playing) seek(t => Math.min(duration, t + dt * rate));
        if (bursting) flash(t => t < 0 || t + dt >= 3.4 ? -1 : t + dt);
      }
      raf = requestAnimationFrame(advance);
    }
    raf = requestAnimationFrame(advance);
    return () => cancelAnimationFrame(raf);
  }, [playing, bursting, rate, duration, failed, reduced, pause]);
  function reset() {
    pause(); seek(0); speed(1); controls.reset(); select(palette);
  }
  return (
    <Immersion title={title} open={full} close={exit}>
      <section data-oui-cinema="" data-playing={playing} data-immersive={full} data-incline={camera.incline}
        data-roll={camera.roll} data-burst={bursting} className="grid min-w-0 grid-cols-1 gap-2"
        style={focus ? { height: "100%", position: "relative", gridTemplateRows: "minmax(0,1fr)" } : full ? { height: "100%", gridTemplateRows: "auto minmax(152px,1fr) auto",
          padding: "max(10px, env(safe-area-inset-top)) 12px max(10px, env(safe-area-inset-bottom))" } : undefined}>
        <div className={line} style={focus ? {
          position: "absolute", top: "max(12px, env(safe-area-inset-top))",
          right: "max(12px, env(safe-area-inset-right))",
        } : undefined}>
          {!focus && <strong className="min-w-0 flex-1 truncate text-section font-semibold">{title}</strong>}
          {full && <button type="button" className={button} aria-expanded={tools}
            onClick={() => reveal(!tools)}>{tools ? "收起控制" : "显示控制"}</button>}
          <button type="button" className={button} onClick={full ? exit : () => expand(true)}>
            {full ? <Minimize size={16} aria-hidden /> : <Maximize size={16} aria-hidden />}
            {full ? "退出沉浸" : "沉浸全屏"}
          </button>
        </div>
        <canvas ref={canvas} width={960} height={540} aria-label={title + "，拖动或用方向键改变视角"} tabIndex={0}
          className="block w-full min-w-0 cursor-grab select-none rounded-xl focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
          style={{ height: full ? "100%" : "auto", minHeight: 0, borderRadius: focus ? 0 : undefined, aspectRatio: full ? "auto" : "16/9", touchAction: full ? "none" : "pan-y" }}
          {...controls.gestures} />
        <div className="grid min-w-0 grid-cols-1 gap-2" style={focus && !failed ? { display: "none" } : undefined}>
          {failed && <span data-cinema-fallback="" className="text-meta text-muted">当前环境无法绘制光影，请参考正文。</span>}
          <div className={line}>
            <div className="flex flex-wrap items-center gap-1">
              <button type="button" className={button} disabled={reduced || failed} onClick={() => {
                if (!visible.current) { canvas.current?.focus(); return; }
                if (!playing && time >= duration) seek(0);
                play(!playing);
              }}>
                {playing ? <Pause size={16} aria-hidden /> : <Play size={16} aria-hidden />}
                {playing ? "暂停" : time >= duration ? "重播" : "播放"}
              </button>
              {film.pulse && <button type="button" className={button} disabled={reduced || failed}
                onClick={() => visible.current ? flash(0) : canvas.current?.focus()}><Waves size={16} aria-hidden />脉冲</button>}
              <button type="button" aria-label="复位" title="复位" className={button} onClick={reset}>
                <RotateCcw size={16} aria-hidden />
              </button>
            </div>
            {(film.disk || film.pulse || film.layers[0].kind === "sky") && (
              <select className={button} aria-label="色谱" value={tint}
                onChange={e => { if (theme(e.target.value)) select(e.target.value); }}>
                <option value="ember">熔金</option><option value="ice">冰蓝</option><option value="violet">紫焰</option>
              </select>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-4">
            {film.disk && <Knob name="透镜强度" value={camera.lens} unit="%" min={0} max={120} step={1} change={controls.lens} />}
            <Knob name="时间倍率" value={rate} unit="×" min={0.1} max={3} step={0.1} change={speed} />
          </div>
          <Knob name="播放进度" value={time} unit="s" min={0} max={duration} step={0.01}
            change={v => { pause(); seek(v); }} />
          <div className={line + " text-meta text-muted"}>
            <span>{reduced ? "已减少动态效果，可手动定位" : full ? "拖动调整视角" : "横拖旋转 · 全屏可上下调整俯角"}</span>
            <span className="tabular-nums">俯角 {camera.incline}° · 倾斜 {camera.roll}°</span>
          </div>
          {!full && note && <span className="text-meta text-muted wrap-anywhere">{note}</span>}
        </div>
      </section>
    </Immersion>
  );
}

export function Cinema(props: Props) {
  const film = parseFilm(props.layers, !!props.onTime);
  if (!film || (props.palette !== undefined && !theme(props.palette))) {
    return <div data-cinema-fallback="" className="text-meta text-muted">光影图层无效或超出预算，可尝试刷新或让助手重新生成。</div>;
  }
  return <Player {...props} film={film} />;
}

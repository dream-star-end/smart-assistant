import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { Minus, Plus } from "lucide-react";
import { Spatial } from "./Spatial";
import { text } from "./Visuals";

type Camera = { yaw: number; pitch: number };
type Orbit = Camera & {
  x: number; y: number; pointer: number; width: number; frame?: number;
  node: HTMLDivElement; next?: Camera;
};

const normalize = (a: number) => ((Math.round(a) % 360) + 360) % 360;
const tilt = (n: number) => Math.max(-75, Math.min(75, Math.round(n)));
const button = "inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-md border border-border bg-surface px-2 text-meta hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50";
function release(drag: Orbit) {
  if (drag.frame !== undefined) cancelAnimationFrame(drag.frame);
  if (drag.node.hasPointerCapture(drag.pointer)) drag.node.releasePointerCapture(drag.pointer);
}

export function Scene3D({ yaw, pitch, title, shapes, note, change }: Camera & {
  title: string; shapes: unknown[]; note?: string; change: (yaw: number, pitch: number) => void;
}) {
  const hint = useId();
  const orbit = useRef<Orbit | null>(null);
  const [scale, setScale] = useState(10);
  const [dragging, setDragging] = useState(false);
  useLayoutEffect(() => () => {
    const drag = orbit.current;
    orbit.current = null;
    if (drag) release(drag);
  }, []);
  const finish = (event: PointerEvent<HTMLDivElement>, commit: boolean) => {
    const drag = orbit.current;
    if (!drag || drag.pointer !== event.pointerId) return;
    orbit.current = null;
    release(drag);
    setDragging(false);
    if (commit && drag.next) change(drag.next.yaw, drag.next.pitch);
  };
  if (!Number.isFinite(yaw) || !Number.isFinite(pitch) || Math.abs(pitch) > 75) {
    return <div className="text-meta text-muted">请将俯仰角设在 −75° 到 75° 之间。</div>;
  }
  return (
    <div className="grid min-w-0 grid-cols-1 gap-2" data-oui-camera="" data-yaw={yaw} data-pitch={pitch} data-zoom={scale / 10}>
      <div role="group" aria-label={(text(title) || "三维场景") + "视角"} tabIndex={0}
        aria-describedby={hint} className={"min-w-0 rounded-xl focus-visible:ring-2 focus-visible:ring-ring [&_svg]:touch-pan-y " +
          (dragging ? "cursor-grabbing" : "[&_svg]:cursor-grab")}
        onKeyDown={event => {
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          const step = event.shiftKey ? 15 : 5;
          switch (event.key) {
            case "ArrowLeft": change(normalize(yaw - step), pitch); break;
            case "ArrowRight": change(normalize(yaw + step), pitch); break;
            case "ArrowDown": change(yaw, tilt(pitch - step)); break;
            case "ArrowUp": change(yaw, tilt(pitch + step)); break;
            case "Home": change(0, 0); setScale(10); break;
            default: return;
          }
          event.preventDefault();
        }}
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0 || orbit.current || !(event.target instanceof Element)) return;
          const svg = event.target.closest("[data-oui-viewport]");
          if (!svg) return;
          const width = svg.getBoundingClientRect().width;
          if (!width) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          orbit.current = {
            pointer: event.pointerId, node: event.currentTarget, x: event.clientX, y: event.clientY, yaw, pitch, width,
          };
          setDragging(true);
        }}
        onPointerMove={event => {
          const drag = orbit.current;
          if (!drag || drag.pointer !== event.pointerId) return;
          drag.next = {
            yaw: normalize(drag.yaw + (event.clientX - drag.x) * 240 / drag.width),
            pitch: tilt(drag.pitch - (event.clientY - drag.y) * 160 / drag.width),
          };
          if (drag.frame !== undefined) return;
          drag.frame = requestAnimationFrame(() => {
            drag.frame = undefined;
            if (orbit.current === drag && drag.next) {
              change(drag.next.yaw, drag.next.pitch);
              drag.next = undefined;
            }
          });
        }}
        onPointerUp={event => finish(event, true)}
        onPointerCancel={event => finish(event, false)}
        onLostPointerCapture={event => finish(event, false)}>
        <Spatial {...{ title, shapes, note, yaw, pitch }} zoom={scale / 10} />
      </div>
      <div id={hint} className="flex flex-wrap items-center justify-between gap-1 text-meta text-muted">
        <span>拖动旋转 · 方向键微调</span>
        <span className="tabular-nums">方位 {Math.round(yaw)}° · 俯仰 {Math.round(pitch)}°</span>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap gap-1">
          <button type="button" className={button} onClick={() => change(0, 0)}>正视</button>
          <button type="button" className={button} onClick={() => change(90, 0)}>侧视</button>
          <button type="button" className={button} onClick={() => { change(45, 35); setScale(10); }}>斜视</button>
        </div>
        <div className="flex items-center gap-1">
          <button type="button" aria-label="缩小" className={button} disabled={scale <= 7}
            onClick={() => setScale(scale - 1)}><Minus size={16} aria-hidden /></button>
          <span className="min-w-11 text-center text-meta tabular-nums">{scale * 10}%</span>
          <button type="button" aria-label="放大" className={button} disabled={scale >= 14}
            onClick={() => setScale(scale + 1)}><Plus size={16} aria-hidden /></button>
        </div>
      </div>
      <label className="flex min-w-0 items-center gap-3 text-meta">
        <span className="shrink-0">俯仰角</span>
        <input type="range" className="oc-iui-range min-w-0 flex-1" min={-75} max={75} step={1}
          value={pitch} aria-valuetext={Math.round(pitch) + "°"} onChange={e => change(yaw, e.currentTarget.valueAsNumber)}
          style={{ "--pct": (pitch + 75) / 1.5 + "%" } as CSSProperties} />
      </label>
    </div>
  );
}

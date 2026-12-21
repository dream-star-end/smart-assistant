import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { Minus, Plus } from "lucide-react";
import { parseFrame, type Camera, type LabMode, type Mark, type Painter } from "./paintFrame";
import { installPainter, type Backend } from "./paintSession";

const initial = { yaw: 30, pitch: 32, zoom: 1 };
const yaw = (value: number) => ((Math.round(value) % 360) + 360) % 360;
const pitch = (value: number) => Math.max(-85, Math.min(85, Math.round(value)));
const button = "inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-md border border-border bg-surface px-2 text-meta hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50";

type Drag = { id: number; x: number; y: number; width: number; start: Camera; frame?: number; next?: Camera };
type Pointer = PointerEvent<HTMLDivElement>;

function Surface({ marks, mode, title }: { marks: Mark[]; mode: LabMode; title: string }) {
  const host = useRef<HTMLDivElement>(null);
  const painter = useRef<Painter | null>(null);
  const drag = useRef<Drag | null>(null);
  const [backend, setBackend] = useState<Backend>("loading");
  const [view, setView] = useState(initial);
  const spatial = mode === "three";

  useLayoutEffect(() => {
    const node = host.current!;
    const session = installPainter(node, mode, setBackend);
    painter.current = session;
    return () => {
      painter.current = null;
      const d = drag.current;
      drag.current = null;
      if (d?.frame !== undefined) cancelAnimationFrame(d.frame);
      if (d && node.hasPointerCapture(d.id)) node.releasePointerCapture(d.id);
      session.dispose();
    };
  }, [mode]);
  useLayoutEffect(() => { painter.current?.draw(marks, view); }, [marks, view]);

  function move(e: Pointer) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    d.next = {
      yaw: yaw(d.start.yaw + (e.clientX - d.x) * 240 / d.width),
      pitch: pitch(d.start.pitch - (e.clientY - d.y) * 160 / d.width),
      zoom: d.start.zoom,
    };
    if (e.type === "pointerup" || d.frame !== undefined) return;
    d.frame = requestAnimationFrame(() => {
      d.frame = undefined;
      if (d === drag.current && d.next) setView(d.next);
    });
  }

  function finish(e: Pointer) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    if (e.type === "pointerup") {
      move(e);
      if (d.next) setView(d.next);
    }
    drag.current = null;
    if (d.frame !== undefined) cancelAnimationFrame(d.frame);
    if (e.currentTarget.hasPointerCapture(d.id)) e.currentTarget.releasePointerCapture(d.id);
  }

  return (
    <div className="grid min-w-0 grid-cols-1 gap-1">
      <div ref={host} role={spatial ? "group" : "img"} aria-label={title + (spatial ? "，拖动或用方向键旋转" : "")}
        data-lab-surface={backend} data-yaw={view.yaw} data-pitch={view.pitch} data-zoom={view.zoom}
        className={"aspect-[8/5] w-full overflow-hidden rounded-xl bg-surface focus-visible:ring-2 focus-visible:ring-ring" +
          (spatial ? " touch-pan-y cursor-grab select-none active:cursor-grabbing" : "")}
        tabIndex={spatial ? 0 : undefined}
        onPointerDown={e => {
          if (!spatial || drag.current || !e.isPrimary || e.button !== 0) return;
          const width = e.currentTarget.getBoundingClientRect().width;
          if (!width) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, width, start: view };
        }}
        onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
        onKeyDown={e => {
          if (!spatial || e.altKey || e.metaKey || e.ctrlKey) return;
          switch (e.key) {
            case "ArrowRight": setView({ ...view, yaw: yaw(view.yaw + 5) }); break;
            case "ArrowLeft": setView({ ...view, yaw: yaw(view.yaw - 5) }); break;
            case "ArrowUp": setView({ ...view, pitch: pitch(view.pitch + 5) }); break;
            case "ArrowDown": setView({ ...view, pitch: pitch(view.pitch - 5) }); break;
            case "Home": setView(initial); break;
            default: return;
          }
          e.preventDefault();
        }} />
      {backend === "error" ? <div className="text-meta text-muted" data-lab-error="">当前浏览器无法绘图，请参考正文。</div> :
        spatial && (
          <div className="flex flex-wrap items-center justify-between gap-1 text-meta text-muted">
            <span>{backend === "projection" ? "简化投影 · 拖动旋转" :
              backend === "loading" ? "正在加载三维视图" : "拖动旋转 · 方向键微调"}</span>
            <div className="flex items-center gap-1">
              <button type="button" className={button} onClick={() => setView(initial)}>视角复位</button>
              <button type="button" className={button} aria-label="缩小视图" disabled={view.zoom <= 0.6}
                onClick={() => setView({ ...view, zoom: (Math.round(view.zoom * 10) - 1) / 10 })}>
                <Minus size={16} aria-hidden />
              </button>
              <span className="min-w-11 text-center tabular-nums">{Math.round(view.zoom * 100)}%</span>
              <button type="button" className={button} aria-label="放大视图" disabled={view.zoom >= 2}
                onClick={() => setView({ ...view, zoom: (Math.round(view.zoom * 10) + 1) / 10 })}>
                <Plus size={16} aria-hidden />
              </button>
            </div>
          </div>
        )}
    </div>
  );
}

export function LabSurface({ mode, frame, title }: { mode: LabMode; frame: unknown; title: string }) {
  const marks = parseFrame(mode, frame);
  if (!marks) return <div className="text-meta text-muted" data-lab-error="">图元无效或超出绘制范围，请检查颜色、坐标和数量。</div>;
  return <Surface key={mode} mode={mode} marks={marks} title={title} />;
}

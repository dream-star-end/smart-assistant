import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { Diagram } from "./Diagram";

type Point = { x: number; y: number };
type Control = Point & { change: (x: number, y: number) => void };
type Drag = {
  id: number; node: HTMLButtonElement; offset: Point; origin: Point;
  frame?: number; next?: Point;
};
type Pointer = PointerEvent<HTMLButtonElement>;
const bound = (n: number, max: number) => Math.max(16, Math.min(max, Math.round(n)));

// The SVG is centered inside the card and capped independently of its width.
// Invert viewBox="0 0 320 200" with xMidYMid meet, in CSS pixels, not device pixels.
function canvasPoint(event: Pointer): Point | null {
  const box = event.currentTarget.previousElementSibling?.getBoundingClientRect();
  if (!box?.width || !box.height) return null;
  const scale = Math.min(box.width / 320, box.height / 200);
  return {
    x: 160 + (event.clientX - box.left - box.width / 2) / scale,
    y: 100 + (event.clientY - box.top - box.height / 2) / scale,
  };
}

function release(drag: Drag) {
  if (drag.frame !== undefined) cancelAnimationFrame(drag.frame);
  if (drag.node.hasPointerCapture(drag.id)) drag.node.releasePointerCapture(drag.id);
}

function Handle({ x, y, change, title, hint, expanded, toggle }: Control & {
  title: string; hint: string; expanded: boolean; toggle: () => void;
}) {
  const active = useRef<Drag | null>(null);
  const moved = useRef(false);
  const latest = useRef(change);
  useLayoutEffect(() => { latest.current = change; }, [change]);
  useLayoutEffect(() => () => {
    const drag = active.current;
    active.current = null;
    if (drag) release(drag);
  }, []);

  function start(event: Pointer) {
    if (event.button !== 0 || !event.isPrimary || active.current) return;
    const point = canvasPoint(event);
    if (!point) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    moved.current = false;
    // Preserve the grab offset even on the transparent rim of the touch target.
    active.current = {
      id: event.pointerId, node: event.currentTarget, offset: { x: x - point.x, y: y - point.y },
      origin: { x: event.clientX, y: event.clientY },
    };
  }

  function move(event: Pointer) {
    const drag = active.current;
    if (!drag || drag.id !== event.pointerId) return;
    if (!moved.current && Math.hypot(event.clientX - drag.origin.x, event.clientY - drag.origin.y) < 3) return;
    const point = canvasPoint(event);
    if (!point) return;
    moved.current = true;
    drag.next = { x: bound(point.x + drag.offset.x, 304), y: bound(point.y + drag.offset.y, 184) };
    if (event.type === "pointerup" || drag.frame !== undefined) return;
    drag.frame = requestAnimationFrame(() => {
      if (active.current !== drag || !drag.next) return;
      drag.frame = undefined;
      latest.current(drag.next.x, drag.next.y);
    });
  }

  function end(event: Pointer) {
    const drag = active.current;
    if (!drag || drag.id !== event.pointerId) return;
    const commit = event.type === "pointerup";
    if (commit) move(event);
    active.current = null;
    release(drag);
    if (commit && drag.next && (drag.next.x !== x || drag.next.y !== y)) change(drag.next.x, drag.next.y);
  }

  return (
    <button type="button" data-oui-drag-handle="" data-x={x} data-y={y}
      aria-label={title + "，移动控制点"} aria-describedby={hint} aria-expanded={expanded}
      className="group absolute grid size-11 -translate-x-1/2 -translate-y-1/2 touch-none cursor-grab place-items-center rounded-full select-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
      style={{ left: x / 320 * 100 + "%", top: y / 200 * 100 + "%" }}
      onPointerDown={start} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}
      onClick={event => { if (!moved.current || event.detail === 0) toggle(); }}
      onKeyDown={event => {
        if (event.altKey || event.ctrlKey || event.metaKey || active.current) return;
        const step = event.shiftKey ? 10 : 1;
        const dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
        const dy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0;
        if (!dx && !dy) return;
        event.preventDefault();
        change(bound(x + dx, 304), bound(y + dy, 184));
      }}>
      <span aria-hidden="true" className="grid size-6 place-items-center rounded-full border-2 border-accent-strong bg-surface shadow-sm ring-4 ring-accent/15 group-active:ring-accent/30">
        <span className="size-2.5 rounded-full bg-accent-strong" />
      </span>
    </button>
  );
}

export function DragDiagram({ x, y, title, marks, note, change }: Control & {
  title: string; marks: unknown[]; note?: string;
}) {
  const hint = useId();
  const [expanded, setExpanded] = useState(false);
  if (typeof title !== "string" || !Number.isInteger(x) || !Number.isInteger(y) || x < 16 || x > 304 || y < 16 || y > 184) {
    return <div className="text-meta text-muted" data-diagram-fallback="">控制点超出可拖动范围，请参考正文。</div>;
  }

  function axis(name: string, value: number, max: number, update: (next: number) => void) {
    return (
      <label className="grid min-w-0 grid-cols-[auto_1fr] items-center gap-3">
        <span>{name}</span>
        <input type="range" min={16} max={max} step={1} value={value} aria-label={name}
          className="oc-iui-range min-h-11 min-w-0" onChange={event => update(event.currentTarget.valueAsNumber)}
          style={{ "--pct": (value - 16) / (max - 16) * 100 + "%" } as CSSProperties} />
      </label>
    );
  }

  return <Diagram {...{ title, marks, note }} control={{
    x, y,
    handle: <Handle {...{ title, hint, x, y, change, expanded }} toggle={() => setExpanded(v => !v)} />,
    tools: (
      <div id={hint} className="text-meta text-muted">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <span>拖动圆点 · 点按微调<span className="sr-only">，方向键移动，按住 Shift 每次移动 10 格</span></span>
          <span className="font-medium text-accent-strong tabular-nums">X {x} · Y {y}</span>
        </div>
        {expanded && (
          <div role="group" aria-label="微调控制点" className="mt-1 grid grid-cols-1 gap-x-4 @[400px]:grid-cols-2">
            {axis("横坐标", x, 304, n => change(n, y))}
            {axis("纵坐标", y, 184, n => change(x, n))}
          </div>
        )}
      </div>
    ),
  }} />;
}

import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

const defaults = { incline: 13, roll: -10, lens: 100 };
type Aim = { x: number; y: number; incline: number; roll: number; id: number; node: HTMLCanvasElement };
type Drag = PointerEvent<HTMLCanvasElement>;
function clamp(n: number, low: number, high: number) {
  return Math.min(high, Math.max(low, Math.round(n)));
}
function release(drag: Aim) {
  if (drag.node.hasPointerCapture(drag.id)) drag.node.releasePointerCapture(drag.id);
}

export function useCamera(immersive: boolean) {
  const [camera, set] = useState(defaults);
  const [preview, setPreview] = useState(false);
  const active = useRef<Aim | null>(null);
  const timer = useRef(0);
  const clear = useCallback(() => {
    window.clearTimeout(timer.current);
    const drag = active.current;
    active.current = null;
    if (drag) release(drag);
  }, []);
  useLayoutEffect(() => {
    setPreview(false);
    return clear;
  }, [clear, immersive]);
  const delay = () => {
    window.clearTimeout(timer.current);
    setPreview(true);
    timer.current = window.setTimeout(() => setPreview(false), 145);
  };
  const turn = (incline: number, roll: number) => {
    const next = clamp(incline, 4, 42);
    if (next !== camera.incline) delay();
    set(old => ({ ...old, incline: next, roll: clamp(roll, -75, 75) }));
  };
  const start = (event: Drag) => {
    if (active.current || !event.isPrimary || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    active.current = { ...camera, x: event.clientX, y: event.clientY, id: event.pointerId, node: event.currentTarget };
  };
  const move = (event: Drag) => {
    const drag = active.current;
    if (!drag || event.pointerId !== drag.id) return;
    const box = drag.node.getBoundingClientRect();
    if (box.width && box.height) {
      turn(drag.incline + 58 * (drag.y - event.clientY) / box.height, drag.roll + 120 * (event.clientX - drag.x) / box.width);
    }
  };
  const end = (event: Drag) => {
    if (active.current?.id !== event.pointerId) return;
    if (event.type === "pointerup") move(event);
    clear(); setPreview(false);
  };
  const key = (e: KeyboardEvent<HTMLCanvasElement>) => {
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const { incline, roll } = camera;
    switch (e.key) {
      case "ArrowUp": turn(incline + 3, roll); break;
      case "ArrowDown": turn(incline - 3, roll); break;
      case "ArrowLeft": turn(incline, roll - 5); break;
      case "ArrowRight": turn(incline, roll + 5); break;
      case "Home": turn(defaults.incline, defaults.roll); break;
      default: return;
    }
    e.preventDefault();
  };
  return {
    camera, preview,
    lens: (lens: number) => { delay(); set(old => ({ ...old, lens })); },
    reset: () => { clear(); setPreview(false); set(defaults); },
    gestures: { onPointerDown: start, onPointerMove: move, onPointerUp: end, onPointerCancel: end,
      onLostPointerCapture: end, onKeyDown: key },
  };
}

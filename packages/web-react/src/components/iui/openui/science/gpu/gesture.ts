import { useLayoutEffect, useRef, type PointerEvent, type KeyboardEvent } from "react";
import type { GPUSettings } from "./settings";

type Drag = { x:number; y:number; width:number; pointer:number; yaw:number; pitch:number };
type Event = PointerEvent<HTMLCanvasElement>;

export function useGesture(s: GPUSettings, change: (settings: GPUSettings) => void) {
  const drag = useRef<Drag | null>(null);
  const frame = useRef(0);
  const latest = useRef({ s, change });
  useLayoutEffect(() => { latest.current = { s,change }; });
  useLayoutEffect(() => () => {
    cancelAnimationFrame(frame.current);
    drag.current = null;
  },[s.shape,s.model]);
  function turn(yaw:number, pitch:number) {
    const { s:current, change:update } = latest.current;
    update({ ...current, yaw:((Math.round(yaw)+180)%360+360)%360-180,
      pitch:Math.max(-80,Math.min(80,Math.round(pitch))) });
  }
  function start(e: Event) {
    if (!e.isPrimary || e.button!==0 || drag.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x:e.clientX,y:e.clientY,width:Math.max(1,e.currentTarget.clientWidth),
      pointer:e.pointerId,yaw:s.yaw,pitch:s.pitch };
  }
  function move(e: Event) {
    const d = drag.current;
    if (!d || d.pointer!==e.pointerId) return;
    const yaw = d.yaw+(e.clientX-d.x)*250/d.width, pitch = d.pitch+(d.y-e.clientY)*180/d.width;
    cancelAnimationFrame(frame.current);
    if (e.type==="pointerup") turn(yaw,pitch);
    else frame.current = requestAnimationFrame(()=>turn(yaw,pitch));
  }
  function end(e: Event) {
    if (e.pointerId!==drag.current?.pointer) return;
    cancelAnimationFrame(frame.current);
    if (e.type==="pointerup") move(e);
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  }
  function keys(e: KeyboardEvent<HTMLCanvasElement>) {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const x=e.key==="ArrowLeft"? -5 : e.key==="ArrowRight"?5:0;
    const y=e.key==="ArrowUp"? 5 : e.key==="ArrowDown"? -5:0;
    if (x || y) { turn(s.yaw+x,s.pitch+y); e.preventDefault(); }
  }
  return { onPointerDown:start, onPointerMove:move, onPointerCancel:end, onLostPointerCapture:end,
    onPointerUp:end, onKeyDown:keys };
}

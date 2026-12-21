import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { acquire } from "./webgl";
import { paint, width, height } from "./projection";
import type { FieldScene } from "./fieldData";
import type { GPUSettings } from "./settings";

type Backend = "idle" | "webgl" | "canvas" | "error";

export function useFieldStage(canvas: RefObject<HTMLCanvasElement | null>, scene: FieldScene | undefined,
  settings: GPUSettings, change: (s: GPUSettings) => void) {
  const [backend,setBackend] = useState<Backend>("idle");
  const [active,show] = useState(false);
  const [reduced,setReduced] = useState(() => globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false);
  const [playing,play] = useState(false);
  const current = useRef({ scene, settings, change });
  const repaint = useRef(() => {});
  const valid = !!scene;
  useLayoutEffect(() => {
    current.current = { scene, settings, change };
  });
  useLayoutEffect(() => {
    const node = canvas.current;
    if (!node || !valid) {
      show(false); setBackend("idle"); play(false);
      return;
    }
    let intersects = typeof IntersectionObserver !== "function";
    const sync = () => {
      const visible = intersects && !document.hidden;
      show(visible);
      if (!visible) play(false);
    };
    const observer = typeof IntersectionObserver === "function" ? new IntersectionObserver(entries => {
      intersects = !!entries[entries.length-1]?.isIntersecting;
      sync();
    }) : undefined;
    const hide = () => { show(false); play(false); };
    const media = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
    const motion = () => { setReduced(!!media?.matches); if (media?.matches) play(false); };
    observer?.observe(node);
    media?.addEventListener?.("change",motion);
    document.addEventListener("visibilitychange",sync);
    window.addEventListener("pagehide",hide);
    window.addEventListener("pageshow",sync);
    motion(); sync();
    return () => {
      observer?.disconnect();
      media?.removeEventListener?.("change",motion);
      document.removeEventListener("visibilitychange",sync);
      window.removeEventListener("pagehide",hide);
      window.removeEventListener("pageshow",sync);
    };
  }, [valid,canvas]);

  useLayoutEffect(() => {
    const node = canvas.current;
    if (!active || !valid || !node) { setBackend("idle"); return; }
    let disposed = false;
    node.width = width * 1.5; node.height = height * 1.5;
    const context = node.getContext("2d",{ alpha:false });
    if (!context) { setBackend("error"); play(false); return; }
    const gpu = acquire(() => repaint.current());
    const draw = () => {
      const { scene:frame, settings:s } = current.current;
      if (disposed || !frame || document.hidden) return;
      try {
        const layer = gpu?.draw(frame,s);
        if (gpu?.failed()) gpu.dispose();
        paint(context,frame,s,layer);
        setBackend(layer ? "webgl" : "canvas");
      } catch { setBackend("error"); play(false); gpu?.dispose(); }
    };
    repaint.current = draw;
    draw();
    if (gpu) void gpu.load().then(ok => { if (ok && !disposed) draw(); });
    return () => {
      disposed = true;
      repaint.current = () => {};
      gpu?.dispose();
      node.width = node.height = 1;
    };
  }, [active,valid,canvas]);
  useLayoutEffect(() => { repaint.current(); },[scene,settings]);

  const allow = settings.model === "wave" && !reduced && active && valid && backend !== "error";
  useLayoutEffect(() => {
    if (!playing) return;
    if (!allow) { play(false); return; }
    let handle = 0, last = performance.now();
    const tick = (now: number) => {
      if (document.hidden || current.current.settings.model !== "wave") { play(false); return; }
      if (now-last >= 82) {
        const {settings:s,change:emit} = current.current;
        emit({ ...s,cycle:(s.cycle+Math.round(0.09*Math.min(160,now-last)))%360 });
        last = now;
      }
      handle = requestAnimationFrame(tick);
    };
    handle = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(handle);
  }, [allow, playing]);
  return { backend, reduced, playing, play, allow };
}

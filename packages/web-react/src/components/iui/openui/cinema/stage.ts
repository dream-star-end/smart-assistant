import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { compositor, type Look } from "./compose";
import type { Film } from "./layers";

const reduced = "(prefers-reduced-motion: reduce)";

// Canvas ownership is shorter than message ownership. Don't retain textures,
// callbacks or worker slots just because the answer is still in the transcript.
export function useStage(canvas: RefObject<HTMLCanvasElement | null>, film: Film, look: Look, immersive: boolean, pause: () => void) {
  const next = useRef({ film, look });
  const redraw = useRef<() => void>(() => {});
  const [failed, setFailed] = useState(false);
  const visible = useRef(false);
  useLayoutEffect(() => {
    next.current = { film, look };
    redraw.current();
  }, [film, look]);
  useLayoutEffect(() => {
    const node = canvas.current;
    if (!node) return;
    let onScreen = typeof IntersectionObserver !== "function";
    let disposed = false, frame = 0;
    let painter: ReturnType<typeof compositor>;
    function release() {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      painter?.dispose();
      painter = undefined;
    }
    function schedule() {
      if (disposed || frame || document.hidden || !onScreen) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (disposed || !node || document.hidden || !onScreen) return;
        try {
          painter ??= compositor(node, schedule);
          if (!painter) throw new Error("No Canvas2D");
          painter.draw(next.current.film, next.current.look);
          setFailed(false);
        } catch {
          release();
          setFailed(true);
          pause();
        }
      });
    }
    function visibility() {
      if (disposed) return;
      visible.current = onScreen && !document.hidden;
      if (!visible.current) { release(); pause(); }
      else schedule();
    }
    const observer = typeof IntersectionObserver === "function" ? new IntersectionObserver(entries => {
      onScreen = Boolean(entries[entries.length - 1]?.isIntersecting);
      visibility();
    }) : null;
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    observer?.observe(node);
    resize?.observe(node);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("resize", schedule);
    redraw.current = schedule;
    visible.current = onScreen && !document.hidden;
    schedule();
    return () => {
      disposed = true;
      visible.current = false;
      redraw.current = () => {};
      observer?.disconnect();
      resize?.disconnect();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("resize", schedule);
      release();
    };
  }, [canvas, immersive, pause]);
  return { failed, visible };
}

export function useReduced(pause: () => void) {
  const [value, set] = useState(() => globalThis.matchMedia?.(reduced).matches ?? false);
  useLayoutEffect(() => {
    const media = globalThis.matchMedia?.(reduced);
    const sync = () => {
      set(!!media?.matches);
      if (media?.matches) pause();
    };
    sync();
    media?.addEventListener?.("change", sync);
    window.addEventListener("pagehide", pause);
    return () => {
      media?.removeEventListener?.("change", sync);
      window.removeEventListener("pagehide", pause);
    };
  }, [pause]);
  return value;
}

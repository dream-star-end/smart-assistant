import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Pause, Play, RotateCcw } from "lucide-react";
import { display, text } from "./Visuals";

type Props = {
  title: string; current: number; from: number; to: number; durationMs?: number; unit?: string;
  streaming: boolean; change: (n: number) => void;
};
const preference = "(prefers-reduced-motion: reduce)";
const button = "inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-meta hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-60";

// A user-started, single pass over a numeric binding. Every position is derived
// from elapsed time, never from a frame count. Only the mounted panel owns a clock.
export function Timeline({ current, from, to, title, durationMs = 6000, unit, change, streaming }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const write = useRef(change);
  useLayoutEffect(() => { write.current = change; }, [change]);
  const [reduced, setReduced] = useState(() => globalThis.matchMedia?.(preference).matches ?? false);
  const [run, setRun] = useState<{ offset: number } | null>(null);
  const valid = [from, to, current, durationMs].every(Number.isFinite) &&
    from < to && current >= from && current <= to && durationMs >= 1000 && durationMs <= 20000;
  const playable = valid && !reduced && !streaming && typeof requestAnimationFrame === "function";
  const heading = text(title) || "时间轴";
  const cursor = (current - from) / (to - from);
  const valueAt = (ratio: number) => ratio <= 0 ? from : ratio >= 1 ? to :
    Math.max(from, Math.min(to, Number((from + ratio * (to - from)).toFixed(6))));

  useEffect(() => {
    const media = globalThis.matchMedia?.(preference);
    if (!media) return;
    const update = () => {
      setReduced(media.matches);
      if (media.matches) setRun(null);
    };
    update();
    media.addEventListener?.("change", update);
    return () => media.removeEventListener?.("change", update);
  }, []);

  useLayoutEffect(() => {
    if (!run) return;
    const node = host.current;
    if (!node || !playable || document.hidden) { setRun(null); return; }
    const panel = node.closest<HTMLElement>('[data-iui="openui"]');
    let frame = 0;
    let started: number | undefined;
    let previous = -Infinity;
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      cancelAnimationFrame(frame);
      setRun(null);
    };
    const background = () => { if (document.hidden) stop(); };
    const interrupt = (event: Event) => {
      if (event.target instanceof Node && !node.contains(event.target)) stop();
    };
    const advance = (timestamp: number) => {
      if (stopped) return;
      if (document.hidden) { stop(); return; }
      started ??= timestamp;
      const ratio = run.offset + (timestamp - started) / durationMs;
      if (ratio >= 1) {
        stop();
        write.current(to);
        return;
      }
      if (timestamp - previous >= 15) {
        previous = timestamp;
        write.current(valueAt(ratio));
      }
      if (!stopped) frame = requestAnimationFrame(advance);
    };
    const observer = typeof IntersectionObserver === "function" ?
      new IntersectionObserver(entries => { if (entries.some(e => !e.isIntersecting)) stop(); }) : null;
    observer?.observe(panel ?? node);
    document.addEventListener("visibilitychange", background);
    window.addEventListener("pagehide", stop);
    panel?.addEventListener("pointerdown", interrupt, true);
    panel?.addEventListener("keydown", interrupt, true);
    panel?.addEventListener("input", interrupt, true);
    frame = requestAnimationFrame(advance);
    return () => {
      stopped = true;
      cancelAnimationFrame(frame);
      observer?.disconnect();
      document.removeEventListener("visibilitychange", background);
      window.removeEventListener("pagehide", stop);
      panel?.removeEventListener("pointerdown", interrupt, true);
      panel?.removeEventListener("keydown", interrupt, true);
      panel?.removeEventListener("input", interrupt, true);
    };
  }, [run, playable, durationMs, from, to]);

  if (!valid) return <div className="text-meta text-muted">时间轴范围或当前值无效，请参考正文。</div>;
  const reading = display(Number(current.toFixed(3)), unit);
  return (
    <div ref={host} role="group" aria-label={heading} data-oui-timeline="" data-playing={!!run}
      className="grid min-w-0 grid-cols-1 gap-1 rounded-xl bg-fg/[0.035] p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-section font-semibold">{heading}</span>
        <span className="text-accent-strong tabular-nums">{reading}</span>
      </div>
      <input type="range" className="oc-iui-range max-md:min-h-11" min="0" max="1000" step="1"
        aria-label={heading + "进度"} aria-valuetext={reading} value={Math.round(cursor * 1000)}
        style={{ "--pct": cursor * 100 + "%" } as CSSProperties}
        onPointerDown={() => setRun(null)}
        onChange={event => { setRun(null); change(valueAt(event.currentTarget.valueAsNumber / 1000)); }} />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={button} disabled={!playable} onClick={() => {
          if (run) { setRun(null); return; }
          if (current === to) change(from);
          setRun({ offset: current === to ? 0 : cursor });
        }}>
          {run ? <Pause size={16} aria-hidden /> : <Play size={16} aria-hidden />}
          {run ? "暂停" : current === to ? "重播" : "播放"}
        </button>
        <button type="button" className={button} aria-label="回到起点" onClick={() => { setRun(null); change(from); }}>
          <RotateCcw size={16} aria-hidden />
        </button>
        <span className="ms-auto text-meta text-muted tabular-nums">
          {reduced ? "已减少动态效果，可手动拖动" : streaming ? "生成后可播放" : display(durationMs / 1000, " 秒")}
        </span>
      </div>
    </div>
  );
}

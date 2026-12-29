import { useEffect, useId, useState } from "react";

type Props = {
  title: string;
  labels: string[];
  details: string[];
  current: number;
  change: (next: number) => void;
  stepMs?: number;
};

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
const copy = (v: unknown, limit: number) => typeof v === "string" ? v.slice(0, limit) : "";

function useReducedMotion(setPlaying: (v: boolean) => void): boolean {
  const [reduced, setReduced] = useState(() =>
    globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false);

  useEffect(() => {
    const media = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!media) return;
    const update = () => {
      setReduced(media.matches);
      if (media.matches) setPlaying(false);
    };
    update();
    media.addEventListener?.("change", update);
    return () => media.removeEventListener?.("change", update);
  }, [setPlaying]);

  return reduced;
}

export function Playback({ title, labels, details, current, change, stepMs = 900 }: Props) {
  const id = useId();
  const count = Math.min(Array.isArray(labels) ? labels.length : 0, 24);
  const step = Number.isInteger(current) ? clamp(current, 1, Math.max(1, count)) : 1;
  const [playing, setPlaying] = useState(false);
  const reduced = useReducedMotion(setPlaying);
  const safeMs = Number.isFinite(stepMs) ? clamp(stepMs, 240, 5000) : 900;
  const label = copy(labels?.[step - 1], 80) || "帧 " + step;
  const detail = copy(details?.[step - 1], 240);

  useEffect(() => {
    if (!playing || reduced || count < 2) return;
    const timer = setTimeout(() => {
      const next = Math.min(count, step + 1);
      change(next);
      if (next >= count) setPlaying(false);
    }, safeMs);
    return () => clearTimeout(timer);
  }, [change, count, playing, reduced, safeMs, step]);

  if (count < 2 || !Array.isArray(details) || details.length !== labels.length) {
    return <div className="text-meta text-muted">播放帧与说明不匹配，暂时无法演示。</div>;
  }

  const atEnd = step >= count;
  const prev = () => {
    setPlaying(false);
    change(Math.max(1, step - 1));
  };
  const next = () => {
    setPlaying(false);
    change(Math.min(count, step + 1));
  };
  const togglePlay = () => {
    if (reduced) return;
    if (playing) {
      setPlaying(false);
      return;
    }
    if (atEnd) {
      change(1);
      setPlaying(true);
      return;
    }
    setPlaying(true);
  };
  return (
    <section className="grid min-w-0 gap-2 text-fg" role="group" aria-labelledby={id}
      data-oui-playback="" data-oui-playing={playing ? "true" : "false"}>
      <header className="flex min-w-0 items-center justify-between gap-3">
        <h3 id={id} className="min-w-0 text-section font-semibold wrap-anywhere">{copy(title, 80) || "动态实验"}</h3>
        <span className="shrink-0 text-meta tabular-nums text-muted" aria-hidden="true">{step} / {count}</span>
      </header>
      <div className="grid min-w-0 gap-2 rounded-lg bg-fg/[0.035] p-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <button
            type="button"
            className="min-h-11 rounded-md border border-border px-3 text-meta hover:bg-accent-soft disabled:opacity-45"
            aria-label={playing ? "暂停播放" : atEnd ? "重播动画" : "播放动画"}
            disabled={reduced}
            onClick={togglePlay}
          >
            {playing ? "暂停" : atEnd ? "重播" : "播放"}
          </button>
          {reduced && <span className="text-meta text-muted">已关闭自动动画</span>}
          <button
            type="button"
            className="min-h-11 rounded-md border border-border px-3 text-meta hover:bg-accent-soft disabled:opacity-45"
            aria-label="上一帧"
            disabled={step <= 1}
            onClick={prev}
          >
            上一帧
          </button>
          <button
            type="button"
            className="min-h-11 rounded-md border border-border px-3 text-meta hover:bg-accent-soft disabled:opacity-45"
            aria-label="下一帧"
            disabled={atEnd}
            onClick={next}
          >
            下一帧
          </button>
        </div>
        <label className="grid min-w-0 gap-1">
          <span className="text-meta text-muted">{label}</span>
          <input type="range" min={1} max={count} step={1} value={step} aria-label="实验进度"
            onChange={(event) => { setPlaying(false); change(Number(event.target.value)); }} />
        </label>
        <div className="text-body" aria-live="polite" aria-atomic="true">{detail || "暂无说明。"}</div>
      </div>
    </section>
  );
}

import { useState } from "react";
import type { TimelineAudioTrack } from "../../../lib/studio/workflowTypes";

type Effect = NonNullable<TimelineAudioTrack["effects"]>[number];
type Props = {
  track: TimelineAudioTrack;
  playhead: number;
  duckEnabled: boolean;
  update: (patch: Partial<TimelineAudioTrack>) => void;
  duplicate: () => void;
};

export function gainFactor(points: TimelineAudioTrack["gainKeyframes"], t: number) {
  if (!points?.length) return 1;
  const next = points.findIndex(p => p.atSec > t);
  if (next <= 0) return 10 ** (points[next === 0 ? 0 : points.length - 1]!.gainDb / 20);
  const a = points[next - 1]!;
  const b = points[next]!;
  const k = (t - a.atSec) / (b.atSec - a.atSec);
  return 10 ** ((a.gainDb + k * (b.gainDb - a.gainDb)) / 20);
}

const action = "rounded-md border border-border bg-surface px-2 py-1 text-caption text-fg hover:bg-hover disabled:opacity-40";
const fields = "flex flex-wrap items-center gap-2";

function Knob({ title, name, value, min, max, step = 0.01, onCommit = false, change }: {
  title: string; name: string; value: number; min: number; max: number; step?: number; onCommit?: boolean;
  change: (value: number) => void;
}) {
  // Allow intermediate values such as "-" and "0." without snapping the caret.
  const [editing, setEditing] = useState<string>();
  return (
    <label className="inline-flex items-center gap-1">
      {title}
      <input
        aria-label={name}
        className="w-20 rounded-sm border border-border-strong bg-surface px-1.5 py-1 font-mono text-caption text-fg focus:border-accent"
        type="number" step={step} min={min} max={max}
        value={editing ?? value}
        onChange={e => {
          setEditing(e.target.value);
          const x = e.target.valueAsNumber;
          if (!onCommit && x >= min && x <= max) change(x);
        }}
        onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
        onBlur={e => {
          const x = e.target.valueAsNumber;
          if (onCommit && x >= min && x <= max) change(x);
          setEditing(undefined);
        }}
      />
    </label>
  );
}

export function StudioTrackMix({ track: t, playhead, duckEnabled, update, duplicate }: Props) {
  const [open, setOpen] = useState(false);
  const points = t.gainKeyframes ?? [];
  const effects = t.effects ?? [];
  const start = t.inSec ?? 0;
  const end = t.outSec ?? t.durationSec;
  const span = Math.max(0, end - start);
  const atSec = Math.round((playhead - t.startSec) * 1000) / 1000;
  const canAdd = points.length < 32 && atSec >= 0 && atSec <= Math.min(600, span) &&
    !points.some(p => p.atSec === atSec);
  const addPoint = () => {
    const gainDb = Math.round(200 * Math.log10(gainFactor(points, atSec))) / 10;
    update({ gainKeyframes: [...points, { atSec, gainDb }].sort((a, b) => a.atSec - b.atSec) });
  };
  const setFx = (i: number, next: Effect) =>
    update({ effects: effects.map((f, index) => index === i ? next : f) });
  return (
    <div className="min-w-0 w-full text-caption text-muted">
      <button type="button" className="text-accent hover:underline" aria-expanded={open}
        aria-label={`${t.label} 精调音轨`} onClick={() => setOpen(!open)}>
        {open ? "收起精调" : "剪裁与混音"} · {span.toFixed(2)} s
        {points.length > 0 && ` · ${points.length} 个音量点`}{effects.length > 0 && ` · ${effects.length} 项效果`}
      </button>
      {open && (
        <div className="mt-2 space-y-2.5 border-t border-border pt-2">
          <div className={fields}>
            <label>用途{" "}
              <select className={action} aria-label={`${t.label} 音轨用途`} value={t.kind}
                onChange={e => update({ kind: e.target.value as TimelineAudioTrack["kind"] })}>
                <option value="voice">对白</option><option value="sfx">环境 / 音效</option><option value="music">配乐</option>
              </select>
            </label>
            <Knob title="源入点 s" name={`${t.label} 源入点`} value={start} min={0} max={end - 0.01}
              change={inSec => update({ inSec })} />
            <Knob title="源出点 s" name={`${t.label} 源出点`} value={end} min={start + 0.01} max={t.durationSec}
              change={outSec => update({ outSec })} />
            <Knob title="淡入 s" name={`${t.label} 淡入`} value={t.fadeInSec ?? 0} min={0} max={5}
              change={fadeInSec => update({ fadeInSec })} />
            <Knob title="淡出 s" name={`${t.label} 淡出`} value={t.fadeOutSec ?? 0} min={0} max={5}
              change={fadeOutSec => update({ fadeOutSec })} />
            <button type="button" className={action} onClick={duplicate}>复制到播放头</button>
            {t.clipId && <button type="button" className={action}
              onClick={() => update({ clipId: undefined, clipOffsetSec: undefined })}>解除画面跟随</button>}
          </div>
          {t.kind !== "voice" && t.ducking && duckEnabled && (
            <div className={fields}>
              <Knob title="对白时最多压低 dB" name={`${t.label} 闪避深度`} value={t.duckDb ?? 12} min={0} max={30} step={1}
                change={duckDb => update({ duckDb })} />
              <Knob title="压低 ms" name={`${t.label} 闪避启动`} value={t.duck?.attackMs ?? 20} min={1} max={2000} step={1}
                change={attackMs => update({ duck: { ...t.duck, attackMs } })} />
              <Knob title="恢复 ms" name={`${t.label} 闪避恢复`} value={t.duck?.releaseMs ?? 400} min={10} max={5000} step={1}
                change={releaseMs => update({ duck: { ...t.duck, releaseMs } })} />
            </div>
          )}
          <div className={fields}>
            <button type="button" className={action} disabled={!canAdd} onClick={addPoint}>在播放头添加音量点</button>
            <span>从音轨起点算，点间按 dB 渐变，首尾保持。</span>
          </div>
          {points.map((point, i) => (
            <div className={fields} key={point.atSec}>
              <Knob onCommit title="位置 s" name={`${t.label} 第 ${i + 1} 点位置`} value={point.atSec}
                min={i ? Number((points[i - 1]!.atSec + 0.001).toFixed(3)) : 0}
                max={points[i + 1] ? Number((points[i + 1]!.atSec - 0.001).toFixed(3)) : 600} step={0.001}
                change={atSec => update({ gainKeyframes: points.map((p, j) => i === j ? { ...p, atSec } : p) })} />
              <Knob title="增益 dB" name={`${t.label} 第 ${i + 1} 点增益`} value={point.gainDb} min={-60} max={12} step={0.1}
                change={gainDb => update({ gainKeyframes: points.map((p, j) => i === j ? { ...p, gainDb } : p) })} />
              <button type="button" className={action}
                onClick={() => update({ gainKeyframes: points.filter((_, j) => j !== i) })}>移除第 {i + 1} 点</button>
            </div>
          ))}
          <div className={fields}>
            <span>效果按顺序处理，合成后试听</span>
            {(["highpass", "lowpass", "compressor"] as const).map(type =>
              <button key={type} type="button" className={action} disabled={effects.length >= 6}
                onClick={() => update({ effects: [...effects, type === "compressor"
                  ? { type, thresholdDb: -18, ratio: 3 } : { type, hz: type === "highpass" ? 100 : 5400 }] })}>
                + {type === "compressor" ? "压缩" : type === "highpass" ? "高通" : "低通"}
              </button>
            )}
          </div>
          {effects.map((fx, i) => (
            <div className={fields} key={`${fx.type}-${effects.slice(0, i).filter(f => f.type === fx.type).length}`}>
              {fx.type === "compressor" ? <>
                <Knob title="压缩阈值 dB" name={`${t.label} 阈值 ${i + 1}`} value={fx.thresholdDb} min={-60} max={0} step={1}
                  change={thresholdDb => setFx(i, { ...fx, thresholdDb })} />
                <Knob title="压缩比" name={`${t.label} 压缩比 ${i + 1}`} value={fx.ratio} min={1} max={20} step={0.1}
                  change={ratio => setFx(i, { ...fx, ratio })} />
              </> : (
                <Knob title={fx.type === "highpass" ? "高通 Hz" : "低通 Hz"} name={`${t.label} 截止频率 ${i + 1}`}
                  value={fx.hz} min={20} max={20000} step={1} change={hz => setFx(i, { ...fx, hz })} />
              )}
              <button type="button" className={action}
                onClick={() => update({ effects: effects.filter((_, j) => j !== i) })}>移除效果 {i + 1}</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

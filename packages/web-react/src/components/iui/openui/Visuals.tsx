import { useId, useRef, useState } from "react";

const block = "oc-oui-v-block m-0 grid min-w-0 grid-cols-1 gap-2 text-body text-fg [overflow-wrap:anywhere]";
const pair = "flex items-baseline justify-between gap-2";
const row = `oc-oui-v-row flex-wrap ${pair}`;
const sub = "oc-oui-v-sub text-meta text-muted";
const num = "oc-oui-v-num tabular-nums";

type Series = { title: string; labels: string[]; values: number[]; unit?: string };
type Reading = { label: string; value: number; unit?: string };

const decimal = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 6 });
const scientific = new Intl.NumberFormat("zh-CN", { notation: "scientific", maximumFractionDigits: 5 });

export function text(input: unknown, limit = 120) {
  if (typeof input !== "string") return "";
  return input.length > limit ? `${input.slice(0, limit)}…` : input;
}

export function display(value: number | string, unit?: string) {
  const magnitude = typeof value === "number" ? Math.abs(value) : 0;
  const fmt = magnitude >= 1e12 || (magnitude > 0 && magnitude < 1e-5) ? scientific : decimal;
  const body = Number.isFinite(value) ? fmt.format(Number(value) || 0) : text(value);
  if (!body) return "—";
  const suffix = text(unit, 24);
  if (/^(?:[¥￥$€£]|HK\$|US\$)$/.test(suffix)) return suffix + body;
  return body + (/^[a-zA-Z]/.test(suffix) ? " " : "") + suffix;
}

const inks = { accent: "var(--accent-strong)", green: "var(--success)", amber: "var(--warning)", red: "var(--danger)" };

// A single visual anchor for a decision. Both the label and the explanation
// convey meaning without color. Never show a verdict for an invalid result.
export function Outcome({ label, value, unit, detail, tone }: {
  label: string; value: number | string; unit?: string; detail?: string; tone?: keyof typeof inks;
}) {
  const result = display(value, unit);
  const color = result !== "—" && typeof tone === "string" && Object.hasOwn(inks, tone) ? inks[tone] : inks.accent;
  return (
    <div className="grid min-w-0 grid-cols-1 gap-1 rounded-xl p-3 wrap-anywhere" data-oui-outcome=""
      style={{ background: "color-mix(in oklch, " + color + " 7%, transparent)" }}>
      <span className="text-meta font-medium">{text(label, 240)}</span>
      <strong className="text-title font-semibold tabular-nums" style={{ color }}>{result}</strong>
      {result !== "—" && text(detail) && <span className="text-meta text-muted">{text(detail, 240)}</span>}
    </div>
  );
}

export function Metric({ label, value, unit, note }: Omit<Reading, "value"> & { value: string | number; note?: string }) {
  return (
    <div className={block + " rounded-lg bg-fg/[0.035] px-3 py-2.5 content-start gap-y-1"}>
      <span className={sub}>{text(label)}</span>
      <span className={`oc-oui-v-key text-title font-semibold ${num}`}>{display(value, unit)}</span>
      {text(note) && <span className={sub}>{text(note, 240)}</span>}
    </div>
  );
}

export function Meter({ label, value, max, unit }: Reading & { max: number }) {
  const valid = Number.isFinite(max) && max > 0 && Number.isFinite(value);
  const reading = valid ? `${display(value, unit)} / ${display(max, unit)}` : display(value, unit);
  return (
    <div className={block}>
      <div className={row}>
        <span>{text(label)}</span>
        <span className={`ms-auto ${num}`}>{reading}</span>
      </div>
      {valid && (
        <>
          <meter className="oc-oui-v-meter sr-only" aria-label={text(label) || "进度"} aria-valuetext={reading}
            min={0} max={max} value={Math.min(max, Math.max(0, value))} />
          <div aria-hidden="true" className="relative h-2.5 overflow-hidden rounded-full bg-border">
            <div className="h-full rounded-full" style={{
              width: Math.min(1, Math.max(0, value / max)) * 100 + "%",
              background: value < 0 || value > max ? "var(--warning)" : "var(--accent)",
            }} />
            {[25, 50, 75].map(x => (
              <span key={x} className="absolute inset-y-0 w-px bg-surface" style={{ left: x + "%" }} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

// One cell is one real unit, never a rounded percentage. Keep the count
// bounded even when an upstream formula produces a very large denominator.
export function UnitGrid({ label, value, max, unit }: Reading & { max: number }) {
  if (!Number.isInteger(max) || max < 1 || max > 100 || !Number.isInteger(value) || value < 0 || value > max) {
    return <div className={sub}>{text(label)} · 暂无可按整格展示的数据</div>;
  }
  const columns = Math.min(max, max <= 25 ? 5 : 10);
  const count = display(value, unit) + " / " + display(max, unit);
  return (
    <figure className="m-0 flex min-w-0 flex-wrap items-center justify-between gap-4 rounded-xl bg-fg/[0.035] p-3">
      <figcaption className="grid min-w-0 flex-1 basis-24 gap-1">
        <span className="text-section font-semibold">{text(label)}</span>
        <span className="text-title font-semibold tabular-nums text-accent-strong">{count}</span>
        <span className={sub}>每格代表 {display(1, unit)}</span>
      </figcaption>
      <div className="grid w-full max-w-40 gap-1" style={{ maxWidth: columns + "rem", gridTemplateColumns: "repeat(" + columns + ", minmax(0, 1fr))" }}
        role="img" aria-label={text(label) + "：" + count}>
        {Array.from({ length: max }, (_, i) => (
          <span key={i} className={i < value ? "aspect-square rounded-xs bg-accent" : "aspect-square rounded-xs border border-border-strong bg-surface"} />
        ))}
      </div>
    </figure>
  );
}

function series({ labels, values, unit }: Series, limit: number) {
  const data = Array.isArray(values) ? values : [];
  const rows = Array.from(data.slice(0, limit), (value, index) => ({
    index, value,
    label: (Array.isArray(labels) && text(labels[index], 64)) || String(index + 1),
    reading: Number.isFinite(value) ? display(value, unit) : "—",
  }));
  const valid = rows.map((row) => row.value).filter(Number.isFinite);
  const hint = data.length > limit ? `仅显示前 ${limit} 项` : "";
  return { rows, valid, hint };
}

// Scaling by halves only when the span overflows also preserves very small ranges.
function scale(min: number, max: number) {
  const k = Number.isFinite(max - min) ? 1 : 0.5;
  return (value: number) => min === max ? 50 : ((value * k - min * k) / (max * k - min * k)) * 100;
}

export function Bars(props: Series) {
  const { rows, valid, hint } = series(props, 16);
  const position = scale(Math.min(0, ...valid), Math.max(0, ...valid));
  const zero = position(0);
  return (
    <figure className={block}>
      <figcaption className="mb-1 text-section font-semibold">{text(props.title)}</figcaption>
      {rows.map(({ index, label, reading, value }) => {
        const end = Number.isFinite(value) ? position(value) : zero;
        return (
          <div key={index} className="oc-oui-v-bar grid min-h-6 items-center gap-2" style={{ gridTemplateColumns: "minmax(0,23%) minmax(0,1fr) minmax(0,29%)" }}>
            <span>{label}</span>
            <span className="oc-oui-v-rail relative block h-2 min-w-0 rounded-full bg-border" aria-hidden="true">
              <span className="absolute h-full rounded-full" style={{ background: end < zero ? "var(--warning)" : "var(--accent)", left: `${Math.min(zero, end)}%`, width: `${Math.abs(end - zero)}%` }} />
              {zero > 0 && zero < 100 && <i className="absolute -top-0.5 h-2.5 w-px bg-muted" style={{ left: `${zero}%` }} />}
            </span>
            <span className={`text-right font-medium ${num}`}>{reading}</span>
          </div>
        );
      })}
      {hint && <span className={sub}>{hint}</span>}
    </figure>
  );
}

type Samples = ReturnType<typeof series>["rows"];
type Line = { name: string; samples: Samples; ink: string };

function pointX(i: number, count: number) {
  return count === 1 ? 50 : 2 + (96 * i) / (count - 1);
}

function Trace({ line, position, active, secondary }: {
  line: Line; position: (value: number) => number; active: number; secondary: boolean;
}) {
  const gradient = useId();
  const points = line.samples.map(({ index, value }) => ({
    x: pointX(index, line.samples.length),
    y: Number.isFinite(value) ? 92 - 0.84 * position(value) : null,
  }));
  // Never fill across a missing sample or extrapolate either end.
  const path = points.map(({ x, y }, i) => y === null ? "" :
    (points[i - 1]?.y == null ? "M" : "L") + x + "," + y).join(" ");
  const shade = !secondary && points.length > 1 && points.every((p) => p.y !== null);
  return (
    <g color={line.ink}>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" fill="none">
        {shade && (
          <>
            <defs>
              <linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
                <stop offset="0%" stopColor="currentColor" stopOpacity=".16" />
                <stop offset="100%" stopColor="currentColor" stopOpacity=".01" />
              </linearGradient>
            </defs>
            <path d={path + " L98,100 L2,100 Z"} fill={"url(#" + gradient + ")"} />
          </>
        )}
        <path d={path} stroke="currentColor" strokeWidth="2.25" strokeLinejoin="round" strokeLinecap="round"
          strokeDasharray={secondary ? "5 5" : undefined} vectorEffect="non-scaling-stroke" />
      </svg>
      {points.map(({ x, y }, i) => y !== null && (
        <circle key={i} cx={x + "%"} cy={y + "%"} r={active === i ? 5 : points.length > 16 ? 1.5 : 3}
          fill="currentColor" stroke="var(--surface)" strokeWidth={active === i ? 2 : 0}>
          <title>{line.samples[i].label}：{line.samples[i].reading}</title>
        </circle>
      ))}
    </g>
  );
}

function Plot({ title, lines, active, choose, hint }: {
  title: string; lines: Line[]; active: number; choose: (index: number) => void; hint?: string;
}) {
  const origin = useRef<{ x: number; y: number } | null>(null);
  const { samples } = lines[0];
  const last = samples.length - 1;
  const all = lines.flatMap((l) => l.samples.map((s) => s.value)).filter(Number.isFinite);
  const low = Math.min(...all);
  const high = Math.max(...all);
  const position = scale(low, high);
  const current = samples[active];
  const cursor = pointX(active, samples.length) + "%";
  const reading = (line: Line, i: number) => line.samples[i].reading;
  const describe = (i: number) => lines.map((line) => (line.name + " " + reading(line, i)).trim()).join(" / ");
  const ticks = low === high ? [low] : [high, low / 2 + high / 2, low];
  const showTicks = new Set(ticks.map((v) => display(v))).size === ticks.length && ticks.every((v) => display(v).length <= 8);
  const ends = last === 0 ? [0] : [0, last];
  // Inline readout, not a hover-only tooltip. A vertical swipe still scrolls chat.
  return (
    <figure className={block}>
      <figcaption className={row}>
        <span className="text-section font-semibold">{title}</span>
        {last > 0 && <span className="text-caption text-faint">滑动查看数值</span>}
      </figcaption>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className={sub}>{current.label}</span>
        {lines.map((line, n) => (
          <span key={n} className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5" style={{ color: line.ink }}>
            {line.name && <>
              <span aria-hidden="true" className={n ? "w-4 border-t-2 border-dashed" : "w-4 border-t-2"} />
              <span className="text-meta">{line.name}</span>
            </>}
            <span className="text-title font-semibold tabular-nums">{reading(line, active)}</span>
          </span>
        ))}
      </div>
      <div className={showTicks ? "grid grid-cols-[auto_minmax(0,1fr)] gap-x-1.5 gap-y-1" : "grid grid-cols-1 gap-1"}>
        {showTicks && (
          <div aria-hidden="true" className="relative text-right text-caption text-faint tabular-nums">
            {ticks.map((v, i) => (
              <div key={i} className="relative" style={{ top: (ticks.length === 1 ? 50 : 8 + 42 * i) + "%", height: 0 }}>
                <span className="block -translate-y-1/2">{display(v)}</span>
              </div>
            ))}
          </div>
        )}
        <div className="relative touch-pan-y rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          role={last ? "slider" : undefined} tabIndex={last ? 0 : undefined}
          aria-label={last ? title + "，查看数据点" : undefined}
          aria-valuemin={last ? 1 : undefined} aria-valuemax={last ? last + 1 : undefined}
          aria-valuenow={last ? active + 1 : undefined}
          aria-valuetext={last ? current.label + "：" + describe(active) : undefined}
          onKeyDown={(event) => {
            if (!last || event.altKey || event.metaKey || event.ctrlKey) return;
            const keys: Record<string, number> = { ArrowLeft: active - 1, ArrowRight: active + 1,
              ArrowDown: active - 1, ArrowUp: active + 1, Home: 0, End: last };
            if (!Object.hasOwn(keys, event.key)) return;
            event.preventDefault();
            choose(Math.max(0, Math.min(last, keys[event.key])));
          }}
          onPointerDown={(event) => {
            if (!last || !event.isPrimary || event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            origin.current = { x: event.clientX, y: event.clientY };
            // Don't change a bound scenario just because a scroll started on it.
            if (event.pointerType === "mouse") choose(nearest(event.currentTarget, event.clientX, last));
          }}
          onPointerMove={(event) => {
            const start = origin.current;
            if (start && event.pointerType !== "mouse") {
              const dx = Math.abs(event.clientX - start.x);
              if (dx < 6 || dx < Math.abs(event.clientY - start.y)) return;
            }
            if (last && event.currentTarget.hasPointerCapture(event.pointerId)) {
              const next = nearest(event.currentTarget, event.clientX, last);
              if (next !== active) choose(next);
            }
          }}
          onPointerUp={(event) => {
            const start = origin.current;
            if (last && start && event.currentTarget.hasPointerCapture(event.pointerId)
              && Math.abs(event.clientY - start.y) < 6) choose(nearest(event.currentTarget, event.clientX, last));
            origin.current = null;
          }}
          onLostPointerCapture={() => { origin.current = null; }}>
          <svg className="oc-oui-v-trend block h-32 w-full cursor-crosshair select-none @[430px]:h-40" role="img" aria-label={title || "趋势"}>
            <title>{title || "趋势"}</title>
            {[8, 50, 92].map(y => <line key={y} x1="2%" x2="98%" y1={y + "%"} y2={y + "%"} stroke="var(--border-strong)" strokeDasharray="3 4" />)}
            {low < 0 && high > 0 && <line x1="2%" x2="98%" y1={92 - .84 * position(0) + "%"} y2={92 - .84 * position(0) + "%"} stroke="var(--faint)" />}
            {last > 0 && <line x1={cursor} x2={cursor} y1="3%" y2="98%" stroke="var(--muted)" strokeDasharray="2 3" />}
            {lines.map((line, n) => <Trace key={n} {...{ line, position, active }} secondary={n !== 0} />)}
          </svg>
        </div>
        <div className={"oc-oui-v-axis col-end-[-1] " + pair}>
          {ends.map((index) => (
            <span key={index} className={!last ? "mx-auto text-center" : index ? "text-right" : "text-left"} style={{ maxWidth: "47%" }}>
              <span className={sub}>{samples[index].label}</span>
              {lines.length === 1 && <><br /><span className={num}>{reading(lines[0], index)}</span></>}
            </span>
          ))}
        </div>
      </div>
      {samples.length > 2 && (
        <details>
          <summary className="min-h-11 cursor-pointer border-t border-border py-3.5 text-meta text-muted">数据明细</summary>
          {samples.map(({ index, label }) => (
            <div key={index} className={"py-1 " + row}>
              <span>{label}</span>
              {lines.map((line, n) => <span key={n} className={"ms-auto " + num}>{line.name && line.name + " "}{reading(line, index)}</span>)}
            </div>
          ))}
        </details>
      )}
      {hint && <span className={sub}>{hint}</span>}
    </figure>
  );
}

function nearest(el: HTMLElement, x: number, last: number) {
  const { left, width } = el.getBoundingClientRect();
  const fraction = ((x - left) / Math.max(1, width) - .02) / .96;
  return Math.max(0, Math.min(last, Math.round(last * fraction)));
}

export function Trend(props: Series) {
  const [selected, select] = useState<number>();
  const { rows, valid, hint } = series(props, 64);
  const title = text(props.title);
  if (!valid.length) return <div className={block}>{title}</div>;
  const active = Math.min(selected ?? rows.length - 1, rows.length - 1);
  return <Plot {...{ title, active, hint }} choose={select} lines={[{ name: "", samples: rows, ink: "var(--accent-strong)" }]} />;
}

export function CompareTrend({ title, labels, first, left, second, right, unit, current, change }: {
  title: string; labels: string[]; first: string; left: number[]; second: string; right: number[]; unit?: string;
  current: number; change: (n: number) => void;
}) {
  if (!Array.isArray(labels) || labels.length < 2 || labels.length > 24 || labels.some((l) => !text(l))
    || !text(first) || !text(second) || first === second
    || [left, right].some((v) => !Array.isArray(v) || v.length !== labels.length || !v.every(Number.isFinite))
    || !Number.isInteger(current) || current < 1 || current > labels.length) {
    return <div className={sub}>{text(title)} · 暂无可对比的数据</div>;
  }
  const line = (name: string, values: number[], ink: string): Line =>
    ({ name: text(name), samples: series({ title, labels, values, unit }, 24).rows, ink });
  return <Plot title={text(title)} active={current - 1} choose={(index) => change(index + 1)}
    lines={[line(first, left, "var(--accent-strong)"), line(second, right, "var(--success)")]} />;
}

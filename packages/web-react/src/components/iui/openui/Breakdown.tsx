import { useId, useState } from "react";
import { display, text } from "./Visuals";

type BreakdownProps = {
  title: string;
  labels: string[];
  values: number[];
  unit?: string;
};

const inks = [
  "var(--accent)",
  "var(--success)",
  "var(--warning)",
  "var(--danger)",
  "var(--muted)",
  "color-mix(in oklch, var(--accent) 54%, var(--danger))",
];

const exactDecimal = new Intl.NumberFormat("zh-CN", { maximumSignificantDigits: 21 });
const exactScientific = new Intl.NumberFormat("zh-CN", { notation: "scientific", maximumSignificantDigits: 17 });
const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });

function reading(value: number | null, unit?: string) {
  if (value === null) return "—";
  const magnitude = Math.abs(value);
  const formatter = magnitude >= 1e12 || (magnitude > 0 && magnitude < 1e-5) ? exactScientific : exactDecimal;
  // Keep all significant digits in the detail, while sharing the host's unit placement.
  return display(formatter.format(value || 0), unit);
}

function shareText(value: number, total: number, positiveCount: number) {
  if (!value) return "0%";
  if (positiveCount === 1) return "100%";
  const share = value / total;
  if (share < 0.001) return "<0.1%";
  if (share > 0.999) return ">99.9%";
  return percent.format(share);
}

function legendRows(labels: string[], values: number[]) {
  // Keep the union of positions: missing counterparts must not silently discard valid readings.
  return Array.from({ length: Math.min(16, Math.max(labels.length, values.length)) }, (_, index) => {
    const label = text(labels[index], 240).trim();
    const value = values[index];
    return {
      index,
      label: label || `分项 ${index + 1}`,
      hasLabel: !!label,
      value: Number.isFinite(value) ? value : null,
    };
  });
}

export function Breakdown({ title, labels, values, unit }: BreakdownProps) {
  const id = useId();
  const heading = text(title) || "构成";
  const rows = legendRows(Array.isArray(labels) ? labels : [], Array.isArray(values) ? values : []);
  const sum = rows.reduce((total, row) => total + (row.value ?? 0), 0);
  const issue = !rows.length ? "暂无分项"
    : rows.length > inks.length ? "超过 6 项，明细最多显示 16 项"
    : !Array.isArray(labels) || !Array.isArray(values) || labels.length !== values.length ? "分项与数值数量不一致，无法计算占比"
    : rows.some(({ hasLabel, value }) => !hasLabel || value === null || value < 0) ? "含缺失或无效分项，无法计算占比"
    : !Number.isFinite(sum) ? "总计超出数值范围，无法计算占比"
    : sum === 0 ? `总计 ${display(0, unit)}，无占比`
    : null;

  // Keep focus during value updates, but never carry selection to a different set
  // of labels (or revive it after an invalid intermediate dataset).
  const series = issue === null ? JSON.stringify([title, unit, labels]) : null;
  const [focus, setFocus] = useState<{ series: string; index: number } | null>(null);
  if (focus && focus.series !== series) setFocus(null);
  const active = focus && focus.series === series ? rows[focus.index] : undefined;

  const positiveCount = rows.filter(({ value }) => value !== null && value > 0).length;
  let running = 0;
  const segments = issue === null ? rows.map(({ index, value }) => {
    const start = running / sum;
    running += value ?? 0;
    const span = running / sum - start;
    // Seams are capped relative to each segment; do not inflate tiny or zero shares.
    const inset = positiveCount === 1 ? 0 : Math.min(0.003, span * 0.15);
    return { index, start: start + inset, length: span - 2 * inset, middle: start + span / 2, span };
  }) : [];

  return (
    <figure aria-labelledby={id} className="oc-oui-v-block @container/breakdown m-0 grid min-w-0 gap-2 text-body text-fg wrap-anywhere"
      onKeyDown={(event) => {
        if (event.key === "Escape" && active && !event.defaultPrevented) {
          event.stopPropagation();
          setFocus(null);
        }
      }}>
      <figcaption className="flex flex-wrap items-center justify-between gap-1">
        <span id={id} className="text-section font-semibold">{heading}</span>
        {!issue && <span className="text-caption text-faint">点按分项查看占比</span>}
      </figcaption>
      {issue !== null && <p className="m-0 text-meta text-muted">{issue}</p>}
      <div className={issue === null
        ? "grid min-w-0 grid-cols-1 items-center gap-2 @[420px]/breakdown:grid-cols-[11.5rem_minmax(0,1fr)] @[420px]/breakdown:gap-4"
        : "min-w-0"}>
        {issue === null && (
          <div className="relative mx-auto aspect-square w-full max-w-42 @[420px]/breakdown:max-w-46">
            <svg aria-hidden="true" focusable="false" viewBox="0 0 184 184" className="block size-full fill-none">
              <circle cx="92" cy="92" r="68" stroke="color-mix(in oklch, var(--muted) 16%, var(--surface))" strokeWidth="14" />
              {segments.map(({ index, start, length, middle, span }) => {
                if (length <= 0) return null;
                const dimmed = !!active && active.index !== index;
                const angle = middle * Math.PI * 2;
                return (
                  <g key={index}>
                    <circle cx="92" cy="92" r="68" pathLength="1" transform="rotate(-90 92 92)"
                      stroke={dimmed ? "var(--border)" : inks[index]} strokeWidth={active?.index === index ? 17 : 14}
                      strokeDasharray={length === 1 ? undefined : `${length} ${1 - length}`}
                      strokeDashoffset={length === 1 ? undefined : -start} />
                    {!dimmed && (span >= 0.07 || active?.index === index) && (
                      <text x={92 + 84 * Math.sin(angle)} y={92 - 84 * Math.cos(angle)}
                        textAnchor="middle" dominantBaseline="central"
                        className="fill-fg text-caption font-semibold tabular-nums">{index + 1}</text>
                    )}
                  </g>
                );
              })}
            </svg>
            <output id={`${id}-reading`} aria-live="polite" aria-atomic="true"
              className="absolute inset-0 m-auto flex w-[56%] flex-col items-center justify-center gap-0.5 text-center">
              <span className="line-clamp-1 max-w-full text-caption text-muted">{active?.label ?? "总计"}</span>
              <span className="line-clamp-2 max-w-full text-title font-semibold leading-tight tabular-nums">
                {active ? display(active.value ?? "—", unit) : display(sum, unit)}
              </span>
              {active && <span className="text-meta text-muted tabular-nums">{shareText(active.value ?? 0, sum, positiveCount)}</span>}
            </output>
          </div>
        )}
        {rows.length > 0 && (
          <div role="list" aria-label="分项明细" className="m-0 grid min-w-0 list-none divide-y divide-border border-y border-border p-0">
            {rows.map(({ index, label, value }) => {
              const selected = active?.index === index;
              const layout = "grid w-full min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,42%)] items-center gap-2 px-1.5 py-1.5 text-start";
              const detail = (
                <>
                  <span className="flex min-w-0 items-center gap-2">
                    {issue === null && (
                      <span aria-hidden="true" style={{ color: inks[index] }}
                        className="grid size-5 shrink-0 place-items-center rounded-sm border border-current text-caption font-semibold tabular-nums">
                        {index + 1}
                      </span>
                    )}
                    <span className={selected ? "min-w-0 font-semibold" : "min-w-0"}>{label}</span>
                  </span>
                  <span className="min-w-0 text-right text-meta font-medium tabular-nums">{reading(value, unit)}</span>
                </>
              );
              return (
                <div role="listitem" key={index} className="min-w-0">
                  {series !== null ? (
                    <button type="button" aria-label={label + " " + reading(value, unit)}
                      aria-pressed={selected} aria-controls={`${id}-reading`}
                      className={`${layout} min-h-11 cursor-pointer rounded-md hover:bg-fg/5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent aria-pressed:bg-fg/5`}
                      onClick={() => setFocus(selected ? null : { series, index })}>
                      {detail}
                    </button>
                  ) : <div className={layout}>{detail}</div>}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </figure>
  );
}

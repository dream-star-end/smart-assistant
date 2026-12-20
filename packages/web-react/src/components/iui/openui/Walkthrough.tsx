import { ChevronLeft, ChevronRight } from "lucide-react";
import { useId, useRef, type KeyboardEvent } from "react";

type WalkthroughProps = {
  title: string;
  labels: string[];
  details: string[];
  current: number;
  change: (n: number) => void;
};

const maxSteps = 6;
const focus = "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent";
const paging = `inline-flex min-h-11 min-w-11 items-center gap-1 rounded-md px-2.5 text-meta font-medium
  enabled:cursor-pointer enabled:hover:bg-accent-soft disabled:opacity-45 ${focus}`;

function preview(value: unknown, limit: number) {
  if (typeof value !== "string") return "";
  // Bound work before normalizing whitespace, and cut on a code point boundary.
  const scanLimit = limit * 4;
  const prefix = value.slice(0, scanLimit).replace(/[\uD800-\uDBFF]$/, "");
  const chars = Array.from(prefix.trim().replace(/\s+/g, " "));
  if (!chars.length) return "";
  return value.length > scanLimit || chars.length > limit ? `${chars.slice(0, limit - 1).join("").trimEnd()}…` : chars.join("");
}

export function Walkthrough({ title, labels, details, current, change }: WalkthroughProps) {
  const id = useId();
  const stationButtons = useRef<Array<HTMLButtonElement | null>>([]);
  const labelList = Array.isArray(labels) ? labels : [];
  const detailList = Array.isArray(details) ? details : [];
  const count = Math.min(labelList.length, maxSteps);
  const step = Number.isInteger(current) ? Math.max(1, Math.min(count, current)) : 1;
  const steps = Array.from({ length: count }, (_, i) => preview(labelList[i], 64) || `步骤 ${i + 1}`);
  const detail = preview(detailList[step - 1], 360);
  const panelId = `${id}-detail`;

  function select(next: number) {
    if (next !== step && next >= 1 && next <= count) change(next);
  }

  function onStationKey(event: KeyboardEvent<HTMLButtonElement>, station: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    let next: number;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown": next = station + 1; break;
      case "ArrowLeft":
      case "ArrowUp": next = station - 1; break;
      case "Home": next = 1; break;
      case "End": next = count; break;
      default: return;
    }
    event.preventDefault();
    if (next < 1 || next > count) return;
    stationButtons.current[next - 1]?.focus();
    select(next);
  }

  function page(next: number, button: HTMLButtonElement) {
    // Paging to an endpoint disables the focused button. Keep focus in the widget.
    if ((next === 1 || next === count) && button === button.ownerDocument.activeElement) {
      stationButtons.current[next - 1]?.focus();
    }
    select(next);
  }

  return (
    <section aria-labelledby={id} className="@container/walkthrough min-w-0 text-fg">
      <header className="flex items-start justify-between gap-3 border-b border-border pb-2.5">
        <div role="heading" aria-level={3} id={id} className="min-w-0 text-title font-semibold wrap-anywhere">{preview(title, 80) || "过程解说"}</div>
        {count > 1 && (
          <span className="shrink-0 pt-0.5 font-mono text-meta tabular-nums text-muted" aria-hidden="true">
            {String(step).padStart(2, "0")} <span className="px-0.5">/</span> {String(count).padStart(2, "0")}
          </span>
        )}
      </header>
      {count > 1 && (
        <div role="list" className="my-2 grid list-none @[30rem]/walkthrough:grid-flow-col @[30rem]/walkthrough:auto-cols-fr">
          {steps.map((label, i) => {
            const station = i + 1;
            const active = station === step;
            const visited = station < step;
            return (
              <div role="listitem" key={station} className="relative min-w-0">
                {station < count && (
                  <span aria-hidden="true" className={`pointer-events-none absolute start-4 top-[34px] -bottom-[10px] w-px
                    @[30rem]/walkthrough:start-[calc(50%+12px)] @[30rem]/walkthrough:top-[22px]
                    @[30rem]/walkthrough:end-[calc(-50%+12px)] @[30rem]/walkthrough:bottom-auto
                    @[30rem]/walkthrough:h-px @[30rem]/walkthrough:w-auto
                    ${visited ? "bg-[color-mix(in_oklch,var(--accent)_48%,var(--border))]" : "bg-border"}`} />
                )}
                <button
                  type="button"
                  ref={(node) => { stationButtons.current[i] = node; }}
                  aria-current={active ? "step" : undefined}
                  aria-controls={panelId}
                  className={`group relative flex min-h-11 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md
                    text-start text-body hover:text-fg @[30rem]/walkthrough:flex-col @[30rem]/walkthrough:gap-0
                    @[30rem]/walkthrough:px-1.5 @[30rem]/walkthrough:pb-2 @[30rem]/walkthrough:text-center
                    ${active ? "font-semibold text-fg" : "text-muted"} ${focus}`}
                  onClick={() => select(station)}
                  onKeyDown={(event) => onStationKey(event, station)}
                >
                  <span className="grid h-11 w-8 shrink-0 place-items-center" aria-hidden="true">
                    <span className={`grid size-6 place-items-center rounded-full border font-mono text-caption tabular-nums
                      ${active ? "border-accent bg-accent text-accent-fg forced-colors:border-2"
                        : visited ? "border-[color-mix(in_oklch,var(--accent)_40%,var(--border))] bg-accent-soft text-accent"
                        : "border-border bg-surface group-hover:border-accent"}`}>
                      {String(station).padStart(2, "0")}
                    </span>
                  </span>
                  <span className="line-clamp-2 min-w-0 wrap-anywhere">
                    <span className="sr-only">第 {station} 步：</span>{label}
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      )}
      {labelList.length > maxSteps && <div className="mb-2 text-meta text-muted">仅显示前 {maxSteps} 步</div>}
      <div
        id={panelId}
        aria-live="polite"
        aria-atomic="true"
        className={`rounded-e-md border-s-2 border-accent bg-[color-mix(in_oklch,var(--accent)_5%,var(--surface))]
          px-3 py-2.5 wrap-anywhere ${count < 2 ? "mt-2" : ""}`}
      >
        {count > 0 ? (
          <>
            <div className="text-section font-semibold"><span className="sr-only">第 {step} 步，共 {count} 步：</span>{steps[step - 1]}</div>
            <div className="mt-1 text-body text-muted">{detail || "暂无此步说明。"}</div>
          </>
        ) : <div className="text-body text-muted">暂无可展示的步骤。</div>}
      </div>
      {count > 1 && (
        <div className="mt-1 flex flex-wrap items-center justify-between gap-x-2">
          <button type="button" className={`${paging} text-muted`} disabled={step === 1}
            onClick={(event) => page(step - 1, event.currentTarget)}>
            <ChevronLeft size={14} aria-hidden />上一步
          </button>
          <button type="button" className={`${paging} text-accent`} disabled={step === count}
            onClick={(event) => page(step + 1, event.currentTarget)}>
            下一步<ChevronRight size={14} aria-hidden />
          </button>
        </div>
      )}
    </section>
  );
}

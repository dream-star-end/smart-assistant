import { useId, useRef, type ReactNode } from "react";
import { defineComponent, reactive, useStateField } from "@openuidev/react-lang";
import { z } from "zod";

const label = z.string().trim().min(1).max(240);
const options = z.array(label).min(2).max(8);
const views = z.array(z.unknown()).min(2).max(8);

/**
 * A bounded scenario switch for linked data narratives.
 *
 * The model supplies a small set of named views. The host owns the selected
 * index and only materialises the active view, so switching scenarios does not
 * copy a whole DOM tree or add the inactive view to the conversation context.
 * Views can contain Trend, CompareTrend, Metric, Diagram and Playback nodes
 * bound to the same state slot.
 */
export function Scenario({
  title,
  options: labels,
  views: items,
  current,
  change,
  renderNode,
}: {
  title: string;
  options: string[];
  views: unknown[];
  current: number;
  change: (next: number) => void;
  renderNode: (item: unknown) => ReactNode;
}) {
  const id = useId();
  const tabs = useRef<Array<HTMLButtonElement | null>>([]);
  if (!options.safeParse(labels).success || !views.safeParse(items).success || labels.length !== items.length
    || new Set(labels.map(name => name.trim())).size !== labels.length || !Number.isInteger(current) || current < 1 || current > labels.length) {
    return <div className="text-meta text-muted">场景与视图数量不匹配，暂时无法演示。</div>;
  }
  const index = current - 1;
  const heading = typeof title === "string" && title.trim() ? title.trim().slice(0, 240) : "方案对比";
  const active = labels[index]?.trim() || `场景 ${index + 1}`;
  return (
    <section className="grid min-w-0 gap-3 text-fg" role="group" aria-labelledby={id} data-oui-scenario="">
      <header className="grid min-w-0 gap-1">
        <h3 id={id} className="m-0 text-section font-semibold wrap-anywhere">{heading}</h3>
        <p className="m-0 text-meta text-muted">当前：{active}</p>
      </header>
      <div className="flex min-w-0 flex-wrap gap-1 rounded-lg bg-fg/5 p-1" role="tablist" aria-label={heading}>
        {labels.map((name, i) => {
          const selected = i === index;
          return (
            <button key={name + ":" + i} type="button" role="tab" aria-selected={selected}
              id={id + "-tab-" + i} ref={el => { tabs.current[i] = el; }} tabIndex={selected ? 0 : -1}
              onKeyDown={event => {
                if (event.altKey || event.ctrlKey || event.metaKey) return;
                const last = labels.length - 1;
                const next = event.key === "ArrowRight" ? (i + 1) % labels.length :
                  event.key === "ArrowLeft" ? (i + last) % labels.length :
                  event.key === "Home" ? 0 : event.key === "End" ? last : null;
                if (next === null) return;
                event.preventDefault();
                tabs.current[next]?.focus();
                change(next + 1);
              }}
              aria-controls={id + "-panel"} className="min-h-11 min-w-0 flex-1 basis-16 cursor-pointer rounded-md px-2 py-1.5 text-meta aria-selected:bg-surface aria-selected:font-semibold aria-selected:text-accent-strong"
              onClick={() => { if (!selected) change(i + 1); }}>
              {name}
            </button>
          );
        })}
      </div>
      <div id={`${id}-panel`} role="tabpanel" aria-labelledby={id + "-tab-" + index} tabIndex={0}
        className="grid min-w-0 gap-3 rounded-xl border border-border p-3">
        <div key={index} className="min-w-0">{renderNode(items[index])}</div>
      </div>
    </section>
  );
}

/** OpenUI host component; state is one-based to match Walkthrough/Playback. */
export const scenario = defineComponent({
  name: "Scenario", description: "Switch between bounded linked data views",
  props: z.object({ value: reactive(z.number()), title: label, options, views }),
  component: function ScenarioHost({ props, statementId, renderNode }) {
    const field = useStateField(statementId ?? "Scenario", props.value);
    if (!field.isReactive || typeof field.value !== "number") return null;
    return <Scenario {...props} current={field.value} change={field.setValue} renderNode={renderNode} />;
  },
});

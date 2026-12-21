import { createContext, Fragment, useContext, useState, type CSSProperties, type ReactNode } from "react";
import { createLibrary, defineComponent, reactive, useStateField } from "@openuidev/react-lang";
import { defineFunction } from "@openuidev/lang-core";
import { z } from "zod";
import { Diagram } from "./Diagram";
import { localMath } from "./localMath";
import { Switch } from "../../ui/Switch";
import { Bars, Meter, Metric, Outcome, Trend, UnitGrid } from "./Visuals";
import { Breakdown } from "./Breakdown";
import { compareTrend, playback, walkthrough } from "./Explorers";
import { scenario } from "./Scenario";
import { dragDiagram, scene3D, timeline } from "./MotionControls";
import { AdaptiveLayout, layoutMode } from "./AdaptiveLayout";
import { science, scienceBoard } from "./science/entry";
import { cinema } from "./cinema/entry";
import { lab, visualSheet } from "./studio/components";
import { mediaCanvas } from "./MediaCanvas";
import { MAX_COMPONENTS } from "./designPlan";

// Host controls only. Media accepts local asset references, not URLs or a tool bridge.
export const ResetContext = createContext<() => void>(() => {});
export const DeferredContext = createContext<readonly string[]>([]);
const label = z.string().max(240);
const unit = z.string().max(32).optional();
const value = z.union([z.number(), z.string()]);
const items = z.array(z.unknown()).max(64);
// OpenUI tags object schemas by identity. Each component needs its own clone, even
// when two controls deliberately expose the same positional signature.
const series = z.object({ title: label, labels: z.array(label), values: z.array(z.number()), unit });
const progress = z.object({ label, value: z.number(), max: z.number(), unit });
const range = z.object({
  value: reactive(z.number()), label, min: z.number(), max: z.number(), step: z.number().optional(), unit,
});
const choice = z.object({ value: reactive(z.string()), label, options: z.array(label).min(1).max(32) });

const line = "flex min-w-0 items-center justify-between gap-3";
const input = "min-w-0 rounded-md border border-border bg-surface px-2.5 py-1.5 text-fg focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 max-md:text-base";
const column = "grid grid-cols-1 content-start gap-4";

// The SDK omits unresolved references, then keys arrays by current index. Key
// each child before handing it to the SDK so insertions don't steal a draft,
// focus or a chart's open details. A statement may appear more than once.
function Children({ items, render, rail }: { items: unknown[]; rail?: boolean; render: (item: unknown) => ReactNode }) {
  const deferred = useContext(DeferredContext);
  const occurrences = new Map<string, number>();
  return items.map((item, i) => {
    const { componentId, statementId } = (item ?? {}) as { componentId?: string; statementId?: string };
    const id = componentId ?? statementId;
    if (!id) return <Fragment key={i}>{render(item)}</Fragment>;
    if (deferred.includes(id)) return null;
    const n = occurrences.get(id) ?? 0;
    occurrences.set(id, n + 1);
    const key = id + ":" + n;
    // Only direct secondary readings share a row. Keep the wrapper and its
    // key stable even as a new sibling resolves during streaming.
    if (rail) {
      const metric = (item as { typeName?: string }).typeName === "Metric";
      return <div key={key} className="min-w-0" data-reading={metric || undefined}
        style={{ flex: metric ? "1 1 7rem" : "1 1 100%" }}>{render(item)}</div>;
    }
    return <Fragment key={key}>{render(item)}</Fragment>;
  });
}

function layout(name: string, style: string) {
  return defineComponent({
    name, description: "Group of local components", props: z.object({ items }),
    component: ({ props, renderNode }) => <div className={style}><Children items={props.items} render={renderNode} /></div>,
  });
}

function copy(name: string, style: string) {
  return defineComponent({
    name, description: "Plain text", props: z.object({ text: value }),
    component: ({ props }) => typeof props.text === "string" || typeof props.text === "number" ?
      <div className={style}>{props.text}</div> : null,
  });
}

function NumericInput({ current, min, max, step, label, change }: {
  current: number; min: number; max: number; step: number; label: string; change: (n: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input type="number" className={input + " w-32 tabular-nums"} inputMode="decimal" aria-label={label} min={min} max={max} step={step}
      value={draft ?? current} onBlur={() => setDraft(null)}
      onChange={({ currentTarget: input }) => {
        setDraft(input.value);
        if (input.validity.valid && Number.isFinite(input.valueAsNumber)) change(input.valueAsNumber);
      }} />
  );
}

function numeric(name: "Slider" | "NumberInput") {
  return defineComponent({
    name, description: "Numeric binding", props: range.clone(),
    component: function Numeric({ props, statementId }) {
      const field = useStateField(statementId ?? name, props.value);
      const { label, min, max, step = 1, unit } = props;
      if (!field.isReactive || typeof label !== "string" || ![field.value, min, max, step].every(Number.isFinite)
        || step <= 0 || max <= min || field.value < min || field.value > max) return null;
      const suffix = typeof unit === "string" ? unit : "";
      return name === "Slider" ? (
        <label className="grid min-w-0 grid-cols-1 gap-1">
          <span className={line}><span>{label}</span><output className="rounded-sm bg-accent-soft px-2 py-0.5 font-semibold text-accent-strong tabular-nums">{field.value}{suffix}</output></span>
          <input type="range" className="oc-iui-range max-md:min-h-11" aria-label={label} min={min} max={max} step={step} value={field.value}
            style={{ "--pct": String(((field.value - min) / (max - min)) * 100) + "%" } as CSSProperties}
            aria-valuetext={field.value + suffix} onChange={(e) => field.setValue(e.currentTarget.valueAsNumber)} />
        </label>
      ) : (
        <label className={line}>
          <span>{label}</span>
          <span className="flex max-w-[60%] items-center gap-1.5">
            <NumericInput current={field.value} {...{ label, min, max, step }} change={field.setValue} />
            {suffix}
          </span>
        </label>
      );
    },
  });
}

function select(name: "Select" | "Segments") {
  return defineComponent({
    name, description: "Single option binding", props: choice.clone(),
    component: function Pick({ props, statementId }) {
      const field = useStateField(statementId ?? name, props.value);
      const { label, options } = props;
      if (!field.isReactive || typeof label !== "string" || !choice.shape.options.safeParse(options).success) return null;
      return name === "Segments" && options.length <= 6 ? (
        <div className="grid min-w-0 grid-cols-1 gap-1" role="group" aria-label={label}>
          <span>{label}</span>
          <div className="flex flex-wrap gap-1 rounded-lg bg-fg/5 p-1">{options.map((item, i) => (
            <button key={i} type="button"
              className="min-h-11 min-w-0 flex-1 basis-16 cursor-pointer rounded-md px-2 py-1.5 aria-pressed:bg-surface aria-pressed:font-semibold aria-pressed:text-accent-strong"
              aria-pressed={field.value === item}
              onClick={() => field.setValue(item)}>{item}</button>
          ))}</div>
        </div>
      ) : (
        <label className={line}>
          <span>{label}</span>
          <select className={input + " max-w-[65%] cursor-pointer"} value={field.value} onChange={(e) => field.setValue(e.target.value)}>
            {options.map((item, i) => <option key={i} value={item}>{item}</option>)}
          </select>
        </label>
      );
    },
  });
}

function check(name: "Toggle" | "Checkbox") {
  return defineComponent({
    name, description: "Boolean binding", props: z.object({ value: reactive(z.boolean()), label }),
    component: function Check({ props, statementId }) {
      const field = useStateField(statementId ?? name, props.value);
      if (!field.isReactive || typeof props.label !== "string" || typeof field.value !== "boolean") return null;
      return (
        <label className={line + " min-h-11 cursor-pointer"}>
          <span>{props.label}</span>
          {name === "Toggle" ?
            <Switch aria-label={props.label} checked={field.value} onCheckedChange={field.setValue} /> :
            <input type="checkbox" className="size-5 shrink-0 cursor-pointer accent-accent" checked={field.value}
              onChange={(e) => field.setValue(e.target.checked)} />}
        </label>
      );
    },
  });
}

export const library = createLibrary({
  root: "Col",
  functions: Object.entries(localMath).map(([name, compute]) => defineFunction({
    name, description: "Local scalar math", params: z.object({ value: z.number() }),
    fn: ({ value }) => Number.isFinite(value) ? compute(value) : Number.NaN,
  })),
  components: [
    defineComponent({
      name: "Experiment", description: "Inputs and results alongside a visual",
      props: z.object({ controls: items, views: items }),
      component: ({ props, renderNode }) => (
        <div className="grid min-w-0 grid-cols-1 items-start gap-4 @[560px]:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <div className="@container flex min-w-0 flex-wrap content-start gap-3" data-oui-controls="">
            <Children items={props.controls} render={renderNode} rail />
          </div>
          <div className={column + " @container"}><Children items={props.views} render={renderNode} /></div>
        </div>
      ),
    }),
    defineComponent({
      name: "Diagram", description: "Bound vector diagram",
      props: z.object({ title: label, marks: z.array(z.unknown()).max(24), note: label.optional() }),
      component: ({ props }) => <Diagram {...props} />,
    }),
    layout("Col", column),
    layout("Row", "flex flex-wrap items-stretch gap-2 [&>*]:min-w-0 [&>*]:flex-1 [&>*]:basis-28"),
    layout("Card", column + " rounded-xl border border-border p-3"),
    defineComponent({
      name: "Grid", description: "Responsive grid", props: z.object({ items, columns: z.number().optional() }),
      component: ({ props, renderNode }) => (
        <div className={column + (props.columns === 3 ? " @[460px]:grid-cols-3" : " @[380px]:grid-cols-2")}>
          <Children items={props.items} render={renderNode} />
        </div>
      ),
    }),
    defineComponent({
      name: "AdaptiveLayout", description: "Compose a responsive group by intent",
      props: z.object({
        items: z.array(z.unknown()).max(MAX_COMPONENTS), layout: layoutMode.optional(),
        columns: z.number().optional(), title: label.optional(),
      }),
      component: ({ props, renderNode }) => !Array.isArray(props.items) ? null : (
        <AdaptiveLayout {...props} heading={props.title}>
          <Children items={props.items} render={renderNode} />
        </AdaptiveLayout>
      ),
    }),
    defineComponent({
      name: "DataView", description: "Choose a view from the data and its meaning",
      props: series.extend({ intent: z.enum(["time", "share", "compare"]).optional() }),
      component: ({ props }) => {
        const { title, labels, values, intent } = props;
        if (!Array.isArray(labels) || !Array.isArray(values) || !labels.length || labels.length !== values.length ||
          !values.every(Number.isFinite) || labels.some(l => typeof l !== "string" || !l.trim())) {
          return <div className="text-meta text-muted">数据与标签不匹配，暂时无法展示。</div>;
        }
        if (values.length === 1) return <Metric label={labels[0]} value={values[0]} unit={props.unit} note={title} />;
        if (intent === "time") return <Trend {...props} />;
        if (intent === "share" && values.length <= 6 && values.every(v => v >= 0) && values.some(v => v > 0)) {
          return <Breakdown {...props} />;
        }
        return <Bars {...props} />;
      },
    }),
    copy("Title", "text-title font-semibold"), copy("Text", "text-body"),
    copy("Caption", "text-meta text-muted"),
    copy("Badge", "justify-self-start rounded-full bg-accent-soft px-2 py-0.5 text-meta text-accent-strong"),
    defineComponent({
      name: "Outcome", description: "One key result and what it means",
      props: z.object({ label, value, unit, detail: label.optional(),
        tone: z.enum(["accent", "green", "amber", "red"]).optional() }),
      component: ({ props }) => <Outcome {...props} />,
    }),
    defineComponent({
      name: "Metric", description: "Key figure", props: z.object({ label, value, unit, note: label.optional() }),
      component: ({ props }) => <Metric {...props} />,
    }),
    defineComponent({
      name: "Meter", description: "Progress", props: progress.clone(),
      component: ({ props }) => <Meter {...props} />,
    }),
    defineComponent({
      name: "UnitGrid", description: "Count discrete units", props: progress.clone(),
      component: ({ props }) => <UnitGrid {...props} />,
    }),
    defineComponent({ name: "Trend", description: "Line", props: series.clone(), component: ({ props }) => <Trend {...props} /> }),
    defineComponent({ name: "Bars", description: "Bars", props: series.clone(), component: ({ props }) => <Bars {...props} /> }),
    defineComponent({ name: "Breakdown", description: "Selectable parts of a whole", props: series.clone(), component: ({ props }) => <Breakdown {...props} /> }),
    walkthrough, compareTrend, playback, scenario, mediaCanvas,
    timeline, dragDiagram, scene3D, visualSheet, lab, cinema, science, scienceBoard,
    numeric("Slider"), numeric("NumberInput"), select("Select"), select("Segments"), check("Toggle"), check("Checkbox"),
    defineComponent({
      name: "ResetButton", description: "Restore this block", props: z.object({ label }),
      component: function Reset({ props }) {
        const reset = useContext(ResetContext);
        return <button type="button" className="min-h-11 cursor-pointer justify-self-start rounded-md border border-border bg-surface px-3 text-meta hover:bg-accent-soft" onClick={reset}>{typeof props.label === "string" ? props.label : "重置"}</button>;
      },
    }),
  ],
});

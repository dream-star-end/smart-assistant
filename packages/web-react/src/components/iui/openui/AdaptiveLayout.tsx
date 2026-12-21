import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { z } from "zod";
import { designIntent, normalizeDesignPlan, planLayout } from "./designPlan";
import { evaluateDesignPlan } from "./quality";

export const layoutMode = z.enum(["auto", "stack", "split", "grid", ...designIntent.options]);
type Mode = z.infer<typeof layoutMode>;
const gaps = { compact: "gap-2", comfortable: "gap-3", spacious: "gap-4" };
const columns = {
  1: "grid-cols-1",
  2: "grid-cols-1 @[480px]:grid-cols-2",
  3: "grid-cols-1 @[400px]:grid-cols-2 @[660px]:grid-cols-3",
};

// Match intent to the actual direct children; never rewrite source, values or their order.
export function compose(items: unknown[], layout: Mode, count?: number, heading?: string) {
  const names = items.map(item => (item as { typeName?: string } | null)?.typeName ?? "Text");
  const readings = names.every(n => ["Metric", "Meter", "UnitGrid"].includes(n));
  const paired = names.length === 2 && names[0] === names[1];
  const inferred = readings ? "explore" : paired ? "compare" : "explain";
  const plan = normalizeDesignPlan({
    version: 1, title: heading, components: names,
    intent: layout === "split" ? "compare" : layout === "grid" ? "explore" :
      designIntent.safeParse(layout).success ? layout : inferred,
    density: readings ? "compact" : names.includes("Diagram") ? "spacious" : "comfortable",
  });
  if (!plan) return null;
  const report = evaluateDesignPlan({ ...plan, components: names });
  const proposed = planLayout(plan);
  const ideal = readings && names.length === 3 ? 3 : proposed.columns;
  const wanted = count === 1 || count === 2 || count === 3 ? count : ideal;
  const wide = names.some(n => ["MediaCanvas", "Scenario", "Experiment", "Walkthrough", "Scene3D", "DragDiagram", "Timeline", "VisualSheet", "Lab", "Cinema", "Science", "ScienceBoard"].includes(n));
  const size = !report.ok || report.score < 100 || wide || layout === "stack" ? 1 : Math.min(names.length, wanted);
  return { plan, report, size: size === 3 ? 3 as const : size === 2 ? 2 as const : 1 as const };
}

export function AdaptiveLayout({ children, items, layout = "auto", columns: count, heading }: {
  children: ReactNode; items: unknown[]; layout?: Mode; columns?: number; heading?: string;
}) {
  const mode = layoutMode.safeParse(layout).data ?? "auto";
  const result = compose(items, mode, count, heading);
  const grid = useRef<HTMLDivElement>(null);
  const [repaired, setRepaired] = useState(false);
  const size = repaired ? 1 : result?.size ?? 1;
  // One local correction only. No screenshot, re-prompt, program mutation or focus loss.
  useLayoutEffect(() => {
    const node = grid.current;
    if (!node || size === 1 || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => {
      const overflows = (el: Element) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1;
      if (overflows(node) || Array.from(node.children).some(overflows)) {
        observer.disconnect();
        setRepaired(true);
      }
    });
    observer.observe(node);
    for (const child of Array.from(node.children)) observer.observe(child);
    return () => observer.disconnect();
  }, [size, items.length]);
  const tone = result?.plan.intent === "compare" ? "border-accent-strong" : "border-border-strong";
  return (
    <section className="grid min-w-0 grid-cols-1 gap-3" data-oui-adaptive-layout={mode}
      data-intent={result?.plan.intent} data-quality={result?.report.score} data-repaired={repaired || undefined}>
      {result?.plan.title && (
        <h3 className={"m-0 border-s-2 ps-2 text-section font-semibold wrap-anywhere " + tone}>{result.plan.title}</h3>
      )}
      <div ref={grid} className={"grid min-w-0 items-start " + gaps[result?.plan.density ?? "comfortable"] + " " + columns[size]}
        data-oui-adaptive-grid="" data-columns={size}>
        {children}
      </div>
    </section>
  );
}

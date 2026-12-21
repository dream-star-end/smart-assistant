import { defineComponent } from "@openuidev/react-lang";
import { z } from "zod";
import type { CSSProperties, ReactNode } from "react";

const items = z.array(z.unknown()).min(1).max(32);
const mode = z.enum(["auto", "stack", "split", "grid"]);
const title = z.string().max(240).optional();

/**
 * Host-owned semantic layout. The model chooses intent (auto/stack/split/grid),
 * while CSS owns the actual responsive geometry. This keeps layout decisions
 * compact in the OpenUI program and prevents model-supplied CSS from reaching
 * the DOM.
 */
export function AdaptiveLayout({
  children,
  layout = "auto",
  columns = 2,
  heading,
}: {
  children: ReactNode;
  layout?: z.infer<typeof mode>;
  columns?: number;
  heading?: string;
}) {
  const safeColumns = Number.isInteger(columns) && columns >= 1 && columns <= 3 ? columns : 2;
  const safeLayout = mode.safeParse(layout).success ? layout : "auto";
  const gridClass = safeLayout === "stack"
    ? "grid-cols-1"
    : safeColumns === 3
      ? "grid-cols-1 @[680px]:grid-cols-3"
      : "grid-cols-1 @[560px]:grid-cols-2";
  return (
    <section className="grid min-w-0 gap-3" data-oui-adaptive-layout={safeLayout}>
      {typeof heading === "string" && heading.trim() && (
        <h3 className="m-0 text-section font-semibold wrap-anywhere">{heading.trim().slice(0, 240)}</h3>
      )}
      <div
        className={`grid min-w-0 gap-3 ${gridClass}`}
        data-oui-adaptive-grid=""
        data-columns={safeColumns}
        style={{ "--oui-columns": safeColumns } as CSSProperties}
      >
        {children}
      </div>
    </section>
  );
}

export const adaptiveLayout = defineComponent({
  name: "AdaptiveLayout",
  description: "Responsive semantic layout chosen by intent",
  props: z.object({ items, layout: mode.optional(), columns: z.number().optional(), title }),
  component: ({ props, renderNode }) => (
    <AdaptiveLayout layout={props.layout} columns={props.columns} heading={props.title}>
      {props.items.map((item, index) => <div key={index} className="min-w-0">{renderNode(item)}</div>)}
    </AdaptiveLayout>
  ),
});

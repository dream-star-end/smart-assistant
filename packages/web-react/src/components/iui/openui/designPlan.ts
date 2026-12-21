import { z } from "zod";

// limit-registered: web.openui.max_design_components
export const MAX_COMPONENTS = 32;
// limit-registered: web.openui.max_design_text
const MAX_TEXT = 240;

export const designIntent = z.enum(["answer", "compare", "explore", "explain", "create"]);
export const density = z.enum(["compact", "comfortable", "spacious"]);
const component = z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,47}$/);
export const designPlanSchema = z.object({
  version: z.literal(1),
  intent: designIntent,
  density,
  title: z.string().max(MAX_TEXT).optional(),
  components: z.array(component).min(1).max(MAX_COMPONENTS),
  responsive: z.boolean().default(true),
  reducedMotion: z.boolean().default(true),
}).strict();

export type DesignPlan = z.infer<typeof designPlanSchema>;

export function normalizeDesignPlan(input: unknown): DesignPlan | null {
  const parsed = designPlanSchema.safeParse(input);
  if (!parsed.success) return null;
  return {
    ...parsed.data,
    title: parsed.data.title?.trim() || undefined,
    components: [...new Set(parsed.data.components)],
  };
}

export function planLayout(plan: Pick<DesignPlan, "intent" | "density">) {
  if (plan.intent === "compare") return { layout: "split" as const, columns: 2 };
  if (plan.intent === "explore") return { layout: "grid" as const, columns: 2 };
  return { layout: "stack" as const, columns: 1 };
}

// A sparse, local seed. Only declared scalar bindings can survive a remount.
// The compiler limits the number of slots, so valid edits are never truncated.
export function stateDiff(previous: Record<string, unknown>, next: Record<string, unknown>) {
  const diff: Record<string, unknown> = {};
  for (const key of Object.keys(previous)) {
    if (!/^\$[A-Za-z_]\w*$/.test(key) || !Object.hasOwn(next, key)) continue;
    const value = next[key];
    if (typeof previous[key] !== typeof value || Object.is(previous[key], value)) continue;
    if (typeof value === "boolean" || Number.isFinite(value) || (typeof value === "string" && value.length <= MAX_TEXT)) {
      diff[key] = value;
    }
  }
  return diff;
}

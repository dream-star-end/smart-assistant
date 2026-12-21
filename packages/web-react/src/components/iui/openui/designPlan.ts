import { z } from "zod";

// limit-registered: web.openui.max_design_components
const MAX_COMPONENTS = 32;
// limit-registered: web.openui.max_design_text
const MAX_TEXT = 240;

export const designIntent = z.enum(["answer", "compare", "explore", "explain", "create"]);
export const density = z.enum(["compact", "comfortable", "spacious"]);
export const designPlanSchema = z.object({
  version: z.literal(1),
  intent: designIntent,
  density,
  title: z.string().max(MAX_TEXT).optional(),
  components: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/)).max(MAX_COMPONENTS),
  responsive: z.boolean().default(true),
  reducedMotion: z.boolean().default(true),
});

export type DesignPlan = z.infer<typeof designPlanSchema>;

/** Keep the model-facing plan semantic and deterministic; never include DOM/CSS. */
export function normalizeDesignPlan(input: unknown): DesignPlan | null {
  const parsed = designPlanSchema.safeParse(input);
  if (!parsed.success) return null;
  return {
    ...parsed.data,
    title: parsed.data.title?.trim().slice(0, MAX_TEXT) || undefined,
    components: [...new Set(parsed.data.components)].slice(0, MAX_COMPONENTS),
    responsive: parsed.data.responsive !== false,
    reducedMotion: parsed.data.reducedMotion !== false,
  };
}

export function planLayout(plan: Pick<DesignPlan, "intent" | "density">) {
  if (plan.intent === "compare") return { layout: "split" as const, columns: 2 };
  if (plan.intent === "explore") return { layout: "grid" as const, columns: 2 };
  if (plan.density === "spacious") return { layout: "stack" as const, columns: 1 };
  return { layout: "auto" as const, columns: 2 };
}

/** Compact state envelope for follow-up turns; unchanged values are omitted. */
export function stateDiff(previous: Record<string, unknown>, next: Record<string, unknown>) {
  const diff: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(next)) {
    if (!/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(key)) continue;
    if (!Object.is(previous[key], value)) diff[key] = value;
  }
  return diff;
}

export function compactUiContext(input: {
  plan?: unknown;
  changedState?: Record<string, unknown>;
  capabilities?: readonly string[];
}) {
  const plan = normalizeDesignPlan(input.plan);
  return {
    plan,
    state: Object.fromEntries(Object.entries(input.changedState ?? {}).slice(0, 64)),
    capabilities: [...new Set((input.capabilities ?? []).filter((x) => /^[A-Za-z][A-Za-z0-9]*$/.test(x)))].slice(0, MAX_COMPONENTS),
  };
}

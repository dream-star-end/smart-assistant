import { designPlanSchema } from "./designPlan";

export type QualityIssue = { code: string; message: string; severity: "error" | "warning" };
export type QualityReport = { ok: boolean; score: number; issues: QualityIssue[]; estimatedContextBytes: number };

// Evaluate before compacting duplicate child names. The score is structural,
// never a promise that arbitrary content looks good or a substitute for ACLs.
export function evaluateDesignPlan(input: unknown): QualityReport {
  const issues: QualityIssue[] = [];
  const parsed = designPlanSchema.safeParse(input);
  if (!parsed.success) return { ok: false, score: 0, issues: [{ code: "schema", message: "设计计划无效", severity: "error" }], estimatedContextBytes: 0 };
  const plan = parsed.data;
  if (plan.components.length > 24) issues.push({ code: "complexity", message: "组件密度过高", severity: "warning" });
  if (!plan.responsive) issues.push({ code: "responsive", message: "未启用响应式布局", severity: "warning" });
  if (!plan.reducedMotion) issues.push({ code: "motion", message: "未启用动效降级", severity: "warning" });
  const estimatedContextBytes = new TextEncoder().encode(JSON.stringify(plan)).length;
  return { ok: true, score: 100 - issues.length * 10, issues, estimatedContextBytes };
}

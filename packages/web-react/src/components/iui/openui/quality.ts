import { designPlanSchema, type DesignPlan } from "./designPlan";

export type QualityIssue = { code: string; message: string; severity: "error" | "warning" };
export type QualityReport = { ok: boolean; score: number; issues: QualityIssue[]; estimatedContextBytes: number };

const forbidden = /(?:<\/?(?:script|style|svg)\b|javascript:|smil|@keyframes|url\s*\()/i;

/** Deterministic pre-render checks; screenshot/VLM checks remain an optional outer layer. */
export function evaluateDesignPlan(input: unknown): QualityReport {
  const issues: QualityIssue[] = [];
  const parsed = designPlanSchema.safeParse(input);
  if (!parsed.success) return { ok: false, score: 0, issues: [{ code: "schema", message: "设计计划不符合受约束 schema", severity: "error" }], estimatedContextBytes: 0 };
  const plan: DesignPlan = parsed.data;
  const text = JSON.stringify(plan);
  if (forbidden.test(text)) issues.push({ code: "unsafe", message: "计划包含被禁止的脚本、SVG 或自由 CSS", severity: "error" });
  if (plan.components.length > 24) issues.push({ code: "complexity", message: "组件数量接近复杂度上限", severity: "warning" });
  if (!plan.responsive) issues.push({ code: "responsive", message: "未启用响应式布局", severity: "warning" });
  if (!plan.reducedMotion) issues.push({ code: "motion", message: "未启用 reduced-motion 默认策略", severity: "warning" });
  const estimatedContextBytes = new TextEncoder().encode(text).length;
  if (estimatedContextBytes > 4096) issues.push({ code: "context", message: "设计计划过大，应仅传递语义和状态差异", severity: "warning" });
  const score = Math.max(0, 100 - issues.reduce((n, issue) => n + (issue.severity === "error" ? 60 : 10), 0));
  return { ok: !issues.some((issue) => issue.severity === "error"), score, issues, estimatedContextBytes };
}

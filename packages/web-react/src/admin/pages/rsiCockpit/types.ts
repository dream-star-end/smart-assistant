/**
 * 管理后台「RSI 评测闭环」视图类型、语义展示映射与格式化纯函数（零裸色，全部走语义 tone）。
 */
import type {
  RsiCockpitHealthView,
  RsiCockpitOverviewResponse,
  RsiEvalCaseView,
  RsiEvalSeverity,
  RsiExamGuardRuleView,
  RsiExamGuardStatusView,
  RsiExamTamperCategory,
  RsiHarborHistoryView,
  RsiHarborRunSummaryView,
  RsiHealthStatus,
  RsiParetoPointView,
  RsiParetoSummaryView,
  RsiRuntimeEventBusView,
  RsiTunableKnobView,
  RsiWindowDays,
} from "../../../lib/api/rsiCockpitApi";

export type {
  RsiCockpitHealthView,
  RsiCockpitOverviewResponse,
  RsiEvalCaseView,
  RsiEvalSeverity,
  RsiExamGuardRuleView,
  RsiExamGuardStatusView,
  RsiExamTamperCategory,
  RsiHarborHistoryView,
  RsiHarborRunSummaryView,
  RsiHealthStatus,
  RsiParetoPointView,
  RsiParetoSummaryView,
  RsiRuntimeEventBusView,
  RsiTunableKnobView,
  RsiWindowDays,
};

export type RsiSemanticTone = "neutral" | "accent" | "success" | "warning" | "danger" | "info";

export interface RsiCockpitViewProps {
  data: RsiCockpitOverviewResponse | null;
  windowDays: RsiWindowDays;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  onWindowDaysChange: (days: RsiWindowDays) => void;
  onRefresh: () => void;
  pageTitle?: string;
  pageDesc?: string;
}

export const HEALTH_STATUS_META: Record<
  RsiHealthStatus,
  { label: string; tone: RsiSemanticTone; hint: string }
> = {
  healthy: {
    label: "闭环健康",
    tone: "success",
    hint: "统计窗口内无待转化故障模式，守卫全绿",
  },
  attention: {
    label: "待转化事故",
    tone: "warning",
    hint: "存在近期失败/放弃事故模式，已脱敏生成不可变考题候选",
  },
  degraded: {
    label: "降级只读",
    tone: "info",
    hint: "product_friction_events 暂不可用，已优雅降级为空队列",
  },
};

export const SEVERITY_META: Record<RsiEvalSeverity, { label: string; tone: RsiSemanticTone }> = {
  critical: { label: "关键", tone: "danger" },
  high: { label: "高优", tone: "warning" },
  medium: { label: "常规", tone: "info" },
};

export const GUARD_CATEGORY_META: Record<
  RsiExamTamperCategory,
  { label: string; tone: RsiSemanticTone }
> = {
  eval_suite: { label: "考题冻结", tone: "danger" },
  metrics_registry: { label: "指标只读", tone: "danger" },
  a0_protected: { label: "A0 红线", tone: "warning" },
  prod_forbidden: { label: "生产隔离", tone: "danger" },
  invalid_path: { label: "路径安全", tone: "warning" },
};

export const PARETO_STATUS_META: Record<
  RsiParetoPointView["status"],
  { label: string; tone: RsiSemanticTone }
> = {
  frontier: { label: "Pareto 前沿", tone: "success" },
  dominated: { label: "被支配", tone: "neutral" },
  disqualified: { label: "守卫拒收", tone: "danger" },
};

export function formatInteger(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

export function formatPassRatePct(rate: number): string {
  if (!Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

export function formatPctOrDash(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${value.toFixed(1)}%`;
}

export function formatLatencyMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  return `${Math.round(ms).toLocaleString("en-US")} ms`;
}

export function formatCostUsd(costUsd: number): string {
  if (!Number.isFinite(costUsd)) return "—";
  return `$${costUsd.toFixed(4)}`;
}

export function shortSha(sha: string | null | undefined): string {
  if (!sha) return "unknown";
  return sha.length > 10 ? sha.slice(0, 10) : sha;
}

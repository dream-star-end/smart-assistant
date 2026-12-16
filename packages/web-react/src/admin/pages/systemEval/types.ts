/**
 * 管理后台「系统量化评估」只读视图类型、语义展示映射与格式化纯函数（零裸色，全部走语义 tone）。
 */
import type {
  SystemEvalBaselineManifest,
  SystemEvalBaselineStatus,
  SystemEvalCategory,
  SystemEvalDataHealth,
  SystemEvalDirection,
  SystemEvalGateHealth,
  SystemEvalGovernanceTier,
  SystemEvalLimitHitRow,
  SystemEvalMetricRow,
  SystemEvalMetricStatus,
  SystemEvalOverviewResponse,
  SystemEvalSummary,
  SystemEvalWindowDays,
} from "../../../lib/api/systemEvalApi";

export type {
  SystemEvalBaselineManifest,
  SystemEvalBaselineStatus,
  SystemEvalCategory,
  SystemEvalDataHealth,
  SystemEvalDirection,
  SystemEvalGateHealth,
  SystemEvalGovernanceTier,
  SystemEvalLimitHitRow,
  SystemEvalMetricRow,
  SystemEvalMetricStatus,
  SystemEvalOverviewResponse,
  SystemEvalSummary,
  SystemEvalWindowDays,
};

export type SystemEvalSemanticTone =
  | "neutral"
  | "accent"
  | "success"
  | "warning"
  | "danger"
  | "info";

export interface SystemEvalViewProps {
  data: SystemEvalOverviewResponse | null;
  windowDays: SystemEvalWindowDays;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  onWindowDaysChange: (days: SystemEvalWindowDays) => void;
  onRefresh: () => void;
  onExportJson: () => void;
  pageTitle?: string;
  pageDesc?: string;
}

export const CATEGORY_LABELS: Record<SystemEvalCategory, string> = {
  os_perf: "OS 性能",
  extensibility: "扩展性",
  safety: "安全边界",
  reliability: "可靠性",
  observability: "可观测性",
  dev_velocity: "研发效率",
  rsi: "自进化 (RSI)",
};

export const GOVERNANCE_TIER_META: Record<
  SystemEvalGovernanceTier,
  { label: string; shortLabel: string; tone: SystemEvalSemanticTone; desc: string }
> = {
  hard_gate: {
    label: "Hard Gate",
    shortLabel: "硬阻断门",
    tone: "danger",
    desc: "不达标即机械阻断合入或发版",
  },
  trend_guardrail: {
    label: "Trend Guardrail",
    shortLabel: "趋势护栏",
    tone: "warning",
    desc: "监测回退趋势并触发限期治理",
  },
  pure_telemetry: {
    label: "Pure Telemetry",
    shortLabel: "纯观测",
    tone: "info",
    desc: "仅沉淀基线与长期趋势，不阻断研发流",
  },
};

export const METRIC_STATUS_META: Record<
  SystemEvalMetricStatus,
  { label: string; tone: SystemEvalSemanticTone }
> = {
  ok: { label: "达标", tone: "success" },
  warn: { label: "预警", tone: "warning" },
  breach: { label: "越线", tone: "danger" },
  pending: { label: "B0 待采", tone: "neutral" },
};

export const DIRECTION_LABELS: Record<SystemEvalDirection, string> = {
  lower_is_better: "越低越好",
  higher_is_better: "越高越好",
  exact_target: "精确目标",
};

export function formatInteger(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

export function formatMetricValue(value: number | null, unit: string): string {
  if (value === null || !Number.isFinite(value)) return "—";
  const rounded = Number.isInteger(value)
    ? value.toLocaleString("en-US")
    : value.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (!unit) return rounded;
  return unit === "%" ? `${rounded}%` : `${rounded} ${unit}`;
}

export function formatPctValue(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "待采集";
  return `${value.toFixed(1)}%`;
}

export function formatDeltaPct(deltaPct: number | null): string {
  if (deltaPct === null || !Number.isFinite(deltaPct)) return "—";
  return `${deltaPct > 0 ? "+" : ""}${deltaPct.toFixed(1)}%`;
}

export function deltaToneClass(deltaPct: number | null, direction: SystemEvalDirection): string {
  if (deltaPct === null || !Number.isFinite(deltaPct)) return "text-faint";
  if (Math.abs(deltaPct) < 0.05) return "text-muted";
  if (direction === "lower_is_better") return deltaPct < 0 ? "text-success" : "text-danger";
  if (direction === "higher_is_better") return deltaPct > 0 ? "text-success" : "text-danger";
  return "text-warning";
}

export function limitActionTone(actionTaken: string): SystemEvalSemanticTone {
  const key = actionTaken.toLowerCase();
  if (key.includes("fail") || key.includes("reject") || key.includes("block")) return "danger";
  if (key.includes("backpressure") || key.includes("throttle") || key.includes("truncate")) {
    return "warning";
  }
  if (key.includes("artifact") || key.includes("paginate") || key.includes("ref")) return "info";
  return "neutral";
}

export function shortCommit(sha: string): string {
  const trimmed = sha.trim();
  if (!trimmed) return "—";
  return trimmed.length > 10 ? trimmed.slice(0, 10) : trimmed;
}

export function sharePct(part: number, total: number): number {
  return total <= 0 ? 0 : Math.round((part / total) * 100);
}

export function recoveryRateTone(rate: number | null): "neutral" | "success" | "warning" | "danger" {
  if (rate === null || !Number.isFinite(rate)) return "neutral";
  if (rate >= 95) return "success";
  if (rate >= 85) return "warning";
  return "danger";
}

export function evaluateHealthMetricTone(
  value: number | null,
  opts: { lowerIsBetter?: boolean; goodThreshold: number; warnThreshold: number },
): { tone: "success" | "warning" | "danger" | "neutral"; statusText: string } {
  if (value === null || !Number.isFinite(value)) {
    return { tone: "neutral", statusText: "待采集" };
  }
  if (opts.lowerIsBetter) {
    if (value <= opts.goodThreshold) return { tone: "success", statusText: "健康" };
    if (value <= opts.warnThreshold) return { tone: "warning", statusText: "偏高" };
    return { tone: "danger", statusText: "告警" };
  }
  if (value >= opts.goodThreshold) return { tone: "success", statusText: "健康" };
  if (value >= opts.warnThreshold) return { tone: "warning", statusText: "需关注" };
  return { tone: "danger", statusText: "不足" };
}

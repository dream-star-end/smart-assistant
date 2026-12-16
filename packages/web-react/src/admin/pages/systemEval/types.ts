/**
 * 管理后台「系统量化评估」只读视图类型与语义展示映射（零裸色，全部走语义 tone）。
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

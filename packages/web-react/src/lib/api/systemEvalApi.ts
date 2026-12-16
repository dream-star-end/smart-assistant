/**
 * 管理后台「系统量化评估」只读 API 客户端（V6.2 Wave 0 · Track 4）。
 *
 * 严格复用 `packages/web-react/src/lib/api/http.ts` 唯一认证通道 `fetchAuthenticatedJson`，
 * 自动继承 Bearer 鉴权、透明 refresh singleflight、epoch fence 与 ApiError 解包。
 */
import type { AuthSession } from "../types";
import { fetchAuthenticatedJson } from "./http";

export type SystemEvalCategory =
  | "os_perf"
  | "extensibility"
  | "safety"
  | "reliability"
  | "observability"
  | "dev_velocity"
  | "rsi";

export type SystemEvalGovernanceTier =
  | "hard_gate"
  | "trend_guardrail"
  | "pure_telemetry";

export type SystemEvalDirection =
  | "lower_is_better"
  | "higher_is_better"
  | "exact_target";

export type SystemEvalBaselineStatus = "measured" | "B0_pending";

export type SystemEvalMetricStatus = "ok" | "warn" | "breach" | "pending";

export type SystemEvalWindowDays = 7 | 30;

export interface SystemEvalMetricRow {
  id: string;
  category: SystemEvalCategory;
  name: string;
  unit: string;
  governanceTier: SystemEvalGovernanceTier;
  direction: SystemEvalDirection;
  baselineStatus: SystemEvalBaselineStatus;
  baselineValue: number | null;
  currentValue: number | null;
  deltaPct: number | null;
  sampleCount: number;
  targetLabel: string;
  remediation: string;
  status: SystemEvalMetricStatus;
}

export interface SystemEvalBaselineManifest {
  commitSha: string;
  capturedAt: string;
  registryVersion: string;
  metricCount: number;
}

export interface SystemEvalSummary {
  measuredCount: number;
  b0PendingCount: number;
  warnCount: number;
  breachCount: number;
  turnCountWindow: number;
  autoRecoveryRatePct: number | null;
  otherReasonCount: number;
  blankViewportCount: number;
  wsDetachedAbandonedCount: number;
}

export interface SystemEvalGateHealth {
  totalHardLimitsBaseline: number | null;
  gateRulesCount: number;
  hardGateCount: number;
  trendGuardrailCount: number;
  pureTelemetryCount: number;
  sunsetRuleDays: number;
}

export interface SystemEvalLimitHitRow {
  limitId: string;
  category: string;
  hits: number;
  actionTaken: string;
  lastHitAt: string | null;
}

export interface SystemEvalDataHealth {
  traceLinkedPct: number | null;
  unknownErrorPct: number | null;
  explicitModelVerifiedPct: number | null;
  notes: string[];
}

export interface SystemEvalOverviewResponse {
  schemaVersion: 1;
  generatedAt: string;
  windowDays: number;
  baselineManifest: SystemEvalBaselineManifest;
  summary: SystemEvalSummary;
  metrics: SystemEvalMetricRow[];
  gateHealth: SystemEvalGateHealth;
  limitHitsTop: SystemEvalLimitHitRow[];
  dataHealth: SystemEvalDataHealth;
}

export const SYSTEM_EVAL_OVERVIEW_PATH = "/api/admin/system-eval/overview";

export const SYSTEM_EVAL_WINDOWS: readonly SystemEvalWindowDays[] = [7, 30];

export function normalizeSystemEvalWindowDays(windowDays?: number): SystemEvalWindowDays {
  return windowDays === 30 ? 30 : 7;
}

export function buildSystemEvalOverviewUrl(windowDays: SystemEvalWindowDays = 7): string {
  const normalized = normalizeSystemEvalWindowDays(windowDays);
  return `${SYSTEM_EVAL_OVERVIEW_PATH}?windowDays=${normalized}`;
}

export interface GetSystemEvalOverviewOptions {
  windowDays?: SystemEvalWindowDays;
  signal?: AbortSignal;
}

/** 读取系统量化评估总览（支持 7d / 30d 时间窗，严格只读）。 */
export function getSystemEvalOverview(
  auth: AuthSession,
  opts: GetSystemEvalOverviewOptions = {},
): Promise<SystemEvalOverviewResponse> {
  const path = buildSystemEvalOverviewUrl(opts.windowDays ?? 7);
  return fetchAuthenticatedJson<SystemEvalOverviewResponse>(auth, path, {
    method: "GET",
    signal: opts.signal,
  });
}

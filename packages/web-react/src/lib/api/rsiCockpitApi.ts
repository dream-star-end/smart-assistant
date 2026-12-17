/**
 * 管理后台「RSI 评测闭环」只读 API 客户端（V6.2 Wave 4 · Track 4 · OCP-08）。
 *
 * 严格复用 `packages/web-react/src/lib/api/http.ts` 唯一认证通道 `fetchAuthenticatedJson`，
 * 自动继承 Bearer 鉴权、透明 refresh singleflight、epoch fence 与 ApiError 解包。
 */
import type { AuthSession } from "../types";
import { fetchAuthenticatedJson } from "./http";

export type RsiWindowDays = 7 | 30;
export type RsiEvalSeverity = "critical" | "high" | "medium";
export type RsiHealthStatus = "healthy" | "attention" | "degraded";
export type RsiExamTamperCategory =
  | "eval_suite"
  | "metrics_registry"
  | "a0_protected"
  | "prod_forbidden"
  | "invalid_path";

export interface RsiEvalCaseView {
  caseId: string;
  fingerprint: string;
  title: string;
  severity: RsiEvalSeverity;
  immutable: true;
  frozenHash: string;
  surface: string;
  stage: string;
  code: string;
  outcome: string;
  reason: string | null;
  occurrences: number;
  avgLatencyMs: number | null;
  lastSeenAt: string | null;
  reproductionSteps: string[];
  assertions: string[];
  redactedContext: {
    model: string | null;
    provider: string | null;
    tracePrefix: string | null;
    snippet: string | null;
  };
}

export interface RsiExamGuardRuleView {
  id: string;
  category: RsiExamTamperCategory;
  label: string;
  scope: string;
}

export interface RsiExamGuardStatusView {
  enforced: true;
  status: "armed";
  ruleCount: number;
  a0TouchCount: 0;
  prodIsolated: true;
  rules: RsiExamGuardRuleView[];
}

export interface RsiParetoPointView {
  candidateId: string;
  label: string;
  passRate: number;
  latencyMs: number;
  costUsd: number;
  status: "frontier" | "dominated" | "disqualified";
  dominatedBy: string | null;
  disqualificationReason: string | null;
  artifactDigest: string | null;
  knobOverrides: Record<string, number>;
}

export interface RsiParetoSummaryView {
  source: "harbor_artifacts" | "no_harbor_runs";
  frontier: RsiParetoPointView[];
  dominated: RsiParetoPointView[];
  disqualified: RsiParetoPointView[];
  recommendedId: string | null;
}

export interface RsiTunableKnobView {
  id: string;
  domain: string;
  tier: string;
  unit: string;
  onHit: string;
  owner: string;
  tunable: boolean;
  rationale: string;
  personalAdminValue: number;
  commercialTenantValue: number;
}

export interface RsiCockpitHealthView {
  status: RsiHealthStatus;
  totalFrictionEvents: number;
  failedOrAbandonedCount: number;
  autoRecoveryRatePct: number | null;
  evalQueueCount: number;
  degraded: boolean;
  notes: string[];
}

export interface RsiRuntimeEventBusView {
  stats: {
    publishedCount: number
    deliveredCount: number
    deadLetterCount: number
    subscriberCount: number
    historySize: number
  }
  recentActionTriggers: Array<{
    seq: number
    occurredAt: number
    action: string
    trigger: string
    subjectId: string
  }>
}

export interface RsiHarborRunSummaryView {
  runId: string
  executedAt: string
  dryRun: boolean
  artifactDigest: string
  persisted: boolean
  deduplicated: boolean
  artifactBytes: number
  evalCaseCount: number
  evalSuiteHash: string
  candidateCount: number
  frontierCount: number
  dominatedCount: number
  disqualifiedCount: number
  recommendedId: string | null
  tamperViolationCount: number
  tunableKnobCount: number
  degraded: boolean
}

export interface RsiHarborHistoryView {
  latest: RsiHarborRunSummaryView | null
  recentRuns: RsiHarborRunSummaryView[]
  totalRecorded: number
}

export interface RsiCockpitOverviewResponse {
  schemaVersion: 1;
  generatedAt: string;
  windowDays: RsiWindowDays;
  commitSha: string;
  health: RsiCockpitHealthView;
  examGuard: RsiExamGuardStatusView;
  evalQueue: RsiEvalCaseView[];
  pareto: RsiParetoSummaryView;
  tunableKnobs: RsiTunableKnobView[];
  eventBus?: RsiRuntimeEventBusView;
  harborHistory?: RsiHarborHistoryView;
}

export const RSI_COCKPIT_OVERVIEW_PATH = "/api/admin/rsi-cockpit/overview";

export function normalizeRsiWindowDays(windowDays?: number): RsiWindowDays {
  return windowDays === 30 ? 30 : 7;
}

export function buildRsiCockpitOverviewUrl(windowDays: RsiWindowDays = 7): string {
  return `${RSI_COCKPIT_OVERVIEW_PATH}?windowDays=${normalizeRsiWindowDays(windowDays)}`;
}

export interface GetRsiCockpitOverviewOptions {
  windowDays?: RsiWindowDays;
  signal?: AbortSignal;
}

/** 读取 RSI 评测闭环总览（支持 7d / 30d 时间窗，严格只读）。 */
export function getRsiCockpitOverview(
  auth: AuthSession,
  opts: GetRsiCockpitOverviewOptions = {},
): Promise<RsiCockpitOverviewResponse> {
  const path = buildRsiCockpitOverviewUrl(opts.windowDays ?? 7);
  return fetchAuthenticatedJson<RsiCockpitOverviewResponse>(auth, path, {
    method: "GET",
    signal: opts.signal,
  });
}

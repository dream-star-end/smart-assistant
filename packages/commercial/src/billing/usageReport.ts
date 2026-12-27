/**
 * 个人版用量报表数据层 —— GET /api/me/usage/report 的数据源。
 *
 * 与企业版 org/orgReports.ts **同范式**:summary + 按模型 + 趋势,generate_series 补零、
 * day 桶按 Asia/Shanghai、hour 桶 date_trunc('hour', NOW())、大数一律 ::text。
 * 窗口/桶语义直接复用 db/usageTrend 的 WINDOW_SPEC / trendBuckets(单一权威,**不发明第二套**)。
 *
 * 与 org 版的差异只在「scope 从 org_id 换成 user_id」+「多一段 credit_ledger 流水趋势」:
 *   - 用量三段(summary / trend / models)基础谓词 = `user_id = $1 AND status = 'success'`
 *     (与 http/handlers.ts handleGetMyUsage 的 summary 口径逐字一致),再叠加窗口条件。
 *   - 流水两段(ledger.trend / by_reason)基于 credit_ledger,谓词 = `user_id = $1`
 *     (与 handleGetMyUsage 复用的 admin/ledger.ts listLedger 个人流水口径一致,**不按 reason
 *     白名单过滤、不自创 bucket 过滤**),再叠加窗口条件。credited/debited 按 delta 正负拆分。
 *
 * user_id 由 HTTP 层从 requireAuth 的 JWT sub 推导后传入,本层**不接受**客户端传 user_id(无 IDOR)。
 */

import { query, type QueryRunner } from "../db/queries.js";
import { parseBoardProjectIdAttr, pgUsageBoardProjectSql } from "./boardProjectAttribution.js";
import {
  WINDOW_SPEC,
  trendBuckets,
  type UsageWindow,
} from "../db/usageTrend.js";

// 窗口白名单谓词/判定沿用 org 版单一权威,向 HTTP 层再导出一层(个人端不必反向依赖 org 模块)。
export { isUsageWindow, type UsageWindow } from "../db/usageTrend.js";

/** summary:四项 token + 请求数 + 名义扣费(cost_credits),全部字符串大数。 */
export interface UserUsageSummary {
  requests: string;
  input_tokens: string;
  output_tokens: string;
  cache_read_tokens: string;
  cache_write_tokens: string;
  credits: string;
}

/** 用量趋势点:桶 + 请求数 + 名义积分。 */
export interface UserUsageTrendPoint {
  bucket: string;
  /** 日桶口径下的自然日 YYYY-MM-DD（7d/30d 等于 bucket；24h 缺省）。 */
  date?: string;
  requests: string;
  credits: string;
}

/** 按模型:GROUP BY model,credits 用 cost_credits(名义口径)。 */
export interface UserModelUsage {
  model: string;
  requests: string;
  credits: string;
  input_tokens: string;
  output_tokens: string;
  cache_read_tokens: string;
  cache_write_tokens: string;
}

/** 流水趋势点:桶 + 进账(delta>0)+ 出账(-delta,delta<0)。 */
export interface UserLedgerTrendPoint {
  bucket: string;
  credited: string;
  debited: string;
}

/** 按事由(仅支出侧):reason + 出账合计。 */
export interface UserLedgerReasonRow {
  reason: string;
  debited: string;
}

export interface UserUsageReport {
  window: UsageWindow;
  summary: UserUsageSummary;
  trend: UserUsageTrendPoint[];
  models: UserModelUsage[];
  ledger: {
    trend: UserLedgerTrendPoint[];
    by_reason: UserLedgerReasonRow[];
  };
}

/**
 * 与 `trendBuckets` 完全同源的窗口下界 SQL：
 * - `day`（7d/30d）：按 Asia/Shanghai 自然日截断，覆盖含今日在内的 `points` 个自然日
 *   （`[today_shanghai - (points - 1)d 00:00 +08:00, NOW()]`）。
 * - `hour`（24h）：按服务器小时截断，覆盖含当前小时在内的 `points` 个小时桶
 *   （`[date_trunc('hour', NOW()) - (points - 1)h, NOW()]`）。
 *
 * 此前 summary/models/ledger.by_reason 用 `NOW() - spec.hours`（滚动 168h 跨 8 个自然日），
 * 而 trend 用 7 个自然日桶，导致第 -7 天的请求被计入 summary 却不在 7 天柱状图内（如 271 vs ~70）。
 * 统一窗口下界后，summary、models 与 trend 桶之和严格一致。
 */
export function usageWindowStartSql(unit: "hour" | "day", pointsParam: string): string {
  if (unit === "day") {
    return `((date_trunc('day', NOW() AT TIME ZONE 'Asia/Shanghai') - (${pointsParam}::int - 1) * INTERVAL '1 day') AT TIME ZONE 'Asia/Shanghai')`;
  }
  return `date_trunc('hour', NOW()) - (${pointsParam}::int - 1) * INTERVAL '1 hour'`;
}

const EMPTY_SUMMARY: UserUsageSummary = {
  requests: "0",
  input_tokens: "0",
  output_tokens: "0",
  cache_read_tokens: "0",
  cache_write_tokens: "0",
  credits: "0",
};

/**
 * 个人版用量报表:summary + 趋势 + 按模型 + 流水(趋势 + 按事由)。五段并发只读查询,
 * 全部 WHERE user_id=$1(无 IDOR)。用量三段吃 idx_ur_user_time (user_id, created_at DESC);
 * 流水两段吃 idx_cl_user_time (user_id, created_at DESC)。
 *
 * 窗口边界 `created_at >= NOW() - ($2::int * INTERVAL '1 hour')` 完全参数化($2=回看小时数),
 * 趋势段的窗口/桶边界则内聚在 trendBuckets 里(points 桶 + 桶下界),与 org 版逐字一致。
 */
function usageBoardExtraWhere(boardProjectId: string | null | undefined): string {
  if (boardProjectId === undefined) return "status = 'success'";
  if (boardProjectId === null || boardProjectId === "none") {
    return "status = 'success' AND board_project_id IS NULL";
  }
  const id = parseBoardProjectIdAttr(boardProjectId);
  if (!id) return "status = 'success' AND FALSE";
  return `status = 'success' AND board_project_id = '${id}'`;
}

export async function getUserUsageReport(
  userId: string,
  window: UsageWindow,
  boardProjectId?: string | null,
  runner?: QueryRunner,
): Promise<UserUsageReport> {
  const spec = WINDOW_SPEC[window];
  const windowStartSql = usageWindowStartSql(spec.trendUnit, "$2");
  const board = pgUsageBoardProjectSql(boardProjectId, 3);
  const usageWhere =
    `WHERE user_id = $1 AND status = 'success'
          AND created_at >= ${windowStartSql}${board.sql}`;
  const usageParams = [userId, spec.points, ...board.params];

  const [summaryRes, modelsRes, rawTrend, ledgerTrend, ledgerReasonRes] = await Promise.all([
    // ── summary(与 trend 共享同一窗口下界，保证 summary === sum(trend))────
    query<UserUsageSummary>(
      `SELECT COUNT(*)::text                              AS requests,
              COALESCE(SUM(input_tokens), 0)::text        AS input_tokens,
              COALESCE(SUM(output_tokens), 0)::text       AS output_tokens,
              COALESCE(SUM(cache_read_tokens), 0)::text   AS cache_read_tokens,
              COALESCE(SUM(cache_write_tokens), 0)::text  AS cache_write_tokens,
              COALESCE(SUM(cost_credits), 0)::text        AS credits
         FROM usage_records
        ${usageWhere}`,
      usageParams,
      runner,
    ),
    // ── 按模型 ─────────────────────────────────────────────────────────
    query<UserModelUsage>(
      `SELECT model,
              COUNT(*)::text                              AS requests,
              COALESCE(SUM(cost_credits), 0)::text        AS credits,
              COALESCE(SUM(input_tokens), 0)::text        AS input_tokens,
              COALESCE(SUM(output_tokens), 0)::text       AS output_tokens,
              COALESCE(SUM(cache_read_tokens), 0)::text   AS cache_read_tokens,
              COALESCE(SUM(cache_write_tokens), 0)::text  AS cache_write_tokens
         FROM usage_records
        ${usageWhere}
        GROUP BY model
        ORDER BY SUM(cost_credits) DESC, model ASC`,
      usageParams,
      runner,
    ),
    // ── 用量趋势(补零,桶语义同 org)────────────────────────────────────
    trendBuckets<UserUsageTrendPoint>({
      unit: spec.trendUnit,
      points: spec.points,
      from: "usage_records",
      scopeWhere: "user_id = $1::bigint",
      extraWhere: usageBoardExtraWhere(boardProjectId),
      scopeValue: userId,
      metrics: [
        { name: "requests", expr: "COUNT(*)" },
        { name: "credits", expr: "COALESCE(SUM(cost_credits), 0)" },
      ],
      runner,
    }),
    // ── 流水趋势(credit_ledger,credited=进账 / debited=出账)────────────
    trendBuckets<UserLedgerTrendPoint>({
      unit: spec.trendUnit,
      points: spec.points,
      from: "credit_ledger",
      scopeWhere: "user_id = $1::bigint",
      scopeValue: userId,
      metrics: [
        { name: "credited", expr: "COALESCE(SUM(delta) FILTER (WHERE delta > 0), 0)" },
        { name: "debited", expr: "COALESCE(SUM(-delta) FILTER (WHERE delta < 0), 0)" },
      ],
      runner,
    }),
    // ── 流水按事由(仅支出侧 delta<0,与 ledger.trend 同窗口下界)──────────
    query<UserLedgerReasonRow>(
      `SELECT reason,
              COALESCE(SUM(-delta), 0)::text AS debited
         FROM credit_ledger
        WHERE user_id = $1 AND delta < 0
          AND created_at >= ${windowStartSql}
        GROUP BY reason
        ORDER BY SUM(-delta) DESC, reason ASC`,
      [userId, spec.points],
      runner,
    ),
  ]);

  const trend =
    spec.trendUnit === "day"
      ? rawTrend.map((point) => ({ ...point, date: point.bucket }))
      : rawTrend;

  return {
    window,
    summary: summaryRes.rows[0] ?? EMPTY_SUMMARY,
    trend,
    models: modelsRes.rows,
    ledger: {
      trend: ledgerTrend,
      by_reason: ledgerReasonRes.rows,
    },
  };
}

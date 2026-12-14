/**
 * 企业版(P3.1 / OCV5-1176)批次 D — org 维度用量报表数据层(含按成员、按团队、按模型与趋势聚合)。
 *
 * 主口径 = `usage_records WHERE org_id = $org`(**写时打戳为权威**,批次 B 的 0112 落 org_id 列)。
 * 大数纪律:requests / tokens / credits / spent_credits / monthly_budget 一律 BIGINT ::text,
 * 绝不在 SQL/JS 里对积分金额数值化。
 */

import { query, type QueryRunner } from "../db/queries.js";
import type { OrgAvatarColor } from "./types.js";

export type UsageWindow = "24h" | "7d" | "30d";

/** window → { 回看小时数(参数化 WHERE 用),趋势桶单位 + 桶数 }。白名单,非客户端注入。 */
export const WINDOW_SPEC: Record<
  UsageWindow,
  { hours: number; trendUnit: "hour" | "day"; points: number }
> = {
  "24h": { hours: 24, trendUnit: "hour", points: 24 },
  "7d": { hours: 7 * 24, trendUnit: "day", points: 7 },
  "30d": { hours: 30 * 24, trendUnit: "day", points: 30 },
};

export function isUsageWindow(v: unknown): v is UsageWindow {
  return v === "24h" || v === "7d" || v === "30d";
}

/** 四项 token + 请求数 + 扣费(全部字符串大数)。summary / 成员 / 模型共用。 */
export interface UsageTotals {
  requests: string;
  input_tokens: string;
  output_tokens: string;
  cache_read_tokens: string;
  cache_write_tokens: string;
  credits: string;
}

export interface OrgMemberUsage extends UsageTotals {
  user_id: string;
  email: string;
  display_name: string | null;
}

export interface OrgModelUsage extends UsageTotals {
  model: string;
}

export interface OrgUsageTrendPoint {
  /** 'YYYY-MM-DD'(day)或 'MM-DD HH:00'(hour),用于 X 轴 label。 */
  bucket: string;
  requests: string;
  credits: string;
}

export interface OrgUsageByTeamRow {
  team_id: string;
  name: string;
  color: OrgAvatarColor;
  member_count: number;
  spent_credits: string;
  monthly_budget: string | null;
  request_count: number;
}

export interface OrgUsageReport {
  window: UsageWindow;
  summary: UsageTotals;
  members: OrgMemberUsage[];
  models: OrgModelUsage[];
  trend: OrgUsageTrendPoint[];
  by_team: OrgUsageByTeamRow[];
}

/** SELECT 里复用的五项聚合(FILTER 无需,窗口已在 WHERE 收窄)。 */
const TOTALS_SELECT = `
  COUNT(*)::text                                   AS requests,
  COALESCE(SUM(input_tokens), 0)::text             AS input_tokens,
  COALESCE(SUM(output_tokens), 0)::text            AS output_tokens,
  COALESCE(SUM(cache_read_tokens), 0)::text        AS cache_read_tokens,
  COALESCE(SUM(cache_write_tokens), 0)::text       AS cache_write_tokens,
  COALESCE(SUM(cost_credits), 0)::text             AS credits`;

async function queryOrgUsageByTeam(orgId: string, hours: number): Promise<OrgUsageByTeamRow[]> {
  const r = await query<{
    team_id: string;
    name: string;
    color: OrgAvatarColor;
    monthly_budget: string | null;
    member_count: string;
    spent_credits: string;
    request_count: string;
  }>(
    `WITH user_usage AS (
       SELECT user_id,
              COALESCE(SUM(cost_credits), 0) AS spent_credits,
              COUNT(*) AS request_count
         FROM usage_records
        WHERE org_id = $1::bigint
          AND created_at >= NOW() - ($2::int * INTERVAL '1 hour')
        GROUP BY user_id
     ),
     active_tm AS (
       SELECT tm.team_id, tm.user_id
         FROM org_team_members tm
         JOIN org_memberships m
           ON m.org_id = tm.org_id AND m.user_id = tm.user_id AND m.status = 'active'
        WHERE tm.org_id = $1::bigint
     )
     SELECT t.id::text AS team_id,
            t.name,
            t.color,
            t.monthly_budget::text AS monthly_budget,
            COUNT(DISTINCT active_tm.user_id)::text AS member_count,
            COALESCE(SUM(user_usage.spent_credits), 0)::text AS spent_credits,
            COALESCE(SUM(user_usage.request_count), 0)::text AS request_count
       FROM org_teams t
       LEFT JOIN active_tm ON active_tm.team_id = t.id
       LEFT JOIN user_usage ON user_usage.user_id = active_tm.user_id
      WHERE t.org_id = $1::bigint
      GROUP BY t.id, t.name, t.color, t.monthly_budget
      ORDER BY COALESCE(SUM(user_usage.spent_credits), 0) DESC, t.name ASC, t.id ASC`,
    [orgId, hours],
  );
  return r.rows.map((row) => ({
    team_id: row.team_id,
    name: row.name,
    color: row.color,
    member_count: Number(row.member_count),
    spent_credits: row.spent_credits,
    monthly_budget: row.monthly_budget,
    request_count: Number(row.request_count),
  }));
}

/**
 * org 用量报表:summary + 按成员 + 按模型 + 趋势 + 按团队(`by_team`)。
 */
export async function getOrgUsageReport(
  orgId: string,
  window: UsageWindow,
): Promise<OrgUsageReport> {
  const spec = WINDOW_SPEC[window];

  const [summaryRes, membersRes, modelsRes, trend, byTeam] = await Promise.all([
    query<UsageTotals>(
      `SELECT ${TOTALS_SELECT}
         FROM usage_records
        WHERE org_id = $1::bigint
          AND created_at >= NOW() - ($2::int * INTERVAL '1 hour')`,
      [orgId, spec.hours],
    ),
    query<OrgMemberUsage>(
      `SELECT ur.user_id::text AS user_id, u.email, u.display_name,
              ${TOTALS_SELECT}
         FROM usage_records ur
         JOIN users u ON u.id = ur.user_id
        WHERE ur.org_id = $1::bigint
          AND ur.created_at >= NOW() - ($2::int * INTERVAL '1 hour')
        GROUP BY ur.user_id, u.email, u.display_name
        ORDER BY SUM(ur.cost_credits) DESC, ur.user_id ASC`,
      [orgId, spec.hours],
    ),
    query<OrgModelUsage>(
      `SELECT model, ${TOTALS_SELECT}
         FROM usage_records
        WHERE org_id = $1::bigint
          AND created_at >= NOW() - ($2::int * INTERVAL '1 hour')
        GROUP BY model
        ORDER BY SUM(cost_credits) DESC, model ASC`,
      [orgId, spec.hours],
    ),
    orgUsageTrend(orgId, spec.trendUnit, spec.points),
    queryOrgUsageByTeam(orgId, spec.hours),
  ]);

  return {
    window,
    summary: summaryRes.rows[0]!,
    members: membersRes.rows,
    models: modelsRes.rows,
    trend,
    by_team: byTeam,
  };
}

async function orgUsageTrend(
  orgId: string,
  unit: TrendUnit,
  points: number,
): Promise<OrgUsageTrendPoint[]> {
  return trendBuckets<OrgUsageTrendPoint>({
    unit,
    points,
    from: "usage_records",
    scopeWhere: "org_id = $1::bigint",
    scopeValue: orgId,
    metrics: [
      { name: "requests", expr: "COUNT(*)" },
      { name: "credits", expr: "COALESCE(SUM(cost_credits), 0)" },
    ],
  });
}

export type TrendUnit = "hour" | "day";

export interface TrendMetric {
  name: string;
  expr: string;
}

export async function trendBuckets<T extends { bucket: string }>(opts: {
  unit: TrendUnit;
  points: number;
  from: string;
  scopeWhere: string;
  extraWhere?: string;
  scopeValue: string | number;
  metrics: TrendMetric[];
  runner?: QueryRunner;
}): Promise<T[]> {
  const { unit, points, from, scopeWhere, extraWhere, scopeValue, metrics, runner } = opts;
  const where = extraWhere ? `${scopeWhere} AND ${extraWhere}` : scopeWhere;
  const innerAgg = metrics.map((m) => `${m.expr} AS ${m.name}`).join(",\n                ");
  const outerAgg = metrics
    .map((m) => `COALESCE(agg.${m.name}, 0)::text AS ${m.name}`)
    .join(",\n              ");

  if (unit === "day") {
    const r = await query<T>(
      `WITH days AS (
         SELECT generate_series(
           date_trunc('day', NOW() AT TIME ZONE 'Asia/Shanghai') - ($2::int - 1) * INTERVAL '1 day',
           date_trunc('day', NOW() AT TIME ZONE 'Asia/Shanghai'),
           INTERVAL '1 day'
         ) AS day
       ),
       agg AS (
         SELECT date_trunc('day', created_at AT TIME ZONE 'Asia/Shanghai') AS day,
                ${innerAgg}
           FROM ${from}
          WHERE ${where}
            AND created_at >= ((date_trunc('day', NOW() AT TIME ZONE 'Asia/Shanghai') - ($2::int - 1) * INTERVAL '1 day') AT TIME ZONE 'Asia/Shanghai')
          GROUP BY 1
       )
       SELECT to_char(days.day, 'YYYY-MM-DD') AS bucket,
              ${outerAgg}
         FROM days
         LEFT JOIN agg ON agg.day = days.day
        ORDER BY days.day ASC`,
      [scopeValue, points],
      runner,
    );
    return r.rows;
  }
  const r = await query<T>(
    `WITH hours AS (
       SELECT generate_series(
         date_trunc('hour', NOW()) - ($2::int - 1) * INTERVAL '1 hour',
         date_trunc('hour', NOW()),
         INTERVAL '1 hour'
       ) AS hour
     ),
     agg AS (
       SELECT date_trunc('hour', created_at) AS hour,
              ${innerAgg}
         FROM ${from}
        WHERE ${where}
          AND created_at >= date_trunc('hour', NOW()) - ($2::int - 1) * INTERVAL '1 hour'
        GROUP BY 1
     )
     SELECT to_char(hours.hour, 'MM-DD HH24:00') AS bucket,
            ${outerAgg}
       FROM hours
       LEFT JOIN agg ON agg.hour = hours.hour
      ORDER BY hours.hour ASC`,
    [scopeValue, points],
    runner,
  );
  return r.rows;
}

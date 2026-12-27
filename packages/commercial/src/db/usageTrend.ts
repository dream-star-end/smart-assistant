/** Shared, parameterized time buckets for organization, user and API-key usage. */
import { query, type QueryRunner } from "./queries.js";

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

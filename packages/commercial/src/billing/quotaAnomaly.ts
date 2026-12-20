/**
 * Passive abnormal quota consumption detector for Personal Assistant (OCV5-1361).
 *
 * Design principles:
 * - Normal usage produces `null` (zero chatter, zero blocking, zero pre-approval).
 * - Only fires a non-blocking advisory alert when actual recent consumption
 *   exhibits a clear spike (e.g., runaway agent loop or abrupt surge far above
 *   the user's own historical baseline).
 * - Deterministic fingerprint per anomaly window prevents duplicate alert spam.
 */

import type { AssistantQuotaAnomaly } from "@openclaude/protocol";

export interface QuotaAnomalyQueryRunner {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
}

export interface QuotaSpendStats {
  readonly last1hCredits: number;
  readonly last1hRequests: number;
  readonly last24hCredits: number;
  /** Average daily credits across active prior days in the 7-day baseline (excluding last 24h). */
  readonly prior7dDailyAvgCredits: number;
  /** Number of distinct active days in the prior 7-day baseline (0..7). */
  readonly prior7dActiveDays: number;
  readonly topModel1h?: string;
  readonly topSessionId1h?: string;
}

/** Minimum 1h spend before checking relative spike against user's hourly average. */
export const HOURLY_SPIKE_MIN_CREDITS = 2_000;
/** Fallback 1h spend threshold when the account has no reliable hourly baseline. */
export const HOURLY_ABSOLUTE_ALERT_CREDITS = 5_000;
/** Relative multiplier over baseline hourly average required for 1h spike alert. */
export const HOURLY_SPIKE_RATIO = 6;
/** Minimum baseline hourly average (credits/h) to trust relative 1h ratio. */
export const HOURLY_BASELINE_MIN_CREDITS = 50;

/** Minimum 24h spend before checking relative spike against prior 7d daily average. */
export const DAILY_SPIKE_MIN_CREDITS = 8_000;
/** Relative multiplier over prior 7d daily average required for 24h spike alert. */
export const DAILY_SPIKE_RATIO = 4;
/** Minimum prior active days required to trust daily baseline. */
export const DAILY_BASELINE_MIN_ACTIVE_DAYS = 3;
/** Minimum prior daily average to trust relative 24h ratio. */
export const DAILY_BASELINE_MIN_CREDITS = 200;

const SIX_HOURS_MS = 6 * 3_600_000;
const DAY_MS = 24 * 3_600_000;

function finiteNonNeg(n: number): number {
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function detectQuotaAnomalyFromStats(
  stats: QuotaSpendStats,
  nowMs = Date.now(),
): AssistantQuotaAnomaly | null {
  const h1 = finiteNonNeg(stats.last1hCredits);
  const h24 = finiteNonNeg(stats.last24hCredits);
  const priorDailyAvg = finiteNonNeg(stats.prior7dDailyAvgCredits);
  const priorDays = finiteNonNeg(stats.prior7dActiveDays);
  const priorHourlyAvg = priorDailyAvg / 24;

  // Rule 1: 1-hour runaway / acute spike
  if (h1 >= HOURLY_SPIKE_MIN_CREDITS) {
    const hasHourlyBaseline = priorDays >= 1 && priorHourlyAvg >= HOURLY_BASELINE_MIN_CREDITS;
    const ratio = hasHourlyBaseline ? Number((h1 / priorHourlyAvg).toFixed(1)) : null;
    // A high absolute spend can be routine. Let those hours fall through to
    // the independent daily check rather than masking a sustained surge.
    if (ratio === null ? h1 >= HOURLY_ABSOLUTE_ALERT_CREDITS : ratio >= HOURLY_SPIKE_RATIO) {
      const bucket = Math.floor(nowMs / SIX_HOURS_MS);
      return {
        severity: "warning",
        reason: "hourly_spike",
        windowLabel: "近 1 小时",
        credits: h1,
        baselineCredits: hasHourlyBaseline ? Math.round(priorHourlyAvg) : null,
        ratio,
        ...(stats.topModel1h ? { topModel: stats.topModel1h } : {}),
        ...(stats.topSessionId1h ? { topSessionId: stats.topSessionId1h } : {}),
        detectedAt: nowMs,
        fingerprint: `hourly_spike:${bucket}`,
      };
    }
  }

  // Rule 2: 24-hour sustained surge well above established daily baseline
  if (
    h24 >= DAILY_SPIKE_MIN_CREDITS &&
    priorDays >= DAILY_BASELINE_MIN_ACTIVE_DAYS &&
    priorDailyAvg >= DAILY_BASELINE_MIN_CREDITS
  ) {
    const ratio = Number((h24 / priorDailyAvg).toFixed(1));
    if (ratio >= DAILY_SPIKE_RATIO) {
      const bucket = Math.floor(nowMs / DAY_MS);
      return {
        severity: "warning",
        reason: "daily_spike",
        windowLabel: "近 24 小时",
        credits: h24,
        baselineCredits: Math.round(priorDailyAvg),
        ratio,
        ...(stats.topModel1h ? { topModel: stats.topModel1h } : {}),
        ...(stats.topSessionId1h ? { topSessionId: stats.topSessionId1h } : {}),
        detectedAt: nowMs,
        fingerprint: `daily_spike:${bucket}`,
      };
    }
  }

  return null;
}

interface AggregateRow {
  last_1h_credits: string | null;
  last_1h_requests: string | null;
  last_24h_credits: string | null;
  prior_7d_credits: string | null;
  prior_7d_active_days: string | null;
}

interface TopSourceRow {
  model: string | null;
  session_id: string | null;
}

export async function checkUserQuotaAnomaly(
  runner: QuotaAnomalyQueryRunner,
  userId: string,
  nowMs = Date.now(),
): Promise<AssistantQuotaAnomaly | null> {
  const uid = String(userId ?? "").trim();
  if (!/^\d+$/.test(uid)) return null;

  const aggRes = await runner.query<AggregateRow>(
    `SELECT
        COALESCE(SUM(cost_credits) FILTER (WHERE created_at >= NOW() - INTERVAL '1 hour'), 0)::text AS last_1h_credits,
        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '1 hour')::text AS last_1h_requests,
        COALESCE(SUM(cost_credits) FILTER (WHERE created_at >= NOW() - INTERVAL '24 hours'), 0)::text AS last_24h_credits,
        COALESCE(SUM(cost_credits) FILTER (
          WHERE created_at < NOW() - INTERVAL '24 hours'
            AND created_at >= NOW() - INTERVAL '8 days'
        ), 0)::text AS prior_7d_credits,
        COUNT(DISTINCT date_trunc('day', created_at AT TIME ZONE 'Asia/Shanghai')) FILTER (
          WHERE created_at < NOW() - INTERVAL '24 hours'
            AND created_at >= NOW() - INTERVAL '8 days'
            AND cost_credits > 0
        )::text AS prior_7d_active_days
      FROM usage_records
     WHERE user_id = $1
       AND status = 'success'
       AND created_at >= NOW() - INTERVAL '8 days'`,
    [uid],
  );

  const row = aggRes.rows[0];
  if (!row) return null;

  const last1hCredits = Number(row.last_1h_credits ?? 0);
  const last1hRequests = Number(row.last_1h_requests ?? 0);
  const last24hCredits = Number(row.last_24h_credits ?? 0);
  const prior7dCredits = Number(row.prior_7d_credits ?? 0);
  const prior7dActiveDays = Number(row.prior_7d_active_days ?? 0);
  const prior7dDailyAvgCredits = prior7dActiveDays > 0 ? prior7dCredits / prior7dActiveDays : 0;

  const baseStats: QuotaSpendStats = {
    last1hCredits,
    last1hRequests,
    last24hCredits,
    prior7dDailyAvgCredits,
    prior7dActiveDays,
  };
  const preliminary = detectQuotaAnomalyFromStats(baseStats, nowMs);
  if (!preliminary) return null;

  // Enrich with top spending model/session only when an anomaly actually fired.
  try {
    const windowHours = preliminary.reason === "hourly_spike" ? 1 : 24;
    const topRes = await runner.query<TopSourceRow>(
      `SELECT model,
              COALESCE(CASE WHEN mode = 'delegate' THEN parent_session_id END, session_id) AS session_id
         FROM usage_records
        WHERE user_id = $1
          AND status = 'success'
          AND created_at >= NOW() - ($2::int * INTERVAL '1 hour')
        GROUP BY 1, 2
        ORDER BY SUM(cost_credits) DESC
        LIMIT 1`,
      [uid, windowHours],
    );
    const top = topRes.rows[0];
    if (top && (top.model || top.session_id)) {
      return {
        ...preliminary,
        ...(top.model ? { topModel: top.model } : {}),
        ...(top.session_id ? { topSessionId: top.session_id } : {}),
      };
    }
  } catch {
    // Attribution enrichment is best-effort; never drop the anomaly alert.
  }
  return preliminary;
}

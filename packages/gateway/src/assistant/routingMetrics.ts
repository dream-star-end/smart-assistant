import type {
  AssistantComplexityTier,
  AssistantRouteAction,
  AssistantRoutingMetrics,
} from '@openclaude/protocol'
import type Database from 'better-sqlite3'

export const ROUTING_METRICS_RETENTION_MS = 30 * 86_400_000

export interface AssistantRoutingMetricInput {
  readonly userId: string
  readonly source: string
  readonly routeAction: AssistantRouteAction | string
  readonly complexityTier: AssistantComplexityTier | string
  readonly latencyMs?: number | null
  readonly escalated?: boolean
  readonly riskAlert?: boolean
  readonly budgetAlert?: boolean
  readonly createdAt?: number
}

export function ensureAssistantRoutingMetricsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS assistant_routing_metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      source TEXT NOT NULL,
      route_action TEXT NOT NULL,
      complexity_tier TEXT NOT NULL,
      latency_ms INTEGER,
      escalated INTEGER NOT NULL DEFAULT 0,
      risk_alert INTEGER NOT NULL DEFAULT 0,
      budget_alert INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS assistant_routing_metrics_user_time
      ON assistant_routing_metrics(user_id, created_at);
    CREATE INDEX IF NOT EXISTS assistant_routing_metrics_created_at
      ON assistant_routing_metrics(created_at);
  `)
}

export function pruneExpiredRoutingMetrics(
  db: Database.Database,
  nowMs = Date.now(),
  retentionMs = ROUTING_METRICS_RETENTION_MS,
): number {
  const cutoff = nowMs - retentionMs
  return db
    .prepare<[number]>('DELETE FROM assistant_routing_metrics WHERE created_at < ?')
    .run(cutoff).changes
}

export function recordAssistantRoutingMetric(
  db: Database.Database,
  input: AssistantRoutingMetricInput,
): void {
  const createdAt =
    typeof input.createdAt === 'number' && Number.isFinite(input.createdAt)
      ? Math.floor(input.createdAt)
      : Date.now()
  const latencyMs =
    typeof input.latencyMs === 'number' && Number.isFinite(input.latencyMs)
      ? Math.round(input.latencyMs)
      : null
  db.prepare(
    `INSERT INTO assistant_routing_metrics (
      user_id, source, route_action, complexity_tier, latency_ms,
      escalated, risk_alert, budget_alert, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.userId,
    input.source,
    input.routeAction,
    input.complexityTier,
    latencyMs,
    input.escalated ? 1 : 0,
    input.riskAlert ? 1 : 0,
    input.budgetAlert ? 1 : 0,
    createdAt,
  )
  pruneExpiredRoutingMetrics(db, createdAt)
}

function isTier1Source(source: string): boolean {
  return source === 'onnx' || source === 'decision_api'
}

function isTier2Source(source: string): boolean {
  return source === 'platform_llm'
}

function isFallbackSource(source: string): boolean {
  return (
    source === 'heuristic_fallback' ||
    source === 'heuristic_rules' ||
    source.startsWith('fallback_')
  )
}

interface RoutingSourceAggregateRow {
  source: string
  cnt: number
  escalatedCnt: number
  riskCnt: number
  budgetCnt: number
}

export function getAssistantRoutingMetrics(
  db: Database.Database,
  userId: string,
  windowHours = 24,
  now = Date.now(),
): AssistantRoutingMetrics {
  const clampedHours = Math.max(1, Math.min(168, Math.floor(windowHours)))
  const since = now - clampedHours * 3_600_000

  const rows = db
    .prepare<[string, number], RoutingSourceAggregateRow>(
      `SELECT
        source,
        COUNT(*) AS cnt,
        SUM(CASE WHEN escalated = 1 THEN 1 ELSE 0 END) AS escalatedCnt,
        SUM(CASE WHEN risk_alert = 1 THEN 1 ELSE 0 END) AS riskCnt,
        SUM(CASE WHEN budget_alert = 1 THEN 1 ELSE 0 END) AS budgetCnt
       FROM assistant_routing_metrics
       WHERE user_id = ? AND created_at >= ?
       GROUP BY source`,
    )
    .all(userId, since)

  let totalRoutes = 0
  let tier1Count = 0
  let tier2Count = 0
  let fallbackCount = 0
  let escalatedCount = 0
  let riskAlertCount = 0
  let budgetAlertCount = 0
  const bySource: Record<string, number> = {}

  for (const row of rows) {
    totalRoutes += row.cnt
    bySource[row.source] = row.cnt
    if (isTier1Source(row.source)) tier1Count += row.cnt
    else if (isTier2Source(row.source)) tier2Count += row.cnt
    else if (isFallbackSource(row.source)) fallbackCount += row.cnt
    escalatedCount += row.escalatedCnt ?? 0
    riskAlertCount += row.riskCnt ?? 0
    budgetAlertCount += row.budgetCnt ?? 0
  }

  const latencyRows = db
    .prepare<[string, number], { latencyMs: number }>(
      `SELECT latency_ms AS latencyMs
       FROM assistant_routing_metrics
       WHERE user_id = ? AND created_at >= ? AND latency_ms IS NOT NULL AND latency_ms >= 0
       ORDER BY latency_ms ASC`,
    )
    .all(userId, since)

  let avgLatencyMs: number | null = null
  let p95LatencyMs: number | null = null
  const n = latencyRows.length
  if (n > 0) {
    let sum = 0
    for (const r of latencyRows) sum += r.latencyMs
    avgLatencyMs = Math.round(sum / n)
    const p95Index = Math.max(0, Math.min(n - 1, Math.ceil(n * 0.95) - 1))
    p95LatencyMs = Math.round(latencyRows[p95Index].latencyMs)
  }

  return {
    totalRoutes,
    tier1Count,
    tier2Count,
    fallbackCount,
    escalatedCount,
    riskAlertCount,
    budgetAlertCount,
    avgLatencyMs,
    p95LatencyMs,
    bySource,
  }
}

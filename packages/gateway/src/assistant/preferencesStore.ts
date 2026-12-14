import type {
  AssistantLearningSummary,
  AssistantMetricsResponse,
  AssistantNotifyPolicy,
  AssistantPreferences,
  AssistantPreferencesPatch,
} from '@openclaude/protocol'
import type Database from 'better-sqlite3'
import { getAssistantRoutingMetrics } from './routingMetrics.js'

export const LEARNING_WINDOW_14D_MS = 14 * 86_400_000
export const COMPLETED_WINDOW_7D_MS = 7 * 86_400_000

export type AssistantMetricEventType =
  | 'dispatches'
  | 'confirmations_requested'
  | 'confirmations_approved'
  | 'confirmations_cancelled'
  | 'confirm_light'
  | 'escalate_retry'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'retries'

export const DEFAULT_ASSISTANT_PREFERENCES: Omit<AssistantPreferences, 'updatedAt'> = {
  defaultNotifyPolicy: 'immediate',
  quietHoursEnabled: false,
  quietHoursStart: '22:00',
  quietHoursEnd: '08:00',
  timezoneOffsetMinutes: 480,
  budgetNoticeEnabled: true,
  chatAppsSyncEnabled: false,
  adaptiveRoutingEnabled: true,
  desktopNotificationsEnabled: false,
}

interface RawPreferencesRow {
  defaultNotifyPolicy: AssistantNotifyPolicy
  quietHoursEnabled: number
  quietHoursStart: string
  quietHoursEnd: string
  timezoneOffsetMinutes: number
  budgetNoticeEnabled: number
  chatAppsSyncEnabled: number
  adaptiveRoutingEnabled: number
  desktopNotificationsEnabled: number
  learningResetAt: number | null
  updatedAt: number
}

function readRawPreferencesRow(db: Database.Database, userId: string): RawPreferencesRow | undefined {
  return db
    .prepare<[string], RawPreferencesRow>(
      `SELECT default_notify_policy AS defaultNotifyPolicy,
       quiet_hours_enabled AS quietHoursEnabled,
       quiet_hours_start AS quietHoursStart,
       quiet_hours_end AS quietHoursEnd,
       timezone_offset_minutes AS timezoneOffsetMinutes,
       budget_notice_enabled AS budgetNoticeEnabled,
       chat_apps_sync_enabled AS chatAppsSyncEnabled,
       adaptive_routing_enabled AS adaptiveRoutingEnabled,
       desktop_notifications_enabled AS desktopNotificationsEnabled,
       learning_reset_at AS learningResetAt,
       updated_at AS updatedAt
       FROM assistant_preferences WHERE user_id=?`,
    )
    .get(userId)
}

export function getAssistantPreferences(db: Database.Database, userId: string): AssistantPreferences {
  const row = readRawPreferencesRow(db, userId)
  if (!row) {
    return { ...DEFAULT_ASSISTANT_PREFERENCES, updatedAt: 0 }
  }
  return {
    defaultNotifyPolicy: row.defaultNotifyPolicy,
    quietHoursEnabled: row.quietHoursEnabled === 1,
    quietHoursStart: row.quietHoursStart,
    quietHoursEnd: row.quietHoursEnd,
    timezoneOffsetMinutes: row.timezoneOffsetMinutes,
    budgetNoticeEnabled: row.budgetNoticeEnabled === 1,
    chatAppsSyncEnabled: row.chatAppsSyncEnabled === 1,
    adaptiveRoutingEnabled: row.adaptiveRoutingEnabled === 1,
    desktopNotificationsEnabled: row.desktopNotificationsEnabled === 1,
    updatedAt: row.updatedAt,
  }
}

export function updateAssistantPreferences(
  db: Database.Database,
  userId: string,
  patch: AssistantPreferencesPatch,
  now = Date.now(),
): AssistantPreferences {
  const current = getAssistantPreferences(db, userId)
  const next: AssistantPreferences = {
    defaultNotifyPolicy: patch.defaultNotifyPolicy ?? current.defaultNotifyPolicy,
    quietHoursEnabled: patch.quietHoursEnabled ?? current.quietHoursEnabled,
    quietHoursStart: patch.quietHoursStart ?? current.quietHoursStart,
    quietHoursEnd: patch.quietHoursEnd ?? current.quietHoursEnd,
    timezoneOffsetMinutes: patch.timezoneOffsetMinutes ?? current.timezoneOffsetMinutes,
    budgetNoticeEnabled: patch.budgetNoticeEnabled ?? current.budgetNoticeEnabled,
    chatAppsSyncEnabled: patch.chatAppsSyncEnabled ?? current.chatAppsSyncEnabled,
    adaptiveRoutingEnabled: patch.adaptiveRoutingEnabled ?? current.adaptiveRoutingEnabled,
    desktopNotificationsEnabled:
      patch.desktopNotificationsEnabled ?? current.desktopNotificationsEnabled,
    updatedAt: now,
  }
  db.prepare(
    `INSERT INTO assistant_preferences (
      user_id, default_notify_policy, quiet_hours_enabled, quiet_hours_start,
      quiet_hours_end, timezone_offset_minutes, budget_notice_enabled,
      chat_apps_sync_enabled, adaptive_routing_enabled, desktop_notifications_enabled,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      default_notify_policy=excluded.default_notify_policy,
      quiet_hours_enabled=excluded.quiet_hours_enabled,
      quiet_hours_start=excluded.quiet_hours_start,
      quiet_hours_end=excluded.quiet_hours_end,
      timezone_offset_minutes=excluded.timezone_offset_minutes,
      budget_notice_enabled=excluded.budget_notice_enabled,
      chat_apps_sync_enabled=excluded.chat_apps_sync_enabled,
      adaptive_routing_enabled=excluded.adaptive_routing_enabled,
      desktop_notifications_enabled=excluded.desktop_notifications_enabled,
      updated_at=excluded.updated_at`,
  ).run(
    userId,
    next.defaultNotifyPolicy,
    next.quietHoursEnabled ? 1 : 0,
    next.quietHoursStart,
    next.quietHoursEnd,
    next.timezoneOffsetMinutes,
    next.budgetNoticeEnabled ? 1 : 0,
    next.chatAppsSyncEnabled ? 1 : 0,
    next.adaptiveRoutingEnabled ? 1 : 0,
    next.desktopNotificationsEnabled ? 1 : 0,
    next.updatedAt,
  )
  return next
}

export function recordAssistantMetric(
  db: Database.Database,
  input: {
    userId: string
    event: AssistantMetricEventType
    jobId?: string
    durationMs?: number
    createdAt?: number
  },
): void {
  const duration =
    typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs >= 0
      ? Math.round(input.durationMs)
      : null
  db.prepare(
    `INSERT INTO assistant_metrics (user_id, event_type, job_id, duration_ms, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(input.userId, input.event, input.jobId ?? null, duration, input.createdAt ?? Date.now())
}

export function buildLearningHintSummary(
  enabled: boolean,
  lightPreferenceCount: number,
  escalateRetryCount: number,
): string | null {
  if (!enabled) return null
  const prefersLight = lightPreferenceCount >= 2
  const prefersEscalate = escalateRetryCount >= 2
  if (prefersLight && prefersEscalate) {
    return '用户近期日常倾向轻量快速、复杂任务多次换强模重试；常规非高危任务从轻，高难专业任务一步匹配高档专家。'
  }
  if (prefersLight) {
    return '用户近期多次选择轻量快速执行，同类非高危任务可优先偏向轻量/标准方案减少高耗打扰。'
  }
  if (prefersEscalate) {
    return '用户近期多次要求换强模重试，复杂专业任务可优先一步到位匹配高档专家。'
  }
  return null
}

export function getAssistantLearningSummary(
  db: Database.Database,
  userId: string,
  nowMs = Date.now(),
): AssistantLearningSummary {
  const row = readRawPreferencesRow(db, userId)
  const enabled = row ? row.adaptiveRoutingEnabled === 1 : DEFAULT_ASSISTANT_PREFERENCES.adaptiveRoutingEnabled
  const resetAt = typeof row?.learningResetAt === 'number' ? row.learningResetAt : null
  const window14dStart = nowMs - LEARNING_WINDOW_14D_MS
  const since14d = resetAt !== null ? Math.max(window14dStart, resetAt + 1) : window14dStart

  const rows = db
    .prepare<[string, number], { eventType: string; cnt: number }>(
      `SELECT event_type AS eventType, COUNT(*) AS cnt
       FROM assistant_metrics
       WHERE user_id=? AND created_at >= ?
         AND event_type IN ('confirm_light','escalate_retry','confirmations_cancelled','cancelled')
       GROUP BY event_type`,
    )
    .all(userId, since14d)
  const counts = new Map(rows.map(r => [r.eventType, r.cnt]))

  const since7d = nowMs - COMPLETED_WINDOW_7D_MS
  const completed7dRow = db
    .prepare<[string, number], { cnt: number }>(
      `SELECT COUNT(*) AS cnt
       FROM assistant_metrics
       WHERE user_id=? AND event_type='completed' AND created_at >= ?`,
    )
    .get(userId, since7d)

  const lightPreferenceCount = counts.get('confirm_light') ?? 0
  const escalateRetryCount = counts.get('escalate_retry') ?? 0
  const cancelledCount = (counts.get('confirmations_cancelled') ?? 0) + (counts.get('cancelled') ?? 0)
  const completed7dCount = completed7dRow?.cnt ?? 0

  return {
    enabled,
    lightPreferenceCount,
    escalateRetryCount,
    cancelledCount,
    completed7dCount,
    hintSummary: buildLearningHintSummary(enabled, lightPreferenceCount, escalateRetryCount),
    resetAt,
  }
}

export function resetAssistantLearningSignals(
  db: Database.Database,
  userId: string,
  nowMs = Date.now(),
): AssistantLearningSummary {
  db.prepare(
    `INSERT INTO assistant_preferences (
      user_id, default_notify_policy, quiet_hours_enabled, quiet_hours_start,
      quiet_hours_end, timezone_offset_minutes, budget_notice_enabled,
      chat_apps_sync_enabled, adaptive_routing_enabled, desktop_notifications_enabled,
      learning_reset_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      learning_reset_at=excluded.learning_reset_at,
      updated_at=excluded.updated_at`,
  ).run(
    userId,
    DEFAULT_ASSISTANT_PREFERENCES.defaultNotifyPolicy,
    DEFAULT_ASSISTANT_PREFERENCES.quietHoursEnabled ? 1 : 0,
    DEFAULT_ASSISTANT_PREFERENCES.quietHoursStart,
    DEFAULT_ASSISTANT_PREFERENCES.quietHoursEnd,
    DEFAULT_ASSISTANT_PREFERENCES.timezoneOffsetMinutes,
    DEFAULT_ASSISTANT_PREFERENCES.budgetNoticeEnabled ? 1 : 0,
    DEFAULT_ASSISTANT_PREFERENCES.chatAppsSyncEnabled ? 1 : 0,
    DEFAULT_ASSISTANT_PREFERENCES.adaptiveRoutingEnabled ? 1 : 0,
    DEFAULT_ASSISTANT_PREFERENCES.desktopNotificationsEnabled ? 1 : 0,
    nowMs,
    nowMs,
  )
  return getAssistantLearningSummary(db, userId, nowMs)
}

export function getAssistantMetrics(
  db: Database.Database,
  userId: string,
  windowHours = 24,
  now = Date.now(),
): AssistantMetricsResponse {
  const clampedHours = Math.max(1, Math.min(168, Math.floor(windowHours)))
  const since = now - clampedHours * 3_600_000
  const rows = db
    .prepare<[string, number], { eventType: string; cnt: number }>(
      `SELECT event_type AS eventType, COUNT(*) AS cnt
       FROM assistant_metrics
       WHERE user_id=? AND created_at >= ?
       GROUP BY event_type`,
    )
    .all(userId, since)
  const countMap = new Map(rows.map(r => [r.eventType, r.cnt]))
  const avgRow = db
    .prepare<[string, number], { avgMs: number | null }>(
      `SELECT AVG(duration_ms) AS avgMs
       FROM assistant_metrics
       WHERE user_id=? AND created_at >= ? AND duration_ms IS NOT NULL
         AND event_type IN ('completed','failed','cancelled')`,
    )
    .get(userId, since)
  return {
    ok: true,
    windowHours: clampedHours,
    counts: {
      dispatches: countMap.get('dispatches') ?? 0,
      confirmationsRequested: countMap.get('confirmations_requested') ?? 0,
      confirmationsApproved: countMap.get('confirmations_approved') ?? 0,
      confirmationsCancelled: countMap.get('confirmations_cancelled') ?? 0,
      completed: countMap.get('completed') ?? 0,
      failed: countMap.get('failed') ?? 0,
      cancelled: countMap.get('cancelled') ?? 0,
      retries: countMap.get('retries') ?? 0,
    },
    avgDurationMs: typeof avgRow?.avgMs === 'number' ? Math.round(avgRow.avgMs) : null,
    learning: getAssistantLearningSummary(db, userId, now),
    routing: getAssistantRoutingMetrics(db, userId, clampedHours, now),
    updatedAt: now,
  }
}

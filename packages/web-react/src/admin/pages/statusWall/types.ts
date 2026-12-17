import type { RsiCockpitOverviewResponse } from '../../../lib/api/rsiCockpitApi'
import type { SystemEvalOverviewResponse } from '../../../lib/api/systemEvalApi'
import type { TraceWaterfallLookupResponse } from '../../../lib/api/traceWaterfallApi'
import type { AlertsSummary } from '../dashboard/DashboardPanels'
import type { Diagnostics } from '../health/promMetrics'

export type StatusWallTone = 'success' | 'warning' | 'danger' | 'neutral'

export type StatusWallWindowDays = 7 | 30

export interface StatusWallSloWindow {
  success: number
  failure: number
  affected_users: number
  latency_ms: { p50: number | null; p95: number | null }
}

export interface StatusWallOpsOverview {
  generated_at?: string
  slo: {
    source: string
    windows: {
      last_15m?: StatusWallSloWindow
      last_1h?: StatusWallSloWindow
      last_24h?: StatusWallSloWindow
    }
  } | null
  current_actions: {
    firing_alerts: Array<{ rule_id: string }>
    open_incidents: Array<{ id: string; condition_key: string; severity?: string; opened_at: string }>
    stale_alerts: Array<{ rule_id: string }>
    recovered_alerts: Array<{ rule_id: string }>
  } | null
}

export interface StatusWallActivityStats {
  active_users: number
  returning_users: number
  new_users: number
  paying_users: number
}

export interface StatusWallReqBucket {
  hour: string
  success: number
  error: number
  total: number
  users: number
  tokens: string
}

export interface StatusWallAccountPool {
  total: number
  active: number
  cooldown: number
  disabled: number
  banned: number
  avg_health: number
  today_requests: number
  today_success_rate: number
}

export interface StatusWallHostItem {
  uuid: string
  name: string
  active: number
  max: number
  status: string
}

export interface StatusWallHostsUtil {
  used: number
  capacity: number
  per_host: StatusWallHostItem[]
}

export interface StatusWallSnapshot {
  fetchedAt: string
  opsOverview: StatusWallOpsOverview | null
  diagnostics: Diagnostics | null
  dau: StatusWallActivityStats | null
  reqSeries: StatusWallReqBucket[] | null
  pool: StatusWallAccountPool | null
  hosts: StatusWallHostsUtil | null
  alertsSummary: AlertsSummary | null
  systemEval: SystemEvalOverviewResponse | null
  rsiCockpit: RsiCockpitOverviewResponse | null
  sourceStatus: {
    total: number
    ok: number
    failedNames: string[]
  }
}

export interface StatusWallIssue {
  id: string
  tone: 'warning' | 'danger'
  label: string
  detail: string
  targetTab: string
}

export interface StatusWallVerdict {
  tone: StatusWallTone
  scorePct: number
  headline: string
  subline: string
  issues: StatusWallIssue[]
}

export interface StatusWallSubsystemCard {
  id: string
  title: string
  tone: StatusWallTone
  statusLabel: string
  primaryValue: string
  secondaryValue: string
  plainHint: string
  targetTab: string
}

export interface PlainEvalMetricCard {
  id: string
  plainName: string
  plainDesc: string
  tone: StatusWallTone
  statusLabel: string
  currentText: string
  targetText: string
  deltaText: string
}

export interface PlainTraceStageRow {
  key: string
  plainName: string
  plainDesc: string
  tone: StatusWallTone
  durationText: string
  widthPct: number
  offsetPct: number
  detail: string | null
}

export type StatusWallTraceState = {
  query: string
  loading: boolean
  error: string | null
  result: TraceWaterfallLookupResponse | null
}

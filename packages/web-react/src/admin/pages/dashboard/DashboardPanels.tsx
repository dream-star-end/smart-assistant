import type { ChartConfiguration } from 'chart.js'
import { BellRing } from 'lucide-react'
import { type ReactNode, useRef } from 'react'
import {
  ChartCard,
  type ChartTheme,
  LevelBadge,
  TimeAgo,
  donutConfig,
  useChart,
} from '../../components'
import { fmtInt } from './format'

export type AlertEvent7dRow = { day: string; event_type: string; count: number }

export type AlertsSummary = {
  rules: {
    firing: number
    normal: number
    recent_firing: Array<{ rule_id: string; fired_at: string }>
  }
  outbox: { pending: number; failed: number; sent_24h: number; oldest_pending_age_sec: number }
  events_24h_by_severity: { critical: number; warning: number; info: number }
}

// ── 图表面板：统一 loading / error / empty / canvas 分支 ──────────────────
export function ChartPanel({
  title,
  hint,
  action,
  height = 260,
  loading,
  error,
  empty,
  emptyText = "暂无数据",
  data,
  build,
}: {
  title: string;
  hint?: string;
  action?: ReactNode;
  height?: number;
  loading?: boolean;
  error?: boolean;
  empty?: boolean;
  emptyText?: string;
  data: unknown;
  build: (theme: ChartTheme) => ChartConfiguration;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  // canvas 未挂载（loading/error/empty）时 useChart 内部会因 ref 为空 no-op。
  useChart(ref, build, [data, loading, error, empty]);
  return (
    <ChartCard title={title} hint={hint} action={action} height={height}>
      {loading ? (
        <div className="flex h-full w-full items-center justify-center">
          <div className="h-full w-full animate-pulse rounded-lg bg-skeleton" />
        </div>
      ) : error ? (
        <CenterMsg tone="danger">加载失败</CenterMsg>
      ) : empty ? (
        <CenterMsg>{emptyText}</CenterMsg>
      ) : (
        <canvas ref={ref} />
      )}
    </ChartCard>
  );
}

function CenterMsg({ children, tone }: { children: ReactNode; tone?: 'danger' }) {
  return (
    <div
      className={`flex h-full w-full items-center justify-center text-body ${
        tone === 'danger' ? 'text-danger' : 'text-faint'
      }`}
    >
      {children}
    </div>
  )
}

// ── 告警摘要卡（整卡可点 → alerts） ──────────────────────────────────────
export function AlertsCard({
  summary,
  events7d,
  loading,
  failed,
  onOpen,
}: {
  summary: AlertsSummary | null
  events7d: AlertEvent7dRow[] | null
  loading?: boolean
  failed?: boolean
  onOpen: () => void
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  const sev = summary?.events_24h_by_severity
  const sevTotal = sev ? sev.critical + sev.warning + sev.info : 0
  useChart(
    ref,
    (t) =>
      donutConfig(t, {
        labels: ['严重', '警告', '信息'],
        data: [sev?.critical ?? 0, sev?.warning ?? 0, sev?.info ?? 0],
        colorTokens: ['danger', 'warning', 'info'],
        legend: 'right',
      }),
    [sev?.critical, sev?.warning, sev?.info, loading, failed],
  )
  const events7dTotal = events7d?.reduce((a, r) => a + (Number(r.count) || 0), 0) ?? 0
  const recent = summary?.rules.recent_firing ?? []
  const firingCount = summary?.rules.firing ?? 0

  return (
    <button
      type="button"
      aria-label="打开告警中心"
      onClick={onOpen}
      className="oc-surface-card oc-surface-card-hover flex cursor-pointer flex-col overflow-hidden rounded-xl text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="flex items-center justify-between gap-3 bg-sidebar/40 px-5 py-3.5 dark:bg-elevated/40">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className={`oc-icon-badge size-8 rounded-lg ${
              firingCount > 0 ? 'oc-icon-badge-danger' : 'oc-icon-badge-success'
            }`}
          >
            <BellRing size={15} strokeWidth={1.95} />
          </span>
          <div className="min-w-0">
            <h3 className="text-title font-semibold tracking-tight text-fg">告警摘要</h3>
            <p className="mt-0.5 text-caption text-faint">
              触发中规则 / 近 24h 事件级别 / 近 7 日事件
            </p>
          </div>
        </div>
        <span className="shrink-0 text-meta font-semibold text-accent">告警中心 →</span>
      </div>

      {loading ? (
        <div className="border-t border-border/80 px-5 py-8">
          <div className="h-24 w-full animate-pulse rounded-lg bg-skeleton" />
        </div>
      ) : failed || !summary ? (
        <div className="border-t border-border/80 px-5 py-8 text-center text-body text-danger">
          加载失败
        </div>
      ) : (
        <div className="border-t border-border/80 px-5 py-4">
          {/* 概览 3 指标 */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <MiniStat
              label="触发中规则"
              value={fmtInt(summary.rules.firing)}
              tone={summary.rules.firing > 0 ? 'danger' : 'success'}
            />
            <MiniStat
              label="近 7 日事件"
              value={fmtInt(events7dTotal)}
              tone={events7dTotal > 0 ? 'warning' : 'neutral'}
            />
            <MiniStat
              label="待发 / 失败"
              value={`${fmtInt(summary.outbox.pending)} / ${fmtInt(summary.outbox.failed)}`}
              tone={
                summary.outbox.failed > 0
                  ? 'danger'
                  : summary.outbox.pending > 0
                    ? 'warning'
                    : 'success'
              }
            />
          </div>

          <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
            {/* 24h 级别分布 donut */}
            <div className="oc-surface-recessed rounded-xl p-3">
              <p className="mb-1.5 text-caption font-medium text-faint">
                近 24h 事件 · 按级别（{fmtInt(sevTotal)} 起）
              </p>
              <div className="relative h-[132px] w-full">
                {sevTotal > 0 ? <canvas ref={ref} /> : <CenterMsg>近 24h 无事件</CenterMsg>}
              </div>
            </div>
            {/* 最近触发规则 */}
            <div className="oc-surface-recessed rounded-xl p-3">
              <p className="mb-1.5 text-caption font-medium text-faint">最近触发规则</p>
              {recent.length === 0 ? (
                <p className="py-8 text-center text-meta text-faint">近期无触发规则</p>
              ) : (
                <ul className="flex flex-col divide-y divide-border/60">
                  {recent.map((r) => (
                    <li key={r.rule_id} className="flex items-center justify-between gap-2 py-1.5">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <LevelBadge level="critical" label="触发" />
                        <code className="truncate font-mono text-meta text-fg">{r.rule_id}</code>
                      </span>
                      {r.fired_at && (
                        <TimeAgo value={r.fired_at} className="shrink-0 text-caption text-faint" />
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}
    </button>
  )
}

function MiniStat({
  label,
  value,
  tone,
}: { label: string; value: string; tone: 'neutral' | 'success' | 'warning' | 'danger' }) {
  const toneCls = {
    neutral: 'text-fg',
    success: 'text-success',
    warning: 'text-warning',
    danger: 'text-danger',
  }[tone]
  return (
    <div className="oc-surface-recessed rounded-xl px-3.5 py-2.5">
      <p className="truncate text-caption font-medium text-faint">{label}</p>
      <p className={`mt-1 text-title font-semibold tracking-tight tabular-nums ${toneCls}`}>
        {value}
      </p>
    </div>
  )
}

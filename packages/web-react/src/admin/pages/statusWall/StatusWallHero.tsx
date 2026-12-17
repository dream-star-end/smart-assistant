import {
  AlertTriangle,
  ArrowRight,
  Bot,
  CheckCircle2,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RefreshCw,
} from 'lucide-react'
import { Badge, Button } from '../../../components/ui'
import { cn } from '../../../lib/utils'
import { launchAdminOpsExpert } from '../../lib/adminCopilotLaunch'
import { formatClockTime } from './statusWallMapper'
import type { StatusWallVerdict, StatusWallWindowDays } from './types'

interface StatusWallHeroProps {
  verdict: StatusWallVerdict
  loading: boolean
  refreshing: boolean
  autoRefresh: boolean
  fullscreen: boolean
  windowDays: StatusWallWindowDays
  fetchedAt: string | null
  sourceOk: number
  sourceTotal: number
  onToggleAutoRefresh: () => void
  onRefresh: () => void
  onToggleFullscreen: () => void
  onWindowDaysChange: (days: StatusWallWindowDays) => void
  onNavigate: (tab: string) => void
}

function HealthScoreRing({ scorePct, tone }: { scorePct: number; tone: StatusWallVerdict['tone'] }) {
  const radius = 34
  const circumference = 2 * Math.PI * radius
  const clamped = Math.max(0, Math.min(100, scorePct))
  const offset = circumference - (clamped / 100) * circumference
  const colorClass =
    tone === 'danger'
      ? 'text-danger'
      : tone === 'warning'
        ? 'text-warning'
        : tone === 'success'
          ? 'text-success'
          : 'text-muted'

  return (
    <div
      className="relative flex size-20 shrink-0 items-center justify-center"
      aria-label={`平台综合健康评分 ${clamped} 分`}
    >
      <svg width="80" height="80" viewBox="0 0 80 80" className="-rotate-90" aria-hidden="true">
        <circle
          cx="40"
          cy="40"
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth="7"
          className="text-border opacity-40"
        />
        <circle
          cx="40"
          cy="40"
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth="7"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          className={colorClass}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <span className={cn('text-lg font-bold tabular-nums leading-none', colorClass)}>{clamped}</span>
        <span className="mt-0.5 text-caption text-muted">健康分</span>
      </div>
    </div>
  )
}

export function StatusWallHero({
  verdict,
  loading,
  refreshing,
  autoRefresh,
  fullscreen,
  windowDays,
  fetchedAt,
  sourceOk,
  sourceTotal,
  onToggleAutoRefresh,
  onRefresh,
  onToggleFullscreen,
  onWindowDaysChange,
  onNavigate,
}: StatusWallHeroProps) {
  const badgeTone =
    verdict.tone === 'danger'
      ? 'danger'
      : verdict.tone === 'warning'
        ? 'warning'
        : verdict.tone === 'success'
          ? 'success'
          : 'neutral'

  const handleAskExpert = () => {
    const summary =
      verdict.issues.length > 0
        ? `当前大屏发现以下提醒：${verdict.issues.map((i) => i.label).join('；')}。请用大白话帮我排查根因并给出处理建议。`
        : '请帮我对当前平台做一次通俗易懂的全局健康巡检汇报。'
    launchAdminOpsExpert(summary)
  }

  return (
    <section
      aria-label="全平台实时状态总览结论"
      className="oc-surface-card overflow-hidden rounded-xl px-4 py-4 sm:px-5"
    >
      <div className="flex flex-col gap-4 xl:flex-row xl:items-center xl:justify-between">
        <div className="flex min-w-0 items-center gap-4">
          <HealthScoreRing scorePct={verdict.scorePct} tone={verdict.tone} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-semibold tracking-tight text-fg sm:text-xl">
                {loading ? '正在同步全平台实时状态…' : verdict.headline}
              </h1>
              <Badge tone={badgeTone} size="sm">
                {verdict.tone === 'success'
                  ? '全线绿灯'
                  : verdict.tone === 'warning'
                    ? '轻度提醒'
                    : verdict.tone === 'danger'
                      ? '需要关注'
                      : '同步中'}
              </Badge>
              <Badge tone="neutral" size="sm">
                数据源 {sourceOk}/{sourceTotal} 在线
              </Badge>
            </div>
            <p className="mt-1 text-body text-muted">{verdict.subline}</p>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              {verdict.issues.length === 0 ? (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-surface-2 px-2.5 py-1 text-caption text-success">
                  <CheckCircle2 size={13} />
                  无需人工干预 · 后台 6 小时定时体检持续护航中
                </span>
              ) : (
                verdict.issues.map((issue) => (
                  <button
                    key={issue.id}
                    type="button"
                    onClick={() => onNavigate(issue.targetTab)}
                    title={issue.detail}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-caption font-medium transition-colors',
                      issue.tone === 'danger'
                        ? 'border-danger/30 bg-danger/10 text-danger hover:bg-danger/15'
                        : 'border-warning/30 bg-warning/10 text-warning hover:bg-warning/15',
                    )}
                  >
                    <AlertTriangle size={12} />
                    <span>{issue.label}</span>
                    <ArrowRight size={12} />
                  </button>
                ))
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 xl:shrink-0 xl:justify-end">
          <fieldset
            className="inline-flex items-center rounded-lg border border-line bg-surface-2 p-0.5 text-caption"
            aria-label="评估时间窗口"
          >
            {([7, 30] as const).map((days) => (
              <button
                key={days}
                type="button"
                onClick={() => onWindowDaysChange(days)}
                className={cn(
                  'rounded-md px-2.5 py-1 font-medium transition-colors',
                  windowDays === days ? 'bg-surface text-fg shadow-xs' : 'text-muted hover:text-fg',
                )}
              >
                近 {days} 天
              </button>
            ))}
          </fieldset>

          <Button
            size="sm"
            variant="ghost"
            onClick={onToggleAutoRefresh}
            title={autoRefresh ? '每 15 秒自动刷新，点击暂停' : '自动刷新已暂停，点击恢复'}
          >
            {autoRefresh ? <Pause size={14} /> : <Play size={14} />}
            <span>{autoRefresh ? '实时 15s' : '已暂停'}</span>
          </Button>

          <Button size="sm" variant="secondary" onClick={onRefresh} disabled={refreshing}>
            <RefreshCw size={14} className={cn(refreshing && 'animate-spin')} />
            <span>{fetchedAt ? `更新于 ${formatClockTime(fetchedAt)}` : '立即刷新'}</span>
          </Button>

          <Button size="sm" variant="secondary" onClick={handleAskExpert}>
            <Bot size={14} />
            <span>AI 诊断</span>
          </Button>

          <Button size="sm" variant="primary" onClick={onToggleFullscreen}>
            {fullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            <span>{fullscreen ? '退出全屏' : '全屏大屏'}</span>
          </Button>
        </div>
      </div>
    </section>
  )
}

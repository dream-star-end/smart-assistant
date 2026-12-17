import {
  Activity,
  AlertTriangle,
  ArrowRight,
  BellRing,
  Boxes,
  CheckCircle2,
  Database,
  Server,
  ShieldCheck,
} from 'lucide-react'
import { Badge, Button } from '../../../components/ui'
import { cn } from '../../../lib/utils'
import { SectionCard } from '../../components'
import { StatusWallCharts } from './StatusWallCharts'
import { StatusWallHero } from './StatusWallHero'
import { StatusWallInsights } from './StatusWallInsights'
import {
  buildSubsystemCards,
  computeOverallVerdict,
  formatShortDateTime,
} from './statusWallMapper'
import type {
  StatusWallSnapshot,
  StatusWallSubsystemCard,
  StatusWallTraceState,
  StatusWallWindowDays,
} from './types'

export interface StatusWallViewProps {
  snapshot: StatusWallSnapshot | null
  loading: boolean
  refreshing: boolean
  autoRefresh: boolean
  fullscreen: boolean
  windowDays: StatusWallWindowDays
  traceState: StatusWallTraceState
  onToggleAutoRefresh: () => void
  onRefresh: () => void
  onToggleFullscreen: () => void
  onWindowDaysChange: (days: StatusWallWindowDays) => void
  onTraceQueryChange: (val: string) => void
  onTraceSubmit: () => void
  onNavigate: (tab: string) => void
  onOpenTraceDetail: (traceId: string) => void
}

function subsystemIcon(id: string) {
  switch (id) {
    case 'chat-slo':
      return <Activity size={16} />
    case 'alerts':
      return <BellRing size={16} />
    case 'db-core':
      return <Database size={16} />
    case 'model-pool':
      return <Boxes size={16} />
    case 'hosts-containers':
      return <Server size={16} />
    default:
      return <ShieldCheck size={16} />
  }
}

function SubsystemTile({
  card,
  onNavigate,
}: {
  card: StatusWallSubsystemCard
  onNavigate: (tab: string) => void
}) {
  const iconCls =
    card.tone === 'danger'
      ? 'oc-icon-badge-danger'
      : card.tone === 'warning'
        ? 'oc-icon-badge-warning'
        : card.tone === 'success'
          ? 'oc-icon-badge-success'
          : 'bg-surface-2 text-muted'

  return (
    <button
      type="button"
      onClick={() => onNavigate(card.targetTab)}
      className="oc-surface-card group flex flex-col gap-2.5 rounded-xl p-4 text-left transition-colors hover:bg-hover"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-2 text-body font-medium text-fg">
          <span className={cn('oc-icon-badge size-7 rounded-lg', iconCls)}>
            {subsystemIcon(card.id)}
          </span>
          <span className="truncate">{card.title}</span>
        </span>
        <Badge tone={card.tone} size="sm">
          {card.statusLabel}
        </Badge>
      </div>

      <div className="text-xl font-bold tracking-tight text-fg tabular-nums">
        {card.primaryValue}
      </div>

      <div className="text-caption font-medium text-body">{card.secondaryValue}</div>

      <div className="mt-auto flex items-center justify-between gap-2 border-t border-line pt-2 text-caption text-muted">
        <span className="line-clamp-1">{card.plainHint}</span>
        <ArrowRight
          size={13}
          className="shrink-0 text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-fg"
        />
      </div>
    </button>
  )
}

export function StatusWallView({
  snapshot,
  loading,
  refreshing,
  autoRefresh,
  fullscreen,
  windowDays,
  traceState,
  onToggleAutoRefresh,
  onRefresh,
  onToggleFullscreen,
  onWindowDaysChange,
  onTraceQueryChange,
  onTraceSubmit,
  onNavigate,
  onOpenTraceDetail,
}: StatusWallViewProps) {
  const verdict = computeOverallVerdict(snapshot)
  const cards = buildSubsystemCards(snapshot)
  const firingAlerts = snapshot?.opsOverview?.current_actions?.firing_alerts ?? []
  const openIncidents = snapshot?.opsOverview?.current_actions?.open_incidents ?? []
  const recentFiring = snapshot?.alertsSummary?.rules.recent_firing ?? []

  return (
    <div
      data-testid="admin-status-wall"
      data-fullscreen={fullscreen ? '1' : '0'}
      className={cn(
        'flex flex-col gap-4',
        fullscreen && 'fixed inset-0 z-[var(--z-viewer)] overflow-y-auto bg-canvas p-4 sm:p-6',
      )}
    >
      <StatusWallHero
        verdict={verdict}
        loading={loading && !snapshot}
        refreshing={refreshing}
        autoRefresh={autoRefresh}
        fullscreen={fullscreen}
        windowDays={windowDays}
        fetchedAt={snapshot?.fetchedAt ?? null}
        sourceOk={snapshot?.sourceStatus.ok ?? 0}
        sourceTotal={snapshot?.sourceStatus.total ?? 9}
        onToggleAutoRefresh={onToggleAutoRefresh}
        onRefresh={onRefresh}
        onToggleFullscreen={onToggleFullscreen}
        onWindowDaysChange={onWindowDaysChange}
        onNavigate={onNavigate}
      />

      {/* 6 大核心生命体征卡片：一屏看懂核心运行面 */}
      <section aria-label="六大核心运行体征" className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {cards.map((card) => (
          <SubsystemTile key={card.id} card={card} onNavigate={onNavigate} />
        ))}
      </section>

      {/* 24 小时实时对话趋势 + 算力与容器容量水位 */}
      <StatusWallCharts snapshot={snapshot} loading={loading} onNavigate={onNavigate} />

      {/* 整合：核心健康体检（量化评估）+ 自动体检（RSI 闭环）+ 单次对话耗时秒查（Trace 瀑布） */}
      <StatusWallInsights
        snapshot={snapshot}
        traceState={traceState}
        onTraceQueryChange={onTraceQueryChange}
        onTraceSubmit={onTraceSubmit}
        onNavigate={onNavigate}
        onOpenTraceDetail={onOpenTraceDetail}
      />

      {/* 底部实时告警与快捷排障通道 */}
      <SectionCard
        title="当前告警与故障动态"
        hint="有任何异常都会在这里第一时间亮灯提醒；全绿表示一切平稳"
        action={
          <div className="flex items-center gap-2">
            <Button size="sm" variant="ghost" onClick={() => onNavigate('alerts')}>
              <span>告警中心</span>
              <ArrowRight size={13} />
            </Button>
            <Button size="sm" variant="ghost" onClick={() => onNavigate('selfheal')}>
              <span>自动自愈</span>
              <ArrowRight size={13} />
            </Button>
          </div>
        }
      >
        {firingAlerts.length === 0 && openIncidents.length === 0 && recentFiring.length === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-surface-2 px-4 py-3">
            <div className="flex items-center gap-2 text-body font-medium text-success">
              <CheckCircle2 size={16} />
              <span>当前 0 条活跃告警、0 个未关闭故障，平台运行平稳</span>
            </div>
            <span className="text-caption text-muted">
              {fullscreen ? '按 Esc 键或点击右上角「退出全屏」返回管理菜单' : '可点右上角「全屏大屏」铺满显示器实时盯盘'}
            </span>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {openIncidents.map((inc) => (
              <div
                key={inc.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-caption"
              >
                <span className="inline-flex items-center gap-1.5 font-medium text-danger">
                  <AlertTriangle size={14} />
                  进行中故障：{inc.condition_key}
                </span>
                <span className="text-muted">发生于 {formatShortDateTime(inc.opened_at)}</span>
              </div>
            ))}
            {recentFiring.map((al) => (
              <div
                key={`${al.rule_id}-${al.fired_at}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-caption"
              >
                <span className="inline-flex items-center gap-1.5 font-medium text-warning">
                  <BellRing size={14} />
                  活跃告警规则：{al.rule_id}
                </span>
                <span className="text-muted">触发于 {formatShortDateTime(al.fired_at)}</span>
              </div>
            ))}
          </div>
        )}
      </SectionCard>
    </div>
  )
}

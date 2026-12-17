import {
  ArrowRight,
  Clock,
  Gauge,
  ListTree,
  Search,
  ShieldCheck,
  WandSparkles,
} from 'lucide-react'
import type { FormEvent } from 'react'
import { Badge, Button } from '../../../components/ui'
import { cn } from '../../../lib/utils'
import { SectionCard } from '../../components'
import {
  formatDurationMs,
  formatShortDateTime,
  translateEvalMetricToPlain,
  translateTraceStagesToPlain,
} from './statusWallMapper'
import type { StatusWallSnapshot, StatusWallTraceState } from './types'

interface StatusWallInsightsProps {
  snapshot: StatusWallSnapshot | null
  traceState: StatusWallTraceState
  onTraceQueryChange: (val: string) => void
  onTraceSubmit: () => void
  onNavigate: (tab: string) => void
  onOpenTraceDetail: (traceId: string) => void
}

export function StatusWallInsights({
  snapshot,
  traceState,
  onTraceQueryChange,
  onTraceSubmit,
  onNavigate,
  onOpenTraceDetail,
}: StatusWallInsightsProps) {
  const sysEval = snapshot?.systemEval ?? null
  const plainMetrics = (sysEval?.metrics ?? []).map(translateEvalMetricToPlain)
  const sortedMetrics = [...plainMetrics].sort((a, b) => {
    const rank = { danger: 0, warning: 1, success: 2, neutral: 3 }
    return rank[a.tone] - rank[b.tone]
  })
  const topMetrics = sortedMetrics.slice(0, 6)

  const rsi = snapshot?.rsiCockpit ?? null
  const harborLatest = rsi?.harborHistory?.latest ?? null
  const timerBacked = Boolean(
    rsi?.harborHistory?.recentRuns?.some((r) => !r.dryRun && r.persisted),
  )
  const busStats = rsi?.eventBus?.stats ?? null

  const traceWf = traceState.result?.waterfall ?? null
  const traceCore = traceState.result?.trace ?? null
  const traceStages = traceWf
    ? translateTraceStagesToPlain(traceWf.stages, traceWf.totalDurationMs)
    : []

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    onTraceSubmit()
  }

  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
      {/* 1. 整合原「系统量化评估」→ 大白话体检表 */}
      <SectionCard
        title="核心健康体检（量化评估）"
        hint="把复杂技术指标翻译成白话结论，优先把波动项置顶"
        action={
          <Button size="sm" variant="ghost" onClick={() => onNavigate('systemEval')}>
            <Gauge size={13} />
            <span>完整评估</span>
            <ArrowRight size={13} />
          </Button>
        }
      >
        {!sysEval ? (
          <p className="py-6 text-center text-body text-muted">
            正在同步量化体检数据…
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="rounded-lg bg-surface-2 px-2 py-2">
                <div className="text-body font-semibold text-fg tabular-nums">
                  {sysEval.summary.measuredCount}
                </div>
                <div className="text-caption text-muted">已实测指标</div>
              </div>
              <div className="rounded-lg bg-surface-2 px-2 py-2">
                <div
                  className={cn(
                    'text-body font-semibold tabular-nums',
                    sysEval.summary.breachCount > 0 ? 'text-danger' : 'text-success',
                  )}
                >
                  {sysEval.summary.breachCount}
                </div>
                <div className="text-caption text-muted">超标项</div>
              </div>
              <div className="rounded-lg bg-surface-2 px-2 py-2">
                <div className="text-body font-semibold text-fg tabular-nums">
                  {sysEval.dataHealth.traceLinkedPct === null
                    ? '—'
                    : `${sysEval.dataHealth.traceLinkedPct.toFixed(0)}%`}
                </div>
                <div className="text-caption text-muted">追踪完整率</div>
              </div>
            </div>

            <div className="flex flex-col gap-2">
              {topMetrics.map((m) => (
                <div
                  key={m.id}
                  className="rounded-lg border border-line bg-surface px-3 py-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-body font-medium text-fg">{m.plainName}</span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className="text-body font-semibold text-fg tabular-nums">
                        {m.currentText}
                      </span>
                      <Badge tone={m.tone} size="sm">
                        {m.statusLabel}
                      </Badge>
                    </div>
                  </div>
                  <p className="mt-0.5 text-caption text-muted">{m.plainDesc}</p>
                </div>
              ))}
            </div>
          </div>
        )}
      </SectionCard>

      {/* 2. 整合原「RSI 评测闭环」→ 大白话后台自动巡检 */}
      <SectionCard
        title="后台自动体检与体验顺畅度"
        hint="定时零成本自动巡检历史故障与系统内部消息流转"
        action={
          <Button size="sm" variant="ghost" onClick={() => onNavigate('rsiCockpit')}>
            <WandSparkles size={13} />
            <span>巡检详情</span>
            <ArrowRight size={13} />
          </Button>
        }
      >
        {!rsi ? (
          <p className="py-6 text-center text-body text-muted">
            正在同步后台自动巡检状态…
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="rounded-lg border border-line bg-surface p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-body font-medium text-fg">
                  <ShieldCheck size={15} className="text-success" />
                  6 小时自动回放体检
                </span>
                <Badge tone={timerBacked ? 'success' : 'neutral'} size="sm">
                  {timerBacked ? '定时运行中' : '已就绪'}
                </Badge>
              </div>
              <div className="mt-2 grid grid-cols-2 gap-2 text-caption text-muted">
                <div>
                  最近执行：
                  <span className="font-medium text-fg">
                    {formatShortDateTime(harborLatest?.executedAt)}
                  </span>
                </div>
                <div>
                  累计留档：
                  <span className="font-medium text-fg">
                    {rsi.harborHistory?.totalRecorded ?? 0} 次
                  </span>
                </div>
                <div>
                  安全防篡改：
                  <span className="font-medium text-success">
                    已锁定（{rsi.examGuard.ruleCount} 条规则）
                  </span>
                </div>
                <div>
                  可调安全旋钮：
                  <span className="font-medium text-fg">{rsi.tunableKnobs.length} 项</span>
                </div>
              </div>
            </div>

            <div className="rounded-lg border border-line bg-surface p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-body font-medium text-fg">近期用户卡顿/失败摩擦</span>
                <Badge
                  tone={
                    rsi.health.status === 'healthy'
                      ? 'success'
                      : rsi.health.status === 'attention'
                        ? 'warning'
                        : 'danger'
                  }
                  size="sm"
                >
                  {rsi.health.status === 'healthy'
                    ? '顺畅'
                    : rsi.health.status === 'attention'
                      ? '轻微摩擦'
                      : '待关注'}
                </Badge>
              </div>
              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-caption text-muted">
                <span>
                  累计记录 {rsi.health.totalFrictionEvents} 次（失败/中断{' '}
                  {rsi.health.failedOrAbandonedCount}）
                </span>
                <span>
                  自动恢复率{' '}
                  {rsi.health.autoRecoveryRatePct === null
                    ? '—'
                    : `${rsi.health.autoRecoveryRatePct.toFixed(0)}%`}
                </span>
              </div>
            </div>

            <div className="rounded-lg border border-line bg-surface p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-body font-medium text-fg">平台内部消息总线</span>
                <Badge
                  tone={busStats && busStats.deadLetterCount > 0 ? 'warning' : 'success'}
                  size="sm"
                >
                  {busStats && busStats.deadLetterCount > 0
                    ? `丢信 ${busStats.deadLetterCount}`
                    : '0 丢信'}
                </Badge>
              </div>
              <p className="mt-1 text-caption text-muted">
                {busStats
                  ? `已安全投递 ${busStats.deliveredCount} 条系统事件，在线订阅组件 ${busStats.subscriberCount} 个`
                  : '进程内事件总线正常待命'}
              </p>
            </div>
          </div>
        )}
      </SectionCard>

      {/* 3. 整合原「Trace 分阶段瀑布」→ 一键秒查单次对话慢在哪里 */}
      <SectionCard
        title="单次对话耗时秒查"
        hint="遇到哪条回复慢或失败，贴入请求编号一眼看出卡在哪一步"
        action={
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              traceCore
                ? onOpenTraceDetail(traceCore.trace_id)
                : onNavigate('traceWaterfall')
            }
          >
            <ListTree size={13} />
            <span>完整瀑布</span>
            <ArrowRight size={13} />
          </Button>
        }
      >
        <form onSubmit={handleSubmit} className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search
              size={14}
              className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted"
            />
            <input
              type="text"
              value={traceState.query}
              onChange={(e) => onTraceQueryChange(e.target.value)}
              placeholder="粘贴请求编号（traceId），如 tr_xxx…"
              aria-label="输入请求编号查询对话耗时"
              className="w-full rounded-lg border border-line bg-surface py-1.5 pr-3 pl-8 text-body text-fg placeholder:text-faint focus:border-accent focus:outline-none"
            />
          </div>
          <Button size="sm" variant="primary" type="submit" disabled={traceState.loading}>
            {traceState.loading ? '查询中' : '查耗时'}
          </Button>
        </form>

        {traceState.error && (
          <p className="mt-2.5 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-caption text-danger">
            {traceState.error}
          </p>
        )}

        {!traceState.result && !traceState.error && (
          <div className="mt-3 rounded-lg border border-line bg-surface-2 px-3 py-4 text-caption text-muted">
            <div className="flex items-center gap-1.5 font-medium text-fg">
              <Clock size={14} className="text-accent" />
              怎么用这个慢请求定位器？
            </div>
            <p className="mt-1">
              当用户反馈「刚才那句回得很慢」时，复制对话里的请求编号粘贴进来，这里会直接拆出
              <strong className="text-fg">排队 → 选模型 → 吐首字 → 思考 → 用工具 → 存盘</strong>
              每一步花了几秒，不用看一行代码就能看出瓶颈。
            </p>
          </div>
        )}

        {traceCore && traceWf && (
          <div className="mt-3 flex flex-col gap-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface-2 px-3 py-2 text-caption">
              <span className="truncate font-medium text-fg">
                模型：{traceCore.model || '默认'} · 用户：{traceCore.username || traceCore.user_id}
              </span>
              <Badge tone="neutral" size="sm">
                总耗时 {formatDurationMs(traceWf.totalDurationMs)}
              </Badge>
            </div>
            <div className="flex flex-col gap-2">
              {traceStages.map((st) => {
                const barCls =
                  st.tone === 'danger'
                    ? 'bg-danger'
                    : st.tone === 'warning'
                      ? 'bg-warning'
                      : st.tone === 'success'
                        ? 'bg-success'
                        : 'bg-muted'
                return (
                  <div key={st.key} className="flex flex-col gap-1">
                    <div className="flex items-center justify-between gap-2 text-caption">
                      <span className="font-medium text-fg" title={st.plainDesc}>
                        {st.plainName}
                      </span>
                      <span className="text-muted tabular-nums">{st.durationText}</span>
                    </div>
                    <div className="relative h-2 w-full overflow-hidden rounded-full bg-surface-2">
                      {st.widthPct > 0 && (
                        <div
                          className={cn('absolute top-0 h-full rounded-full', barCls)}
                          style={{ left: `${st.offsetPct}%`, width: `${st.widthPct}%` }}
                        />
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </SectionCard>
    </div>
  )
}

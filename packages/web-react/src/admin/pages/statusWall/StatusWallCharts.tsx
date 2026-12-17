import { ArrowRight, Boxes, Server, TrendingUp } from 'lucide-react'
import { Badge, Button } from '../../../components/ui'
import { cn } from '../../../lib/utils'
import { SectionCard, lineConfig } from '../../components'
import { ChartPanel } from '../dashboard/DashboardPanels'
import { hourShort } from '../dashboard/format'
import { computeWindowSuccessRate, formatDurationMs, formatPctPlain } from './statusWallMapper'
import type { StatusWallSnapshot } from './types'

interface StatusWallChartsProps {
  snapshot: StatusWallSnapshot | null
  loading: boolean
  onNavigate: (tab: string) => void
}

function MeterBar({ pct, tone }: { pct: number; tone: 'success' | 'warning' | 'danger' | 'neutral' }) {
  const safePct = Math.max(0, Math.min(100, Math.round(pct)))
  const fillCls =
    tone === 'danger'
      ? 'bg-danger'
      : tone === 'warning'
        ? 'bg-warning'
        : tone === 'success'
          ? 'bg-success'
          : 'bg-muted'
  return (
    <div className="h-2 w-full overflow-hidden rounded-full bg-surface-2">
      <div className={cn('h-full rounded-full transition-all', fillCls)} style={{ width: `${safePct}%` }} />
    </div>
  )
}

export function StatusWallCharts({ snapshot, loading, onNavigate }: StatusWallChartsProps) {
  const reqSeries = snapshot?.reqSeries ?? []
  const windows = snapshot?.opsOverview?.slo?.windows
  const w15 = computeWindowSuccessRate(windows?.last_15m)
  const w1h = computeWindowSuccessRate(windows?.last_1h)
  const w24 = computeWindowSuccessRate(windows?.last_24h)

  const pool = snapshot?.pool
  const poolAvailPct = pool && pool.total > 0 ? (pool.active / pool.total) * 100 : 0
  const poolTone = !pool
    ? 'neutral'
    : pool.banned > 0
      ? 'danger'
      : pool.cooldown > 0
        ? 'warning'
        : 'success'

  const hosts = snapshot?.hosts
  const hostPct = hosts && hosts.capacity > 0 ? (hosts.used / hosts.capacity) * 100 : 0
  const hostTone = !hosts || hosts.capacity === 0
    ? 'neutral'
    : hostPct >= 90
      ? 'danger'
      : hostPct >= 75
        ? 'warning'
        : 'success'

  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
      <div className="flex flex-col gap-3 xl:col-span-2">
        <ChartPanel
          title="近 24 小时对话流量与稳定曲线"
          hint="绿线为成功回复，红线为失败请求；红线贴近底部说明用户体验很平稳"
          height={230}
          loading={loading && !snapshot}
          error={!loading && snapshot !== null && snapshot.reqSeries === null}
          empty={reqSeries.length === 0}
          data={reqSeries}
          action={
            <Button size="sm" variant="ghost" onClick={() => onNavigate('dashboard')}>
              <span>经营总览</span>
              <ArrowRight size={13} />
            </Button>
          }
          build={(theme) =>
            lineConfig(theme, {
              labels: reqSeries.map((r) => hourShort(r.hour, false)),
              series: [
                {
                  label: '成功对话',
                  data: reqSeries.map((r) => Number(r.success) || 0),
                  colorToken: 'success',
                  fill: true,
                },
                {
                  label: '失败对话',
                  data: reqSeries.map((r) => Number(r.error) || 0),
                  colorToken: 'danger',
                },
              ],
            })
          }
        />

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {[
            { label: '最近 15 分钟', stat: w15, win: windows?.last_15m },
            { label: '最近 1 小时', stat: w1h, win: windows?.last_1h },
            { label: '最近 24 小时', stat: w24, win: windows?.last_24h },
          ].map((item) => {
            const tone =
              item.stat.rate === null
                ? 'neutral'
                : item.stat.rate >= 0.98
                  ? 'success'
                  : item.stat.rate >= 0.94
                    ? 'warning'
                    : 'danger'
            return (
              <div
                key={item.label}
                className="oc-surface-card flex flex-col gap-1 rounded-xl px-3.5 py-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-caption text-muted">{item.label}</span>
                  <Badge tone={tone} size="sm">
                    {item.stat.total > 0 ? formatPctPlain(item.stat.rate, 1) : '暂无流量'}
                  </Badge>
                </div>
                <div className="text-body font-semibold text-fg tabular-nums">
                  成功 {item.win?.success ?? 0} · 失败 {item.win?.failure ?? 0}
                </div>
                <div className="text-caption text-muted">
                  普通回复 {formatDurationMs(item.win?.latency_ms.p50)} · 较慢{' '}
                  {formatDurationMs(item.win?.latency_ms.p95)}
                </div>
              </div>
            )
          })}
        </div>
      </div>

      <SectionCard
        title="算力号池与服务器水位"
        hint="号池充足、主机水位低于 75% 就不用担心卡顿或爆盘"
        action={
          <Button size="sm" variant="ghost" onClick={() => onNavigate('pools')}>
            <span>管理资源</span>
            <ArrowRight size={13} />
          </Button>
        }
      >
        <div className="flex flex-col gap-4">
          <div className="rounded-lg border border-line bg-surface p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-body font-medium text-fg">
                <Boxes size={15} className="text-accent" />
                模型账号池可用度
              </span>
              <Badge tone={poolTone} size="sm">
                {pool ? `${pool.active} / ${pool.total}` : '未获取'}
              </Badge>
            </div>
            <div className="mt-2">
              <MeterBar pct={poolAvailPct} tone={poolTone} />
            </div>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-caption text-muted">
              <span>冷却 {pool?.cooldown ?? 0} · 异常 {pool?.banned ?? 0}</span>
              <span>
                平均健康 {pool ? `${Math.round(pool.avg_health)}%` : '—'}
              </span>
            </div>
          </div>

          <div className="rounded-lg border border-line bg-surface p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-body font-medium text-fg">
                <Server size={15} className="text-accent" />
                宿主机容器容量
              </span>
              <Badge tone={hostTone} size="sm">
                {hosts && hosts.capacity > 0 ? `${Math.round(hostPct)}%` : '单机运行'}
              </Badge>
            </div>
            <div className="mt-2">
              <MeterBar pct={hostPct} tone={hostTone} />
            </div>
            <div className="mt-2 flex flex-col gap-1.5">
              {hosts && hosts.per_host.length > 0 ? (
                hosts.per_host.slice(0, 4).map((h) => {
                  const pct = h.max > 0 ? Math.round((h.active / h.max) * 100) : 0
                  return (
                    <div
                      key={h.uuid}
                      className="flex items-center justify-between gap-2 text-caption text-muted"
                    >
                      <span className="truncate text-fg">{h.name}</span>
                      <span className="shrink-0 tabular-nums">
                        {h.active}/{h.max} ({pct}%)
                      </span>
                    </div>
                  )
                })
              ) : (
                <span className="text-caption text-muted">
                  当前容器运行稳定，无主机容量紧张告警
                </span>
              )}
            </div>
          </div>

          <div className="rounded-lg border border-line bg-surface p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-body font-medium text-fg">
                <TrendingUp size={15} className="text-accent" />
                今日活跃概况（24h）
              </span>
              <button
                type="button"
                onClick={() => onNavigate('users')}
                className="text-caption font-medium text-accent hover:underline"
              >
                看用户 →
              </button>
            </div>
            <div className="mt-2 grid grid-cols-3 gap-2 text-center">
              <div className="rounded-md bg-surface-2 px-2 py-1.5">
                <div className="text-body font-semibold text-fg tabular-nums">
                  {snapshot?.dau?.active_users ?? '—'}
                </div>
                <div className="text-caption text-muted">活跃人数</div>
              </div>
              <div className="rounded-md bg-surface-2 px-2 py-1.5">
                <div className="text-body font-semibold text-fg tabular-nums">
                  {snapshot?.dau?.new_users ?? '—'}
                </div>
                <div className="text-caption text-muted">新增用户</div>
              </div>
              <div className="rounded-md bg-surface-2 px-2 py-1.5">
                <div className="text-body font-semibold text-fg tabular-nums">
                  {snapshot?.dau?.paying_users ?? '—'}
                </div>
                <div className="text-caption text-muted">付费活跃</div>
              </div>
            </div>
          </div>
        </div>
      </SectionCard>
    </div>
  )
}

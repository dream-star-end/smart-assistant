import {
  Activity,
  CheckCircle2,
  CreditCard,
  KeyRound,
  LayoutDashboard,
  RefreshCw,
  Server,
  Sparkles,
  TrendingUp,
  UserPlus,
  Users,
} from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { Badge, Button } from '../../../components/ui'
import {
  PageHeader,
  RangePreset,
  StatCard,
  StatCardRow,
  barConfig,
  donutConfig,
  lineConfig,
} from '../../components'
import { AdvancedDetailsSection } from '../../components/AdvancedDetailsSection'
import { adminGet } from '../../lib/adminApi'
import { useAdminPoll } from '../../lib/useAdminPoll'
import { getAdminPage } from '../../routesMeta'
import { useAdminRoute } from '../../router'
import { QuickShortcutsRow, SystemPulseHeroCard } from './DashboardHeroAndShortcuts'
import {
  type AlertEvent7dRow,
  AlertsCard,
  type AlertsSummary,
  ChartPanel,
} from './DashboardPanels'
import { dayShort, fmtCompact, fmtInt, fmtPct, fmtYuan, hourShort } from './format'
import { useLoad } from './useLoad'

// ── 后端响应形状（对齐 commercial adminStats.ts；只取消费到的字段） ──────────
type ActivityStats = {
  active_users: number
  returning_users: number
  new_users: number
  paying_users: number
}
type RevenueRow = {
  day: string
  paid_amount_cents: string
  new_subscriptions: number
  orders_paid: number
}
type SignupRow = { day: string; signups: number; verified: number }
type ReqBucket = {
  hour: string
  success: number
  error: number
  total: number
  users: number
  tokens: string
}
type AccountPool = {
  total: number
  active: number
  cooldown: number
  disabled: number
  banned: number
  avg_health: number
  today_requests: number
  today_success_rate: number
}
type HostItem = { uuid: string; name: string; active: number; max: number; status: string }
type HostsUtil = { used: number; capacity: number; per_host: HostItem[] }
type LifetimeStats = {
  total_users: number
  total_paying_users: number
  total_revenue_cents: string
  total_orders_paid: number
  total_requests: string
  total_tokens: string
  first_paid_at: string | null
  days_in_operation: number
}

type DashData = {
  dau: ActivityStats | null
  revenue: RevenueRow[] | null
  signups: SignupRow[] | null
  reqSeries: ReqBucket[] | null
  pool: AccountPool | null
  hosts: HostsUtil | null
  alerts7d: AlertEvent7dRow[] | null
  alertsSummary: AlertsSummary | null
}

const val = <T,>(r: PromiseSettledResult<T>): T | null =>
  r.status === 'fulfilled' ? r.value : null
const rows = <T,>(r: PromiseSettledResult<{ rows: T[] }>): T[] | null =>
  r.status === 'fulfilled' ? (r.value?.rows ?? []) : null

// DAU 窗口用数字代理喂 RangePreset（value → window 串）。
const DAU_OPTS = [
  { label: '24h', value: 1 },
  { label: '7d', value: 7 },
  { label: '30d', value: 30 },
]
const REQ_OPTS = [
  { label: '24h', value: 24 },
  { label: '3d', value: 72 },
  { label: '7d', value: 168 },
]
const dauWindowOf = (v: number): '24h' | '7d' | '30d' => (v === 7 ? '7d' : v === 30 ? '30d' : '24h')
const dauWindowLabel = (v: number): string => (v === 7 ? '7 天' : v === 30 ? '30 天' : '24 小时')

export default function DashboardPage() {
  const meta = getAdminPage('dashboard')
  const { navigate } = useAdminRoute()
  const [dauV, setDauV] = useLocalNum('dashDauWindow', 1)
  const [reqV, setReqV] = useLocalNum('dashReqHours', 24)
  const dauWindow = dauWindowOf(dauV)

  // 主聚合（30s 轮询）。每端点独立 settled，单点失败不传染其它卡（对齐 vanilla）。
  const poll = useAdminPoll<DashData>(
    async () => {
      const [dau, rev, sig, req, pool, hosts, a7d, asum] = await Promise.allSettled([
        adminGet<ActivityStats>('/stats/dau', { window: dauWindow }),
        adminGet<{ rows: RevenueRow[] }>('/stats/revenue-by-day', { days: 14 }),
        adminGet<{ rows: SignupRow[] }>('/stats/signups-by-day', { days: 14 }),
        adminGet<{ rows: ReqBucket[] }>('/stats/request-series', { hours: reqV }),
        adminGet<AccountPool>('/stats/account-pool'),
        adminGet<HostsUtil>('/stats/hosts-utilization'),
        adminGet<{ rows: AlertEvent7dRow[] }>('/stats/alert-events-7d'),
        adminGet<AlertsSummary>('/stats/alerts-summary'),
      ])
      return {
        dau: val(dau),
        revenue: rows(rev),
        signups: rows(sig),
        reqSeries: rows(req),
        pool: val(pool),
        hosts: val(hosts),
        alerts7d: rows(a7d),
        alertsSummary: val(asum),
      }
    },
    { intervalMs: 30_000, deps: [dauWindow, reqV] },
  )

  // 运营至今累计（首载 + 手动刷新，不进 30s 轮询）。
  const lifetime = useLoad<LifetimeStats>(() => adminGet<LifetimeStats>('/stats/lifetime'), [])

  const d = poll.data
  const first = poll.loading && !d
  const failed = poll.error && !d

  // ── KPI 派生 ──
  const reqTotal = d?.reqSeries?.reduce((a, r) => a + (Number(r.total) || 0), 0) ?? 0
  const reqSuccess = d?.reqSeries?.reduce((a, r) => a + (Number(r.success) || 0), 0) ?? 0
  const reqErr = reqTotal - reqSuccess
  const errRate = reqTotal > 0 ? reqErr / reqTotal : 0
  const successRate = reqTotal > 0 ? reqSuccess / reqTotal : 1
  const rev7 = d?.revenue?.slice(-7) ?? [];
  const cents7 = rev7.reduce((a, r) => a + (Number(r.paid_amount_cents) || 0), 0);
  const orders7 = rev7.reduce((a, r) => a + (Number(r.orders_paid) || 0), 0);
  const rev14Cents = (d?.revenue ?? []).reduce((a, r) => a + (Number(r.paid_amount_cents) || 0), 0);
  const rev14Subs = (d?.revenue ?? []).reduce((a, r) => a + (Number(r.new_subscriptions) || 0), 0);
  const hasRevenueActivity = rev14Cents > 0 || rev14Subs > 0;
  const reqWinLabel = reqV >= 168 ? "7 天" : reqV >= 72 ? "3 天" : "24 小时";
  const poolAvail = d?.pool ? `${d.pool.active} / ${d.pool.total}` : '—'
  const poolTone = d?.pool
    ? d.pool.total === 0
      ? 'neutral'
      : d.pool.active === d.pool.total
        ? 'success'
        : d.pool.cooldown > 0
          ? 'warning'
          : 'danger'
    : 'danger'
  const hostUsed = Number(d?.hosts?.used ?? 0)
  const hostCap = Number(d?.hosts?.capacity ?? 0)
  const hostPct = hostCap > 0 ? hostUsed / hostCap : 0
  const firing = d?.alertsSummary?.rules.firing ?? 0

  const winLabel = `窗口 ${dauWindowLabel(dauV)}`

  return (
    <div className="flex flex-col gap-5">
      <PageHeaderRow
        title={meta.title}
        desc={meta.desc}
        firing={firing}
        onRefresh={() => {
          poll.refresh()
          lifetime.reload()
        }}
        refreshing={poll.loading}
        dauV={dauV}
        onDau={setDauV}
      />

      {/* 首屏白话结论横幅 + 高频快捷操作 */}
      <SystemPulseHeroCard
        loading={first}
        failed={!!failed}
        firing={firing}
        errRate={errRate}
        hasReqData={Boolean(d?.reqSeries && reqTotal > 0)}
        successRate={successRate}
        poolAvail={poolAvail}
        poolCooldown={d?.pool?.cooldown ?? 0}
        poolBanned={d?.pool?.banned ?? 0}
        hostPct={hostPct}
        hasHostCap={hostCap > 0}
        onNavigate={(tab) => navigate(tab)}
      />

      {/* 移动端将核心 KPI 置于快捷入口之前，保证首屏先看到关键数字；桌面端快捷入口置顶 */}
      <div className="flex flex-col gap-5">
        <QuickShortcutsRow
          onNavigate={(tab) => navigate(tab)}
          className="order-2 sm:order-1"
        />

        <div className="order-1 flex flex-col gap-4 sm:order-2">
          {/* 分组 1：核心经营 */}
          <section aria-label="核心经营" className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-caption font-semibold tracking-wide text-muted">核心经营</h2>
              <span className="text-caption text-faint">{winLabel} · 点击卡片钻取明细</span>
            </div>
            <StatCardRow>
              <ClickableCard onClick={() => navigate("users")} label="查看活跃用户">
                <StatCard
                  label="活跃用户 DAU"
                  value={d?.dau ? fmtInt(d.dau.active_users) : "—"}
                  hint={d?.dau ? winLabel : failed ? "加载失败" : winLabel}
                  tone="accent"
                  icon={Users}
                  loading={first}
                />
              </ClickableCard>
              <ClickableCard onClick={() => navigate("users")} label="查看新注册用户">
                <StatCard
                  label="窗口新注册"
                  value={d?.dau ? fmtInt(d.dau.new_users) : "—"}
                  hint={`${winLabel} · 首次注册`}
                  tone={d?.dau && d.dau.new_users > 0 ? "success" : "neutral"}
                  icon={UserPlus}
                  loading={first}
                />
              </ClickableCard>
              <ClickableCard onClick={() => navigate("users")} label="查看付费用户">
                <StatCard
                  label="付费用户"
                  value={d?.dau ? fmtInt(d.dau.paying_users) : "—"}
                  hint={`${winLabel} · 有充值`}
                  tone={d?.dau && d.dau.paying_users > 0 ? "success" : "neutral"}
                  icon={CreditCard}
                  loading={first}
                />
              </ClickableCard>
              <ClickableCard onClick={() => navigate("orders")} label="查看充值订单">
                <StatCard
                  label="7 天营收"
                  value={d?.revenue ? fmtYuan(cents7) : "—"}
                  hint={d?.revenue ? `${orders7} 笔 · 最近 7 天` : "加载失败"}
                  tone={cents7 > 0 ? "success" : "neutral"}
                  icon={TrendingUp}
                  loading={first}
                />
              </ClickableCard>
            </StatCardRow>
          </section>

          {/* 分组 2：运行态势 */}
          <section aria-label="运行态势" className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-caption font-semibold tracking-wide text-muted">运行态势</h2>
              <span className="text-caption text-faint">请求窗口 {reqWinLabel} · 实时水位</span>
            </div>
            <StatCardRow>
              <ClickableCard onClick={() => navigate("health")} label="查看服务健康与请求量">
                <StatCard
                  label={`请求量 · ${reqWinLabel}`}
                  value={d?.reqSeries ? fmtInt(reqTotal) : "—"}
                  hint={d?.reqSeries ? `错误率 ${fmtPct(errRate, 2)}` : "加载失败"}
                  tone={
                    !d?.reqSeries
                      ? "danger"
                      : errRate > 0.05
                        ? "danger"
                        : errRate > 0.01
                          ? "warning"
                          : "neutral"
                  }
                  icon={Activity}
                  loading={first}
                />
              </ClickableCard>
              <ClickableCard onClick={() => navigate("health")} label="查看请求成功率">
                <StatCard
                  label="请求成功率"
                  value={d?.reqSeries ? fmtPct(successRate, 2) : "—"}
                  hint={d?.reqSeries ? `成功 ${fmtInt(reqSuccess)} / ${fmtInt(reqTotal)}` : "加载失败"}
                  tone={
                    !d?.reqSeries
                      ? "danger"
                      : successRate >= 0.99
                        ? "success"
                        : successRate >= 0.95
                          ? "warning"
                          : "danger"
                  }
                  icon={CheckCircle2}
                  loading={first}
                />
              </ClickableCard>
              <ClickableCard onClick={() => navigate("pools")} label="查看服务池">
                <StatCard
                  label="订阅账号可用"
                  value={poolAvail}
                  hint={
                    d?.pool
                      ? d.pool.cooldown > 0
                        ? `${d.pool.cooldown} 冷却`
                        : d.pool.disabled + d.pool.banned > 0
                          ? `${d.pool.disabled + d.pool.banned} 禁用/封禁`
                          : "全部健康"
                      : "加载失败"
                  }
                  tone={poolTone}
                  icon={KeyRound}
                  loading={first}
                />
              </ClickableCard>
              <ClickableCard onClick={() => navigate("hosts")} label="查看主机">
                <StatCard
                  label="虚机利用率"
                  value={d?.hosts ? (hostCap > 0 ? fmtPct(hostPct, 0) : "—") : "—"}
                  hint={d?.hosts ? `${hostUsed} / ${hostCap} 容量` : "加载失败"}
                  tone={
                    !d?.hosts
                      ? "danger"
                      : hostPct >= 0.9
                        ? "danger"
                        : hostPct >= 0.7
                          ? "warning"
                          : "neutral"
                  }
                  icon={Server}
                  loading={first}
                />
              </ClickableCard>
            </StatCardRow>
          </section>
        </div>
      </div>

      {/* 核心趋势图两列（请求趋势 + 每日营收） */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <ChartPanel
          title="请求趋势"
          hint={`最近 ${reqV >= 168 ? '7 天' : reqV >= 72 ? '3 天' : '24 小时'} · 成功 / 错误 / 独立用户`}
          action={<RangePreset options={REQ_OPTS} value={reqV} onChange={setReqV} />}
          loading={first}
          error={!!failed || (!!d && !d.reqSeries)}
          empty={!!d?.reqSeries && d.reqSeries.length === 0}
          data={d?.reqSeries}
          build={(t) =>
            lineConfig(t, {
              labels: (d?.reqSeries ?? []).map((r) => hourShort(r.hour, reqV > 24)),
              series: [
                {
                  label: '成功',
                  data: (d?.reqSeries ?? []).map((r) => Number(r.success) || 0),
                  colorToken: 'success',
                  fill: true,
                },
                {
                  label: '错误',
                  data: (d?.reqSeries ?? []).map((r) => Number(r.error) || 0),
                  colorToken: 'danger',
                },
                {
                  label: '独立用户',
                  data: (d?.reqSeries ?? []).map((r) => Number(r.users) || 0),
                  colorToken: 'warning',
                },
              ],
            })
          }
        />
        <ChartPanel
          title="每日营收"
          hint={
            d?.revenue
              ? `合计 ${fmtYuan(rev14Cents)} · 新订阅 ${fmtInt(rev14Subs)} 笔 · 左轴金额 / 右轴订阅`
              : "最近 14 天 · 左轴金额 / 右轴订阅"
          }
          loading={first}
          error={!!failed || (!!d && !d.revenue)}
          empty={!!d?.revenue && (d.revenue.length === 0 || !hasRevenueActivity)}
          emptyText="近 14 天暂无付费订单或新订阅"
          data={d?.revenue}
          build={(t) =>
            barConfig(t, {
              labels: (d?.revenue ?? []).map((r) => dayShort(r.day)),
              series: [
                {
                  label: "订单金额(元)",
                  data: (d?.revenue ?? []).map((r) => Number(r.paid_amount_cents) / 100),
                },
                {
                  label: "新订阅(笔)",
                  data: (d?.revenue ?? []).map((r) => Number(r.new_subscriptions) || 0),
                  colorToken: "warning",
                  axis: "right",
                },
              ],
            })
          }
        />
      </div>

      {/* 资源 / 告警健康卡两列 */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <ChartPanel
          title="账号池健康构成"
          hint={
            d?.pool
              ? `均分 ${Math.round(d.pool.avg_health)} · 今日成功率 ${fmtPct(d.pool.today_success_rate, 1)}`
              : '按状态分布'
          }
          action={
            <Button variant="link" size="sm" onClick={() => navigate('pools')}>
              服务池 →
            </Button>
          }
          height={240}
          loading={first}
          error={!!failed || (!!d && !d.pool)}
          empty={!!d?.pool && d.pool.total === 0}
          data={d?.pool}
          build={(t) =>
            donutConfig(t, {
              labels: ['可用', '冷却', '禁用', '封禁'],
              data: [
                d?.pool?.active ?? 0,
                d?.pool?.cooldown ?? 0,
                d?.pool?.disabled ?? 0,
                d?.pool?.banned ?? 0,
              ],
              colorTokens: ['success', 'warning', 'muted', 'danger'],
            })
          }
        />
        <AlertsCard
          summary={d?.alertsSummary ?? null}
          events7d={d?.alerts7d ?? null}
          loading={first}
          failed={!!failed}
          onOpen={() => navigate('alerts')}
        />
      </div>

      {/* 渐进式披露：累计运营台账与资源水位明细 */}
      <AdvancedDetailsSection
        title="累计运营台账与资源水位明细"
        hint="查看历史累计总额、每日注册转化与各主机容量分布"
      >
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="oc-icon-badge oc-icon-badge-accent size-6 rounded-md">
                <Sparkles size={13} strokeWidth={2} />
              </span>
              <h2 className="text-section font-semibold tracking-tight text-fg">运营至今累计</h2>
            </div>
            <span className="oc-badge-craft rounded-full bg-hover px-2.5 py-0.5 text-caption font-medium text-muted tabular-nums">
              {lifetime.data?.first_paid_at
                ? `自 ${lifetime.data.first_paid_at.slice(0, 10)} 首单`
                : lifetime.error
                  ? '加载失败'
                  : '累计口径'}
            </span>
          </div>

          <StatCardRow cols={3} className="grid-cols-2 sm:grid-cols-3 xl:grid-cols-6">
            <StatCard
              label="累计用户"
              value={lifetime.data ? fmtInt(lifetime.data.total_users) : '—'}
              hint={
                lifetime.data
                  ? `付费 ${fmtInt(lifetime.data.total_paying_users)}`
                  : lifetime.error
                    ? '加载失败'
                    : undefined
              }
              loading={lifetime.loading && !lifetime.data}
            />
            <StatCard
              label="累计营收"
              value={lifetime.data ? fmtYuan(lifetime.data.total_revenue_cents) : '—'}
              hint="自首单累计"
              tone={
                lifetime.data && Number(lifetime.data.total_revenue_cents) > 0
                  ? 'success'
                  : 'neutral'
              }
              loading={lifetime.loading && !lifetime.data}
            />
            <StatCard
              label="累计订单"
              value={lifetime.data ? fmtInt(lifetime.data.total_orders_paid) : '—'}
              hint="已支付成功"
              loading={lifetime.loading && !lifetime.data}
            />
            <StatCard
              label="累计对话请求"
              value={lifetime.data ? fmtCompact(lifetime.data.total_requests) : '—'}
              hint="历史已完成对话"
              loading={lifetime.loading && !lifetime.data}
            />
            <StatCard
              label="累计消耗 Token"
              value={lifetime.data ? fmtCompact(lifetime.data.total_tokens) : '—'}
              hint="含输入、输出与缓存"
              loading={lifetime.loading && !lifetime.data}
            />
            <StatCard
              label="运营天数"
              value={
                lifetime.data
                  ? lifetime.data.days_in_operation > 0
                    ? fmtInt(lifetime.data.days_in_operation)
                    : '—'
                  : '—'
              }
              hint={
                lifetime.data?.first_paid_at
                  ? `自 ${lifetime.data.first_paid_at.slice(0, 10)}`
                  : '未开单'
              }
              loading={lifetime.loading && !lifetime.data}
            />
          </StatCardRow>

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            <ChartPanel
              title="每日新注册"
              hint={
                d?.signups
                  ? `合计 ${fmtInt(d.signups.reduce((a, r) => a + (Number(r.signups) || 0), 0))} 注册 · 最近 14 天`
                  : '最近 14 天'
              }
              loading={first}
              error={!!failed || (!!d && !d.signups)}
              empty={!!d?.signups && d.signups.length === 0}
              data={d?.signups}
              build={(t) =>
                barConfig(t, {
                  labels: (d?.signups ?? []).map((r) => dayShort(r.day)),
                  series: [
                    { label: '新注册', data: (d?.signups ?? []).map((r) => Number(r.signups) || 0) },
                    {
                      label: '已验证',
                      data: (d?.signups ?? []).map((r) => Number(r.verified) || 0),
                      colorToken: 'success',
                    },
                  ],
                })
              }
            />
            <ChartPanel
              title="虚机水位"
              hint="每台主机 已用 / 剩余 容量"
              action={
                <Button variant="link" size="sm" onClick={() => navigate('hosts')}>
                  主机管理 →
                </Button>
              }
              loading={first}
              error={!!failed || (!!d && !d.hosts)}
              empty={!!d?.hosts && (d.hosts.per_host?.length ?? 0) === 0}
              data={d?.hosts}
              build={(t) =>
                barConfig(t, {
                  stacked: true,
                  labels: (d?.hosts?.per_host ?? []).map((h) =>
                    (h.name || h.uuid || '').slice(0, 16),
                  ),
                  series: [
                    {
                      label: '已用',
                      data: (d?.hosts?.per_host ?? []).map((h) => Number(h.active) || 0),
                    },
                    {
                      label: '剩余',
                      data: (d?.hosts?.per_host ?? []).map((h) =>
                        Math.max(0, (Number(h.max) || 0) - (Number(h.active) || 0)),
                      ),
                      colorToken: 'muted',
                    },
                  ],
                })
              }
            />
          </div>
        </div>
      </AdvancedDetailsSection>
    </div>
  )
}

// ── 页头 + DAU 窗口 + 刷新 ────────────────────────────────────────────────
function PageHeaderRow({
  title,
  desc,
  firing,
  onRefresh,
  refreshing,
  dauV,
  onDau,
}: {
  title: string
  desc: string
  firing: number
  onRefresh: () => void
  refreshing: boolean
  dauV: number
  onDau: (v: number) => void
}) {
  return (
    <PageHeader
      icon={LayoutDashboard}
      title={title}
      desc={`${desc} · 每 30 秒自动更新`}
      badge={
        firing > 0 ? (
          <Badge tone="danger" size="sm">
            {firing} 条告警触发中
          </Badge>
        ) : undefined
      }
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-caption font-medium text-faint">活跃度窗口</span>
          <RangePreset options={DAU_OPTS} value={dauV} onChange={onDau} />
          <Button variant="secondary" size="sm" onClick={onRefresh} className="gap-1.5">
            <RefreshCw size={14} className={refreshing ? 'animate-spin' : undefined} />
            刷新
          </Button>
        </div>
      }
    />
  )
}

// ── 可点击 KPI 卡包裹（原生 button，键盘可达） ────────────────────────────
function ClickableCard({
  onClick,
  label,
  children,
}: { onClick: () => void; label: string; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="group block w-full cursor-pointer rounded-xl text-left outline-none focus-visible:ring-2 focus-visible:ring-ring [&>*]:transition-transform [&>*]:duration-150 [&>*]:hover:-translate-y-0.5 [&>*]:hover:border-accent/40"
    >
      {children}
    </button>
  )
}

// ── 轻量 localStorage 持久化的数字状态（toggle 记忆，对齐 vanilla sessionStorage 契约） ──
function useLocalNum(key: string, initial: number): [number, (v: number) => void] {
  const storageKey = `oc_admin_${key}`
  const [v, setV] = useState<number>(() => {
    try {
      const raw = localStorage.getItem(storageKey)
      const n = raw == null ? Number.NaN : Number(raw)
      return Number.isFinite(n) ? n : initial
    } catch {
      return initial
    }
  })
  const set = (next: number) => {
    setV(next)
    try {
      localStorage.setItem(storageKey, String(next))
    } catch {
      /* 隐私模式 / 配额满：忽略持久化 */
    }
  }
  return [v, set]
}

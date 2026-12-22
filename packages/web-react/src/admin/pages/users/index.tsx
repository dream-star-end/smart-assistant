import {
  Activity,
  CreditCard,
  Download,
  RefreshCw,
  TrendingUp,
  UserPlus,
  Users,
} from 'lucide-react'
import { useEffect, useRef, useState } from "react";
import { Badge, Button, useToast } from '../../../components/ui'
import { cn } from '../../../lib/utils'
import {
  ChartCard,
  type Column,
  DataTable,
  FilterBar,
  PageHeader,
  Pagination,
  RangePreset,
  SearchInput,
  SelectFilter,
  StatCard,
  StatCardRow,
  TimeAgo,
  barConfig,
  useChart,
} from '../../components'
import { AdvancedDetailsSection } from '../../components/AdvancedDetailsSection'
import { adminGet, adminText, apiErrorMessage } from '../../lib/adminApi'
import { getAdminPage } from '../../routesMeta'
import { useAdminRoute } from '../../router'
import { AdjustCreditsModal } from './AdjustCreditsModal'
import { UserDetailSheet } from './UserDetailSheet'
import { fmtInt, fmtPct, fmtYuan, userRoleLabel, userStatusLabel } from './format'
import type { FunnelStats, ListUsersResult, UserRow, UsersStats } from './types'
import { useLoad } from './useLoad'

const PAGE_SIZE = 50

const STATUS_OPTS = [
  { label: '全部状态', value: '' },
  { label: '正常', value: 'active' },
  { label: '已封禁', value: 'banned' },
  { label: '注销中', value: 'deleting' },
  { label: '已注销', value: 'deleted' },
]
const REG_OPTS = [
  { label: '全部时间', value: '' },
  { label: '今天', value: 'today' },
  { label: '昨天', value: 'yesterday' },
  { label: '7 天内', value: '7d' },
  { label: '30 天内', value: '30d' },
]
const FUNNEL_OPTS = [
  { label: '全部激活阶段', value: '' },
  { label: '未验证邮箱', value: 'unverified' },
  { label: '暂未充值', value: 'no_topup' },
  { label: '未发起对话', value: 'no_request' },
  { label: '注册满 24h 沉默', value: 'silent_24h' },
]
const STATUS_TONE: Record<string, 'success' | 'danger' | 'warning' | 'neutral'> = {
  active: 'success',
  banned: 'danger',
  deleting: 'warning',
  deleted: 'neutral',
}

type QuickFilterKey = 'all' | 'today' | 'unverified' | 'no_topup' | 'banned'

const QUICK_FILTERS: readonly {
  key: QuickFilterKey
  label: string
  status: string
  registeredWithin: string
  funnelState: string
}[] = [
  { key: 'all', label: '全部用户', status: '', registeredWithin: '', funnelState: '' },
  { key: 'today', label: '今日新注册', status: '', registeredWithin: 'today', funnelState: '' },
  { key: 'unverified', label: '未验证邮箱', status: '', registeredWithin: '', funnelState: 'unverified' },
  { key: 'no_topup', label: '暂未充值', status: '', registeredWithin: '', funnelState: 'no_topup' },
  { key: 'banned', label: '已封禁', status: 'banned', registeredWithin: '', funnelState: '' },
]

function errMsg(e: unknown): string {
  return apiErrorMessage(e, '请求失败')
}

/** 最近活跃时间的健康 tone：>7 天 danger，>1 天 warning，否则 success。 */
function activeTone(iso: string | null): 'danger' | 'warning' | 'success' | 'faint' {
  if (!iso) return 'faint'
  const diff = (Date.now() - new Date(iso).getTime()) / 1000
  if (diff > 86400 * 7) return 'danger'
  if (diff > 86400) return 'warning'
  return 'success'
}

export default function UsersPage() {
  const meta = getAdminPage("users");
  const { params, navigate } = useAdminRoute();
  const toast = useToast();

  // 过滤 / 分页（支持 #tab=users&q=... 深链预填搜索词）
  const [q, setQ] = useState(params.q ?? "");
  const [status, setStatus] = useState("");
  const [registeredWithin, setRegisteredWithin] = useState("");
  const [funnelState, setFunnelState] = useState("");
  const [offset, setOffset] = useState(0);
  const [funnelDays, setFunnelDays] = useState(7);

  const lastParamQ = useRef(params.q ?? "");
  useEffect(() => {
    const incoming = params.q ?? "";
    if (incoming !== lastParamQ.current) {
      lastParamQ.current = incoming;
      setQ(incoming);
      setOffset(0);
    }
  }, [params.q]);

  // 详情 / 调账
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [adjust, setAdjust] = useState<{ id: string; email: string; credits?: string } | null>(null);
  const [detailReload, setDetailReload] = useState(0);
  const [exporting, setExporting] = useState(false);

  // 改过滤 → 回到第一页。
  const resetTo = (fn: () => void) => {
    fn();
    setOffset(0);
  };

  const activeFilterCount =
    Number(Boolean(q.trim())) +
    Number(Boolean(status)) +
    Number(Boolean(registeredWithin)) +
    Number(Boolean(funnelState));

  const resetAllFilters = () => {
    resetTo(() => {
      setQ("");
      setStatus("");
      setRegisteredWithin("");
      setFunnelState("");
    });
  };

  const applyQuickFilter = (preset: (typeof QUICK_FILTERS)[number]) => {
    resetTo(() => {
      setStatus(preset.status)
      setRegisteredWithin(preset.registeredWithin)
      setFunnelState(preset.funnelState)
    })
  }

  // KPI（首载 + 手动刷新）
  const stats = useLoad<UsersStats>(() => adminGet<UsersStats>('/users/stats'), [])
  // 漏斗（随 7/30 切换重拉）
  const funnel = useLoad<FunnelStats>(
    () => adminGet<FunnelStats>('/stats/funnel', { days: funnelDays }),
    [funnelDays],
  )
  // 用户列表（过滤 / 翻页变化重拉；offset/limit 分页）
  const list = useLoad<ListUsersResult>(
    () =>
      adminGet<ListUsersResult>('/users', {
        with_stats: 1,
        limit: PAGE_SIZE,
        offset,
        q,
        status,
        registered_within: registeredWithin,
        funnel_state: funnelState,
      }),
    [q, status, registeredWithin, funnelState, offset],
  )

  const rows = list.data?.rows ?? []
  const totalLoaded = rows.length

  const refreshAll = () => {
    stats.reload()
    funnel.reload()
    list.reload()
  }

  const exportCsv = async () => {
    setExporting(true)
    try {
      const csv = await adminText('/users.csv', {
        q,
        status,
        registered_within: registeredWithin,
        funnel_state: funnelState,
      })
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `users-${new Date().toISOString().slice(0, 10)}.csv`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
      toast('已导出用户 CSV', 'success')
    } catch (e) {
      toast(`导出失败：${errMsg(e)}`, 'error')
    } finally {
      setExporting(false)
    }
  }

  const columns: Column<UserRow>[] = [
    {
      key: "id",
      title: "ID",
      width: 56,
      headClassName: "px-2.5",
      cellClassName: "px-2.5 whitespace-nowrap font-mono text-caption text-faint",
      render: (u) => u.id,
    },
    {
      key: "email",
      title: "邮箱",
      headClassName: "px-2.5",
      cellClassName: "px-2.5",
      render: (u) => (
        <div className="flex min-w-0 max-w-60 items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate" title={u.email}>
            {u.email}
          </span>
          {u.email_verified ? (
            <Badge tone="success" size="sm" className="shrink-0">
              已验证
            </Badge>
          ) : (
            <Badge tone="warning" size="sm" className="shrink-0">
              未验证
            </Badge>
          )}
          {u.containers_active > 0 && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                navigate("containers", { user_email: u.email });
              }}
              className="oc-btn-tactile oc-badge-craft shrink-0 whitespace-nowrap rounded-md bg-hover px-1.5 py-0.5 text-caption font-medium text-muted outline-none transition-colors hover:bg-active hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
              title="查看该用户的活跃容器"
            >
              {u.containers_active} 容器
            </button>
          )}
        </div>
      ),
    },
    {
      key: "display_name",
      title: "显示名",
      headClassName: "px-2.5",
      cellClassName: "px-2.5 whitespace-nowrap",
      render: (u) =>
        u.display_name ? (
          <span className="block max-w-28 truncate" title={u.display_name}>
            {u.display_name}
          </span>
        ) : (
          <span className="text-faint">—</span>
        ),
    },
    {
      key: "role",
      title: "角色",
      headClassName: "px-2",
      cellClassName: "px-2 whitespace-nowrap",
      render: (u) => (
        <Badge tone={u.role === "admin" ? "warning" : "neutral"} size="sm">
          {userRoleLabel(u.role)}
        </Badge>
      ),
    },
    {
      key: "status",
      title: "状态",
      headClassName: "px-2",
      cellClassName: "px-2 whitespace-nowrap",
      render: (u) => (
        <Badge tone={STATUS_TONE[u.status] ?? "neutral"} size="sm">
          {userStatusLabel(u.status)}
        </Badge>
      ),
    },
    {
      key: "credits",
      title: "余额 / 累计充值",
      align: "right",
      headClassName: "px-2.5",
      cellClassName: "px-2.5 whitespace-nowrap tabular-nums",
      render: (u) => (
        <div className="flex flex-col items-end leading-tight">
          <span className="font-medium text-fg">{fmtYuan(u.credits)}</span>
          <span className="mt-0.5 text-caption text-faint">充 {fmtYuan(u.total_topup_cents)}</span>
        </div>
      ),
    },
    {
      key: "today_requests",
      title: "今日请求",
      align: "right",
      headClassName: "px-2.5",
      cellClassName: "px-2.5 whitespace-nowrap tabular-nums",
      render: (u) => {
        if (u.today_requests <= 0) return <span className="text-faint">—</span>;
        const rate = u.today_errors / u.today_requests;
        const tone = rate > 0.1 ? "danger" : rate > 0.02 ? "warning" : "success";
        return (
          <span
            className="inline-flex items-center gap-1"
            title={`今日请求 ${fmtInt(u.today_requests)} 次，失败 ${fmtInt(u.today_errors)} 次（错误率 ${fmtPct(rate, 1)}）`}
          >
            <span>{fmtInt(u.today_requests)}</span>
            <Badge tone={tone} size="sm">
              错 {fmtPct(rate, 1)}
            </Badge>
          </span>
        );
      },
    },
    {
      key: "last_active_at",
      title: "最近活跃",
      headClassName: "px-2.5",
      cellClassName: "px-2.5 whitespace-nowrap",
      render: (u) => {
        if (!u.last_active_at) return <span className="text-faint">从未</span>;
        const tone = activeTone(u.last_active_at);
        const cls =
          tone === "danger" ? "text-danger" : tone === "warning" ? "text-warning" : "text-success";
        return <TimeAgo value={u.last_active_at} className={cls} />;
      },
    },
    {
      key: "actions",
      title: "操作",
      align: "right",
      headClassName: "px-2.5",
      cellClassName: "px-2.5 whitespace-nowrap",
      render: (u) => (
        <div className="inline-flex items-center justify-end gap-1">
          <Button
            variant="secondary"
            size="sm"
            className="oc-btn-tactile px-2.5"
            onClick={(e) => {
              e.stopPropagation();
              setAdjust({ id: u.id, email: u.email, credits: u.credits });
            }}
          >
            调余额
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="oc-btn-tactile px-2.5"
            onClick={(e) => {
              e.stopPropagation();
              setSelectedId(u.id);
            }}
          >
            详情
          </Button>
        </div>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        icon={Users}
        title={meta.title}
        desc={meta.desc}
        actions={
          <>
            <Button
              variant="secondary"
              size="sm"
              onClick={exportCsv}
              disabled={exporting}
              className="gap-1.5"
            >
              <Download size={14} className={exporting ? 'animate-pulse' : undefined} />
              导出 CSV
            </Button>
            <Button variant="secondary" size="sm" onClick={refreshAll} className="gap-1.5">
              <RefreshCw size={14} className={list.loading ? 'animate-spin' : undefined} />
              刷新
            </Button>
          </>
        }
      />

      {/* 核心用户规模 KPI */}
      <StatCardRow>
        <StatCard
          icon={Users}
          label="总用户数"
          value={stats.data ? fmtInt(stats.data.total_users) : '—'}
          hint={
            stats.data
              ? `正常 ${fmtInt(stats.data.active_users)} · 已封禁 ${fmtInt(stats.data.banned_users)} · 已注销 ${fmtInt(stats.data.deleted_users)}`
              : stats.error
                ? '加载失败'
                : undefined
          }
          tone={stats.data && stats.data.banned_users > 0 ? 'warning' : 'accent'}
          loading={stats.loading && !stats.data}
        />
        <StatCard
          icon={UserPlus}
          label="7 天新注册"
          value={stats.data ? fmtInt(stats.data.new_7d) : '—'}
          hint="最近 7 天新增"
          tone={stats.data && stats.data.new_7d > 0 ? 'success' : 'neutral'}
          loading={stats.loading && !stats.data}
        />
        <StatCard
          icon={Activity}
          label="7 天活跃"
          value={stats.data ? fmtInt(stats.data.active_7d) : '—'}
          hint="最近 7 天发起过对话的用户"
          tone="info"
          loading={stats.loading && !stats.data}
        />
        <StatCard
          icon={CreditCard}
          label="7 天付费用户"
          value={stats.data ? fmtInt(stats.data.paying_7d) : '—'}
          hint={stats.data ? `平均余额 ${fmtYuan(stats.data.avg_credits_cents)}` : undefined}
          tone={stats.data && stats.data.paying_7d > 0 ? 'success' : 'neutral'}
          loading={stats.loading && !stats.data}
        />
      </StatCardRow>

      {/* 一键快捷筛选胶囊 + 组合筛选条 */}
      <div className="flex flex-col gap-2.5">
        <fieldset
          aria-label="快捷用户筛选"
          className="m-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0"
        >
          {QUICK_FILTERS.map((preset) => {
            const active =
              status === preset.status &&
              registeredWithin === preset.registeredWithin &&
              funnelState === preset.funnelState
            return (
              <button
                key={preset.key}
                type="button"
                aria-pressed={active}
                onClick={() => applyQuickFilter(preset)}
                className={cn(
                  'oc-btn-tactile rounded-full px-3.5 py-1.5 text-meta transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  '[@media(hover:none)]:min-h-11 [@media(hover:none)]:px-4',
                  active
                    ? 'oc-surface-card font-semibold text-accent'
                    : 'oc-surface-recessed font-medium text-muted hover:bg-hover hover:text-fg',
                )}
              >
                {preset.label}
              </button>
            )
          })}
        </fieldset>

        <FilterBar activeCount={activeFilterCount} onReset={resetAllFilters}>
          <SearchInput
            value={q}
            onChange={(v) => resetTo(() => setQ(v))}
            placeholder="搜索 邮箱 / ID / 显示名"
          />
          <SelectFilter
            label="状态"
            value={status}
            options={STATUS_OPTS}
            onChange={(v) => resetTo(() => setStatus(v))}
          />
          <SelectFilter
            label="注册"
            value={registeredWithin}
            options={REG_OPTS}
            onChange={(v) => resetTo(() => setRegisteredWithin(v))}
          />
          <SelectFilter
            label="激活阶段"
            value={funnelState}
            options={FUNNEL_OPTS}
            onChange={(v) => resetTo(() => setFunnelState(v))}
          />
          <span
            className={cn(
              "text-meta text-faint tabular-nums",
              activeFilterCount === 0 && "ml-auto",
            )}
          >
            {list.data ? `本页 ${totalLoaded}${list.data.next_cursor ? "+" : ""} 人` : ""}
          </span>
        </FilterBar>
      </div>

      {list.error && !list.data ? (
        <div className="oc-callout oc-callout-danger rounded-xl px-4 py-8 text-center text-body text-danger">
          加载失败：{errMsg(list.error)}
        </div>
      ) : (
        <DataTable
          columns={columns}
          rows={rows}
          rowKey={(u) => u.id}
          loading={list.loading && !list.data}
          onRowClick={(u) => setSelectedId(u.id)}
          emptyTitle="无用户"
          emptyHint="没有符合当前筛选条件的用户"
          footer={
            <Pagination offset={offset} limit={PAGE_SIZE} count={totalLoaded} onChange={setOffset} />
          }
        />
      )}

      {/* 渐进式披露：新用户激活与留存转化分析 */}
      <AdvancedDetailsSection
        title="新用户激活与留存转化分析"
        hint="按需展开最近 7/30 天新注册验证、首充与次日/7日留存漏斗"
      >
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <span className="oc-icon-badge oc-icon-badge-accent size-7 rounded-lg">
                <TrendingUp size={14} strokeWidth={2} />
              </span>
              <h2 className="text-body font-semibold tracking-tight text-fg">
                新用户激活与留存漏斗 <span className="font-normal text-faint">· 最近 {funnelDays} 天</span>
              </h2>
            </div>
            <RangePreset value={funnelDays} onChange={setFunnelDays} />
          </div>

          <StatCardRow className="grid-cols-2 sm:grid-cols-4 2xl:grid-cols-8">
            <FunnelKpi
              label="新注册人数"
              value={funnel.data?.cohort_total}
              loading={funnel.loading && !funnel.data}
              tone="accent"
              days={funnelDays}
            />
            <FunnelKpi
              label="已验证邮箱"
              value={funnel.data?.verified}
              of={funnel.data?.cohort_total}
              loading={funnel.loading && !funnel.data}
            />
            <FunnelKpi
              label="首次充值"
              value={funnel.data?.first_topup}
              of={funnel.data?.cohort_total}
              loading={funnel.loading && !funnel.data}
              tone="success"
            />
            <FunnelKpi
              label="首次发起对话"
              value={funnel.data?.first_attempt}
              of={funnel.data?.cohort_total}
              loading={funnel.loading && !funnel.data}
            />
            <FunnelKpi
              label="首次成功对话"
              value={funnel.data?.first_success}
              of={funnel.data?.cohort_total}
              loading={funnel.loading && !funnel.data}
              tone="success"
            />
            <RetentionKpi
              label="次日留存"
              retained={funnel.data?.d1_retained}
              eligible={funnel.data?.eligible_for_d1}
              loading={funnel.loading && !funnel.data}
            />
            <RetentionKpi
              label="7 日留存"
              retained={funnel.data?.d7_retained}
              eligible={funnel.data?.eligible_for_d7}
              loading={funnel.loading && !funnel.data}
            />
            <RetentionKpi
              label="首周活跃留存"
              retained={funnel.data?.rolling_d1_7_retained}
              eligible={funnel.data?.eligible_for_d7}
              loading={funnel.loading && !funnel.data}
            />
          </StatCardRow>

          <FunnelChart
            data={funnel.data}
            days={funnelDays}
            loading={funnel.loading && !funnel.data}
            error={!!funnel.error}
          />
        </div>
      </AdvancedDetailsSection>

      <UserDetailSheet
        userId={selectedId}
        reloadKey={detailReload}
        onClose={() => setSelectedId(null)}
        onChanged={() => list.reload()}
        onAdjust={(id, email, credits) => setAdjust({ id, email, credits })}
        onNavigate={(tab, params) => navigate(tab, params)}
      />
      <AdjustCreditsModal
        userId={adjust?.id ?? null}
        userEmail={adjust?.email}
        currentCredits={adjust?.credits}
        onClose={() => setAdjust(null)}
        onDone={() => {
          list.reload();
          setDetailReload((n) => n + 1);
        }}
      />
    </div>
  )
}

// ── 漏斗 KPI（绝对值 + 占新注册比例） ────────────────────────────────────
function FunnelKpi({
  label,
  value,
  of,
  loading,
  tone,
  days,
}: {
  label: string
  value?: number
  of?: number
  loading?: boolean
  tone?: 'accent' | 'success'
  days?: number
}) {
  const v = value ?? 0
  const hint =
    days != null
      ? v > 0
        ? `最近 ${days} 天注册`
        : `最近 ${days} 天无新注册`
      : of && of > 0
        ? `转化率 ${fmtPct(v / of, 1)}`
        : '—'
  return (
    <StatCard
      label={label}
      value={value == null ? '—' : fmtInt(value)}
      hint={hint}
      tone={v > 0 ? (tone ?? 'neutral') : 'neutral'}
      loading={loading}
    />
  )
}

// ── 留存 KPI（留存人数 / 满期人数比率） ──────────────────────────────────
function RetentionKpi({
  label,
  retained,
  eligible,
  loading,
}: {
  label: string
  retained?: number
  eligible?: number
  loading?: boolean
}) {
  const el = eligible ?? 0
  const rt = retained ?? 0
  const ratio = el > 0 ? rt / el : 0
  return (
    <StatCard
      label={label}
      value={eligible == null ? '—' : el > 0 ? fmtPct(ratio, 1) : '观察期未满'}
      hint={el > 0 ? `${rt} / ${el} 位满期用户留存` : '观察期未满'}
      tone={el > 0 && ratio < 0.2 ? 'warning' : 'neutral'}
      loading={loading}
    />
  )
}

// ── 转化漏斗柱状图 ───────────────────────────────────────────────────────
function FunnelChart({
  data,
  days,
  loading,
  error,
}: {
  data: FunnelStats | null
  days: number
  loading?: boolean
  error?: boolean
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  useChart(
    ref,
    (t) =>
      barConfig(t, {
        labels: ['新注册人数', '已验证邮箱', '首次发起对话', '首次成功对话'],
        series: [
          {
            label: `最近 ${days} 天`,
            data: [
              data?.cohort_total ?? 0,
              data?.verified ?? 0,
              data?.first_attempt ?? 0,
              data?.first_success ?? 0,
            ],
          },
        ],
      }),
    [data?.cohort_total, data?.verified, data?.first_attempt, data?.first_success, loading, error],
  )
  return (
    <ChartCard
      title="新用户激活转化漏斗"
      hint={`最近 ${days} 天 · 仅真实生产用户 · 新注册 → 验证邮箱 → 首次发起对话 → 成功获得回复`}
      height={220}
    >
      {loading ? (
        <div className="h-full w-full animate-pulse rounded-lg bg-hover" />
      ) : error ? (
        <div className="flex h-full w-full items-center justify-center text-body text-danger">
          加载失败
        </div>
      ) : (
        <canvas ref={ref} />
      )}
    </ChartCard>
  )
}

import {
  ArrowDownLeft,
  ArrowUpRight,
  Download,
  Inbox,
  RotateCw,
  Scale,
  ReceiptText,
  ScrollText,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Badge, Button, EmptyState, Input, useToast } from '../../../components/ui'
import { cn, formatCredits, ratioPct } from '../../../lib/utils'
import {
  AdvancedDetailsSection,
  ChartCard,
  type Column,
  DataTable,
  FilterBar,
  PageHeader,
  SelectFilter,
  StatCard,
  StatCardRow,
  donutConfig,
  useChart,
} from '../../components'
import { adminGet, adminText, apiErrorMessage } from '../../lib/adminApi'
import { getAdminPage } from '../../routesMeta'
import { useAdminRoute } from '../../router'

import { LedgerDetail } from './LedgerDetail'
import {
  BUCKETS,
  bucketLabel,
  type LedgerFilters,
  type LedgerResp,
  type LedgerRow,
  note,
  signedCredits,
  sourceLabel,
  summarize,
  usageSummary,
} from './ledgerView'

const QUICK_REASON_PILLS = [
  { label: '全部', value: '' },
  { label: '只看消费', value: 'spend' },
  { label: '充值', value: 'topup' },
  { label: '管理员调整', value: 'admin_adjust' },
  { label: '退款', value: 'refund' },
]

type TimePresetKey = 'today' | '7d' | '30d'
const QUICK_TIME_PRESETS: readonly { key: TimePresetKey; label: string }[] = [
  { key: 'today', label: '今天' },
  { key: '7d', label: '近 7 天' },
  { key: '30d', label: '近 30 天' },
]
const PAGE_SIZE = 50

function parseFilter(p: Record<string, string>) {
  return {
    user_id: p.user ?? '',
    scope: p.scope ?? '',
    reason: p.reason ?? '',
    source: p.source ?? '',
    bucket: p.bucket ?? '',
    ref_id: p.ref_id ?? '',
    ref_type: p.ref_type ?? '',
    from: p.from ?? '',
    to: p.to ?? '',
  }
}
type Filter = ReturnType<typeof parseFilter>
const blank = parseFilter({})
function drafts(f: Filter) {
  return { ...f, from: isoToLocal(f.from), to: isoToLocal(f.to) }
}

/** ISO → <input type=datetime-local> 的本地显示值。 */
function isoToLocal(iso: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}
/** datetime-local 本地值 → ISO;空/非法 → ""。 */
function localToIso(v: string): string {
  if (!v) return ''
  const d = new Date(v)
  return Number.isFinite(d.getTime()) ? d.toISOString() : ''
}
function fmtDateTime(iso: string): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function presetStartIso(key: TimePresetKey): string {
  const now = new Date()
  if (key === 'today') {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0)
    return start.toISOString()
  }
  const days = key === '7d' ? 7 : 30
  return new Date(now.getTime() - days * 86_400_000).toISOString()
}

function triggerCsvDownload(text: string, filename: string): void {
  const blob = new Blob([text], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 30_000)
}

function SpendDistribution({ stats }: { stats: ReturnType<typeof summarize> }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const total = String(stats.spent)
  const { entries } = stats
  useChart(
    ref,
    (theme) =>
      donutConfig(theme, {
        labels: entries.map(([key]) => key),
        legend: 'none',
        data: entries.map(([, value]) => ratioPct(String(value), total)),
      }),
    [entries],
  )
  return (
    <div className="grid items-center gap-4 lg:grid-cols-2">
      <ChartCard title="消费占比（%）" hint="仅统计已加载的消费记录，不抵扣退款" height={215}>
        <canvas ref={ref} />
      </ChartCard>
      <dl className="divide-y divide-border">
        {entries.map(([label, value]) => (
          <div key={label} className="flex justify-between gap-2 py-2 text-body">
            <dt>{label}</dt>
            <dd className="whitespace-nowrap tabular-nums">
              {formatCredits(String(value))} 积分
              <span className="ml-2 inline-block w-16 text-right text-muted">
                {ratioPct(String(value), total).toFixed(1)}%
              </span>
            </dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

export default function LedgerPage() {
  const meta = getAdminPage('ledger')
  const { params, navigate } = useAdminRoute()
  const toast = useToast()
  const filter = useMemo(() => parseFilter(params), [params])
  const [draft, setDraft] = useState(() => drafts(filter))
  const [catalog, setCatalog] = useState<LedgerFilters>()
  const [selected, setSelected] = useState<LedgerRow | null>(null)
  const [rows, setRows] = useState<LedgerRow[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const [exporting, setExporting] = useState(false)
  const generation = useRef(0)

  // 首屏、后续页和 CSV 均绑定同一份已提交条件。切用户或刷新后，迟到响应不得拼入新账单。
  const refresh = useCallback(() => {
    const id = ++generation.current
    setDraft(drafts(filter))
    setSelected(null)
    setLoading(true)
    setLoadingMore(false)
    setExporting(false)
    setError(null)
    setRows([])
    setCursor(null)
    void adminGet<LedgerResp>('/ledger', { ...filter, limit: PAGE_SIZE })
      .then((data) => {
        if (id !== generation.current) return
        setRows(data.rows)
        setCatalog(data.filters)
        setCursor(data.next_before)
      })
      .catch((e) => {
        if (id === generation.current) setError(e instanceof Error ? e : new Error(String(e)))
      })
      .finally(() => {
        if (id === generation.current) setLoading(false)
      })
  }, [filter])
  useEffect(() => {
    refresh()
    return () => {
      generation.current++
    }
  }, [refresh])

  const loadMore = async () => {
    if (loadingMore || !cursor) return
    const id = generation.current
    setLoadingMore(true)
    try {
      const data = await adminGet<LedgerResp>('/ledger', {
        ...filter,
        limit: PAGE_SIZE,
        before: cursor,
      })
      if (id !== generation.current) return
      setRows((prev) => [...prev, ...data.rows])
      setCursor(data.next_before)
    } catch (e) {
      if (id === generation.current) toast(`加载失败：${apiErrorMessage(e, '请求失败')}`, 'error')
    } finally {
      if (id === generation.current) setLoadingMore(false)
    }
  }

  const go = (next: Filter, preset = '') => {
    if (JSON.stringify(next) === JSON.stringify(filter) && preset === (params.preset ?? '')) {
      refresh()
      return
    }
    const { user_id, ...rest } = next
    navigate('ledger', { user: user_id, ...rest, preset })
  }
  const apply = (changes: Partial<Filter> = {}, preset = activeTimePreset) => {
    go(
      {
        ...draft,
        user_id: draft.user_id.trim(),
        ref_id: draft.ref_id.trim(),
        from: draft.from === isoToLocal(filter.from) ? filter.from : localToIso(draft.from),
        to: draft.to === isoToLocal(filter.to) ? filter.to : localToIso(draft.to),
        ...changes,
      },
      preset,
    )
  }
  const activeTimePreset =
    draft.from === isoToLocal(filter.from) && draft.to === isoToLocal(filter.to)
      ? params.preset
      : ''
  const applyTimePreset = (key: TimePresetKey) => {
    const active = activeTimePreset === key
    apply({ from: active ? '' : presetStartIso(key), to: '' }, active ? '' : key)
  }
  const selectReason = (value: string) => {
    const spending = value === 'spend'
    apply({ scope: spending ? 'spend' : '', reason: spending ? '' : value, source: '' })
  }
  const unsubmitted = JSON.stringify(draft) !== JSON.stringify(drafts(filter))
  const activeFilterCount = Object.values(filter).filter(Boolean).length
  const exportCsv = async () => {
    const id = generation.current
    setExporting(true)
    try {
      const csv = await adminText('/ledger.csv', filter)
      if (id !== generation.current) return
      const now = new Date()
      const pad = (n: number) => String(n).padStart(2, '0')
      const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`
      triggerCsvDownload(csv, `ledger-${stamp}.csv`)
      toast('CSV 已开始下载', 'success')
    } catch (e) {
      if (id === generation.current) toast(`导出失败：${apiErrorMessage(e, '请求失败')}`, 'error')
    } finally {
      if (id === generation.current) setExporting(false)
    }
  }

  const stats = useMemo(() => summarize(rows), [rows])
  const spendOnly = filter.scope === 'spend'
  const reasonOptions = [
    { label: '全部来源', value: '' },
    ...(catalog?.reasons ?? []).filter((r) => !spendOnly || r.spend),
  ]
  const columns: Column<LedgerRow>[] = [
    {
      key: 'user_id',
      title: '用户 / 流水',
      render: (r) => (
        <div className="whitespace-nowrap tabular-nums">
          <button
            type="button"
            onClick={() => navigate('users', { q: r.user_id })}
            className="font-medium text-accent hover:underline"
            title="查看用户"
          >
            #{r.user_id}
          </button>
          <div className="mt-1 text-caption text-muted">流水 {r.id}</div>
        </div>
      ),
    },
    {
      key: 'reason',
      title: '来源与用量',
      render: (r) => {
        const channel =
          r.channel_label ?? (r.channel === 'wechat' ? '微信' : r.channel === 'web' ? '网页' : null)
        const context = [
          channel !== sourceLabel(r) && channel,
          r.delegate_agent_id,
          r.model,
          usageSummary(r),
        ]
          .filter(Boolean)
          .join(' · ')
        const memo = note(r)
        return (
          <div className="min-w-40 max-w-sm [overflow-wrap:anywhere]">
            <div className="font-medium">{sourceLabel(r)}</div>
            {context && <div className="mt-1 text-meta text-muted">{context}</div>}
            {memo && <div className="mt-1 line-clamp-2 text-meta text-muted">{memo}</div>}
          </div>
        )
      },
    },
    {
      key: 'delta',
      title: '变动积分',
      align: 'right',
      cellClassName: 'whitespace-nowrap font-semibold tabular-nums',
      render: (r) => (
        <span className={r.delta.startsWith('-') ? 'text-danger' : 'text-success'}>
          {signedCredits(r.delta)}
        </span>
      ),
    },
    {
      key: 'bucket',
      title: '账户 / 变动后余额',
      align: 'right',
      cellClassName: 'whitespace-nowrap tabular-nums',
      render: (r) => (
        <div>
          <div className="text-meta text-muted">
            {bucketLabel(r)}
            {r.org_id && ` #${r.org_id}`}
          </div>
          <div className="mt-1">{formatCredits(r.balance_after)}</div>
        </div>
      ),
    },
    {
      key: 'created_at',
      title: '时间 / 业务编号',
      render: (r) => (
        <div className="whitespace-nowrap text-meta tabular-nums">
          {fmtDateTime(r.created_at)}
          <div
            className="mt-1 max-w-40 truncate font-mono text-caption text-muted"
            title={r.ref_id ?? ''}
          >
            {r.ref_id || '无关联编号'}
          </div>
        </div>
      ),
    },
    {
      key: 'detail',
      title: '核对',
      align: 'right',
      render: (r) => (
        <Button
          size="sm"
          variant="ghost"
          aria-label={`查看流水 ${r.id} 详情`}
          onClick={() => setSelected(r)}
        >
          详情
        </Button>
      ),
    },
  ]

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageHeader
        icon={ScrollText}
        title={meta.title}
        desc="按用户、消费来源或业务编号对账。点击流水查看请求、任务和分摊明细。"
        actions={
          <>
            <Button variant="secondary" size="sm" onClick={refresh}>
              <RotateCw size={15} />
              刷新
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={exportCsv}
              disabled={exporting || loading || !!error || unsubmitted}
              title={unsubmitted ? '请先查询再导出' : '按已查询的条件导出，最多 50,000 条'}
            >
              <Download size={15} />
              {exporting ? '导出中…' : '导出 CSV'}
            </Button>
          </>
        }
      />

      <div className="flex flex-col gap-2">
        <p className="text-meta text-muted">
          {loading
            ? '正在读取流水…'
            : `已加载 ${rows.length} 条${cursor ? '，下方统计仅含已加载记录' : ''}`}{' '}
          · 单位：积分
        </p>
        <StatCardRow
          cols={4}
          className="[overflow-wrap:anywhere] max-sm:[&_.truncate]:whitespace-normal max-sm:[&_.truncate]:overflow-visible"
        >
          <StatCard
            icon={ReceiptText}
            label="消费扣款"
            value={
              catalog || rows.every((r) => r.is_spend != null)
                ? formatCredits(String(stats.spent))
                : '—'
            }
            hint="单位：积分 · 不含结清、调整和退款"
            tone="accent"
            loading={loading}
          />
          <StatCard
            icon={ArrowUpRight}
            label="总扣减"
            value={formatCredits(String(stats.outgoing))}
            hint="单位：积分 · 含消费及其他扣减"
            tone="danger"
            loading={loading}
          />
          <StatCard
            icon={ArrowDownLeft}
            label="总入账"
            value={formatCredits(String(stats.incoming))}
            hint="单位：积分 · 含充值、发放和退回"
            tone="success"
            loading={loading}
          />
          <StatCard
            icon={Scale}
            label="净变动"
            value={formatCredits(String(stats.net))}
            hint="单位：积分 · 入账 − 扣减"
            loading={loading}
          />
        </StatCardRow>
      </div>
      {stats.entries.length > 0 && (
        <AdvancedDetailsSection
          title="消费来源分布"
          badgeText={`${stats.entries.length} 类`}
          hint={stats.entries
            .slice(0, 3)
            .map(([name, value]) => `${name} ${formatCredits(String(value))} 积分`)
            .join(' · ')}
        >
          <SpendDistribution stats={stats} />
        </AdvancedDetailsSection>
      )}

      <div className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <fieldset
            aria-label="快捷原因筛选"
            className="m-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0"
          >
            {QUICK_REASON_PILLS.map((pill) => {
              const active = spendOnly ? pill.value === 'spend' : filter.reason === pill.value
              return (
                <button
                  key={pill.value || 'all'}
                  type="button"
                  aria-pressed={active}
                  onClick={() => selectReason(pill.value)}
                  className={cn(
                    'oc-btn-tactile rounded-full px-3.5 py-1.5 text-meta transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    '[@media(hover:none)]:min-h-11 [@media(hover:none)]:px-4',
                    active
                      ? 'oc-surface-card font-semibold text-accent'
                      : 'oc-surface-recessed font-medium text-muted hover:bg-hover hover:text-fg',
                  )}
                >
                  {pill.label}
                </button>
              )
            })}
          </fieldset>

          <fieldset
            aria-label="快捷时间预设"
            className="m-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0"
          >
            {QUICK_TIME_PRESETS.map((preset) => {
              const active = activeTimePreset === preset.key
              return (
                <button
                  key={preset.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => applyTimePreset(preset.key)}
                  className={cn(
                    'oc-btn-tactile rounded-full px-3 py-1.5 text-meta transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    '[@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3.5',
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
        </div>

        <FilterBar activeCount={activeFilterCount} onReset={() => go(blank)}>
          <Input
            value={draft.user_id}
            placeholder="用户编号"
            aria-label="用户编号"
            inputMode="numeric"
            className="oc-field-control h-9 w-full sm:w-32"
            onChange={(e) => setDraft({ ...draft, user_id: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter') apply()
            }}
          />
          <SelectFilter
            label="来源"
            value={filter.reason}
            options={reasonOptions}
            onChange={(reason) => apply({ reason, source: '' })}
          />
          {(filter.reason === 'chat' || filter.source) && (
            <SelectFilter
              label="模型用途"
              value={filter.source}
              options={[{ label: '全部用途', value: '' }, ...(catalog?.sources ?? [])]}
              onChange={(source) => apply({ source })}
            />
          )}
          <SelectFilter
            label="账户"
            value={filter.bucket}
            options={[
              { label: '全部账户', value: '' },
              ...Object.entries(BUCKETS).map(([value, label]) => ({ value, label })),
            ]}
            onChange={(bucket) => apply({ bucket })}
          />
          <Input
            value={draft.ref_id}
            placeholder="业务编号（精确）"
            aria-label="业务编号"
            maxLength={512}
            className="oc-field-control h-9 w-full sm:w-44"
            onChange={(e) => setDraft({ ...draft, ref_id: e.target.value, ref_type: '' })}
            onKeyDown={(e) => {
              if (e.key === 'Enter') apply()
            }}
          />
          {filter.ref_type && <Badge tone="neutral">{filter.ref_type}</Badge>}
          {(['from', 'to'] as const).map((key) => (
            <label
              key={key}
              htmlFor={`ledger-${key}`}
              className="flex min-w-0 items-center gap-1.5 text-meta text-muted"
            >
              {key === 'from' ? '从' : '至'}
              <Input
                type="datetime-local"
                id={`ledger-${key}`}
                value={draft[key]}
                onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
                className="oc-field-control h-9 min-w-0 w-auto tabular-nums"
              />
            </label>
          ))}
          <Button variant="primary" size="sm" onClick={() => apply()} className="max-sm:min-h-11">
            查询
          </Button>
        </FilterBar>

        {error ? (
          <div className="oc-surface-card rounded-xl">
            <EmptyState
              icon={Inbox}
              title="加载失败"
              hint={apiErrorMessage(error, '加载失败')}
              action={
                <Button variant="secondary" size="sm" onClick={refresh}>
                  重试
                </Button>
              }
            />
          </div>
        ) : (
          <>
            <DataTable
              columns={columns}
              rows={rows}
              rowKey={(r) => r.id}
              onRowClick={setSelected}
              loading={loading}
              emptyTitle="无记录"
              emptyHint="当前过滤条件下没有流水"
            />
            {cursor && rows.length > 0 && (
              <div className="flex justify-center">
                <Button variant="secondary" size="sm" onClick={loadMore} disabled={loadingMore}>
                  {loadingMore ? '加载中…' : '加载更多'}
                </Button>
              </div>
            )}
          </>
        )}
      </div>

      {selected && (
        <LedgerDetail
          row={selected}
          onClose={() => setSelected(null)}
          onTrace={() => {
            setSelected(null)
            go({
              ...blank,
              user_id: selected.user_id,
              ref_type: selected.ref_type ?? '',
              ref_id: selected.ref_id ?? '',
            })
          }}
        />
      )}
    </div>
  )
}

import { Database, FileSpreadsheet, RefreshCw, Sparkles } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiErrorMessage } from '../../lib/api'
import { type SiteDbInspectData, type SiteItem, sitesApi } from '../../lib/sitesApi'
import type { AuthSession } from '../../lib/types'
import { cn } from '../../lib/utils'
import { Alert, Button, EmptyState, Skeleton, StatusPill, useToast } from '../ui'
import { SiteCloudPgSection } from './SiteCloudPgSection'
import {
  SiteDatabaseBackupButton,
  SiteDatabaseConsoleSection,
  attachKeyedRows,
  buildQueryResultCsv,
  formatDbCell,
  triggerBrowserDownload,
} from './SiteDatabaseConsoleSection'
import { type SitePromptTarget, buildSiteAgentPrompt } from './siteAgentPrompts'

export { buildQueryResultCsv }

function fallbackPromptTarget(slug: string, site?: SiteItem): SitePromptTarget {
  return (
    site ?? {
      title: slug,
      slug,
      url: '',
      customDomain: null,
      customDomainStatus: 'none',
      sourceDir: null,
    }
  )
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function SiteDatabaseRowsTable({ data }: { data: SiteDbInspectData }) {
  if (data.columns.length === 0) {
    return <p className="text-body text-muted">无字段</p>
  }
  const keyedRows = attachKeyedRows(data.rows)
  return (
    <table className="w-full border-collapse text-left text-body">
      <thead>
        <tr className="border-b border-border/70 bg-bg/50 text-caption text-faint">
          {data.columns.map((col) => (
            <th key={col.name} className="whitespace-nowrap px-2.5 py-2 font-mono font-medium">
              {col.name}
              {col.pk && (
                <span className="oc-badge-craft ml-1.5 rounded-full bg-accent-soft px-1.5 py-0.5 font-sans text-micro font-semibold text-accent">
                  主键
                </span>
              )}
            </th>
          ))}
        </tr>
      </thead>
      <tbody className="divide-y divide-border/60">
        {keyedRows.length === 0 ? (
          <tr>
            <td colSpan={data.columns.length} className="py-8 text-center text-muted">
              该表暂无记录
            </td>
          </tr>
        ) : (
          keyedRows.map(({ rowKey, row }) => (
            <tr key={rowKey} className="align-top transition-colors hover:bg-hover/40">
              {data.columns.map((col) => {
                const display = formatDbCell(row[col.name])
                return (
                  <td
                    key={col.name}
                    title={display}
                    className="max-w-[240px] truncate whitespace-nowrap px-3 py-2.5 font-mono text-caption text-fg"
                  >
                    {display}
                  </td>
                )
              })}
            </tr>
          ))
        )}
      </tbody>
    </table>
  )
}

type SiteDatabaseBrowserBodyProps = {
  loading: boolean
  data: SiteDbInspectData | null
  selectedTable: string | undefined
  onSelectTable: (table: string) => void
  onExportTableCsv: () => void
  onAnalyzeWithAi?: (tableName: string | null) => void
  onAddFormWithAi?: () => void
}

function SiteDatabaseBrowserBody({
  loading,
  data,
  selectedTable,
  onSelectTable,
  onExportTableCsv,
  onAnalyzeWithAi,
  onAddFormWithAi,
}: SiteDatabaseBrowserBodyProps) {
  if (loading && !data) {
    return (
      <div className="bg-surface p-6">
        <Skeleton className="h-44 w-full rounded-lg" />
      </div>
    )
  }
  if (!data || data.tables.length === 0) {
    return (
      <div className="bg-surface py-10">
        <EmptyState
          icon={Database}
          title="还没有保存任何数据"
          hint="当访客提交表单或网站写入数据时，记录会自动展示在这里，届时也可以一键导出或备份。"
          action={
            onAddFormWithAi ? (
              <Button
                variant="secondary"
                size="sm"
                className="rounded-full"
                onClick={onAddFormWithAi}
              >
                <Sparkles size={14} aria-hidden="true" />让 AI 帮我添加表单与数据收集
              </Button>
            ) : undefined
          }
        />
      </div>
    )
  }

  return (
    <div className="flex min-h-[260px] flex-col bg-surface md:flex-row">
      <div className="w-full shrink-0 border-b border-border/70 bg-bg/50 p-3 md:w-56 md:border-b-0 md:border-r">
        <p className="mb-2 px-2 text-caption font-semibold text-faint">
          数据表（{data.tables.length}）
        </p>
        <div className="flex flex-row gap-1 overflow-x-auto md:flex-col">
          {data.tables.map((tbl) => {
            const active = (selectedTable ?? data.selectedTable) === tbl.name
            return (
              <button
                key={tbl.name}
                type="button"
                onClick={() => onSelectTable(tbl.name)}
                className={cn(
                  'oc-btn-tactile flex shrink-0 items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-body transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  active
                    ? 'oc-segmented-thumb font-medium text-fg'
                    : 'text-muted hover:bg-hover/60 hover:text-fg',
                )}
              >
                <span className="truncate font-mono text-meta">{tbl.name}</span>
                <span className="oc-badge-craft rounded-full bg-hover px-1.5 py-0.5 text-micro tabular-nums text-faint">
                  {tbl.rowCount}
                </span>
              </button>
            )
          })}
        </div>
      </div>

      <div className="min-w-0 flex-1 overflow-x-auto p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="font-mono text-section font-semibold text-fg">{data.selectedTable}</h4>
            <span className="oc-badge-craft rounded-full bg-hover px-2.5 py-0.5 text-caption tabular-nums text-muted">
              显示最近 {data.rows.length} 行{data.truncated ? '（内容过大已截断）' : ''}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {data.columns.length > 0 && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="rounded-full"
                onClick={onExportTableCsv}
              >
                <FileSpreadsheet size={14} aria-hidden="true" />
                导出表 CSV
              </Button>
            )}
            {onAnalyzeWithAi && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="rounded-full"
                onClick={() => onAnalyzeWithAi(data.selectedTable)}
              >
                <Sparkles size={14} aria-hidden="true" />让 AI 分析数据
              </Button>
            )}
          </div>
        </div>
        <div className="overflow-x-auto">
          <SiteDatabaseRowsTable data={data} />
        </div>
      </div>
    </div>
  )
}

export type SiteDatabaseTabProps = {
  auth: AuthSession
  slug: string
  site?: SiteItem
  canEdit?: boolean
  onAskAgent?: (prompt: string) => void
}

export function SiteDatabaseTab({
  auth,
  slug,
  site,
  canEdit = true,
  onAskAgent,
}: SiteDatabaseTabProps) {
  const toast = useToast()
  const [selectedTable, setSelectedTable] = useState<string | undefined>(undefined)
  const [data, setData] = useState<SiteDbInspectData | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)

  const slugRef = useRef(slug)
  slugRef.current = slug
  const reqIdRef = useRef(0)

  useEffect(() => {
    slugRef.current = slug
    setSelectedTable(undefined)
    setData(null)
    setErr(null)
  }, [slug])

  const load = useCallback(
    async (table?: string) => {
      const reqSlug = slug
      const reqId = ++reqIdRef.current
      setLoading(true)
      setErr(null)
      try {
        const res = await sitesApi.getSiteDbInspect(auth, reqSlug, {
          table,
          limit: 100,
        })
        if (slugRef.current !== reqSlug || reqIdRef.current !== reqId) return
        setData(res.db)
        if (!table && res.db.selectedTable) {
          setSelectedTable(res.db.selectedTable)
        }
      } catch (e) {
        if (slugRef.current !== reqSlug || reqIdRef.current !== reqId) return
        setErr(apiErrorMessage(e, '加载数据表失败'))
      } finally {
        if (slugRef.current === reqSlug && reqIdRef.current === reqId) {
          setLoading(false)
        }
      }
    },
    [auth, slug],
  )

  useEffect(() => {
    void load(undefined)
  }, [load])

  const handleSelectTable = useCallback(
    (tableName: string) => {
      if (tableName === (selectedTable ?? data?.selectedTable)) return
      setSelectedTable(tableName)
      void load(tableName)
    },
    [data?.selectedTable, load, selectedTable],
  )

  const activeTable = selectedTable ?? data?.selectedTable ?? null
  const hasDbFile = Boolean(data?.hasDatabaseFile)

  const handleExportCurrentTableCsv = () => {
    if (!data || data.columns.length === 0) return
    const csv = buildQueryResultCsv({
      columns: data.columns.map((c) => c.name),
      rows: data.rows,
      rowCount: data.rows.length,
    })
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    const tablePart = (data.selectedTable || 'table').replace(/[^a-zA-Z0-9_-]/g, '_')
    const filename = `${slug}-${tablePart}.csv`
    triggerBrowserDownload(blob, filename)
    toast(`已导出 ${filename}`, 'success')
  }

  const handleAnalyzeWithAi = onAskAgent
    ? (tableName: string | null) => {
        onAskAgent(
          buildSiteAgentPrompt(fallbackPromptTarget(slug, site), 'analyze_data', {
            tableName: tableName ?? undefined,
          }),
        )
      }
    : undefined

  const handleAddFormWithAi = onAskAgent
    ? () => {
        onAskAgent(buildSiteAgentPrompt(fallbackPromptTarget(slug, site), 'add_form_db'))
      }
    : undefined

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-section font-semibold text-fg">数据表</h3>
          <p className="text-caption text-muted">
            {canEdit
              ? '查看网站保存的表单、预约或业务记录，支持一键导出 CSV 与备份下载'
              : '查看网站保存的表单、预约或业务记录，支持一键导出 CSV（仅所有者或可编辑成员可下载数据库备份）'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SiteDatabaseBackupButton
            auth={auth}
            slug={slug}
            hasDbFile={hasDbFile}
            loading={loading}
            canEdit={canEdit}
          />
          <Button
            variant="secondary"
            size="sm"
            className="rounded-full"
            disabled={loading}
            onClick={() => void load(selectedTable)}
          >
            <RefreshCw size={14} className={cn(loading && 'animate-spin')} aria-hidden="true" />
            {loading ? '正在刷新…' : '刷新'}
          </Button>
        </div>
      </div>

      {err && <Alert tone="danger">{err}</Alert>}

      <div className="oc-surface-card overflow-hidden rounded-2xl">
        <div className="flex items-center justify-between border-b border-border/70 bg-bg/50 px-4 py-3 text-body">
          <div className="flex items-center gap-2.5">
            <span className="oc-icon-badge oc-icon-badge-info size-6 rounded-md" aria-hidden="true">
              <Database size={13} strokeWidth={1.75} />
            </span>
            <StatusPill
              variant="pill"
              tone={hasDbFile ? 'done' : 'idle'}
              label={hasDbFile ? '已启用' : '待写入'}
              className="font-medium text-fg"
            />
          </div>
          {data && data.sizeBytes > 0 && (
            <span className="oc-badge-craft rounded-full bg-surface px-2.5 py-0.5 font-mono text-caption tabular-nums text-muted">
              {formatBytes(data.sizeBytes)}
            </span>
          )}
        </div>

        <SiteDatabaseBrowserBody
          loading={loading}
          data={data}
          selectedTable={selectedTable}
          onSelectTable={handleSelectTable}
          onExportTableCsv={handleExportCurrentTableCsv}
          onAnalyzeWithAi={handleAnalyzeWithAi}
          onAddFormWithAi={handleAddFormWithAi}
        />
      </div>

      <SiteDatabaseConsoleSection key={slug} auth={auth} slug={slug} activeTable={activeTable} />

      <SiteCloudPgSection
        auth={auth}
        slug={slug}
        isOwner={site?.accessRole === 'owner' || site?.accessRole === undefined}
        onAskAgent={onAskAgent}
      />
    </div>
  )
}

import { Database, FileSpreadsheet, RefreshCw, Search, Sparkles, Terminal, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import { useDeveloperMode } from "../../lib/developerMode";
import { type SiteDbInspectData, type SiteItem, sitesApi } from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Alert, Button, EmptyState, Skeleton, StatusPill, useToast } from "../ui";
import { SiteCloudPgSection } from "./SiteCloudPgSection";
import {
  SiteDatabaseBackupButton,
  SiteDatabaseConsoleSection,
  attachKeyedRows,
  buildQueryResultCsv,
  formatDbCell,
  triggerBrowserDownload,
} from "./SiteDatabaseConsoleSection";
import { SiteDbRestoreControl } from "./SiteDbRestoreControl";
import { type SitePromptTarget, buildSiteAgentPrompt } from "./siteAgentPrompts";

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

function SiteDatabaseRowsTable({
  data,
  rows,
  developerView,
  hasFilter,
  filterText,
}: {
  data: SiteDbInspectData;
  rows: Array<Record<string, unknown>>;
  developerView: boolean;
  hasFilter: boolean;
  filterText: string;
}) {
  if (data.columns.length === 0) {
    return <p className="text-body text-muted">无字段</p>;
  }
  const keyedRows = attachKeyedRows(rows);
  return (
    <table className="w-full border-collapse text-left text-body">
      <thead>
        <tr className="border-b border-border/70 bg-bg/50 text-caption text-faint">
          {data.columns.map((col) => (
            <th
              key={col.name}
              className={cn(
                "whitespace-nowrap px-2.5 py-2 font-medium",
                developerView && "font-mono",
              )}
            >
              {col.name}
              {col.pk && developerView && (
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
              {hasFilter ? `未找到包含「${filterText}」的记录` : "该表暂无记录"}
            </td>
          </tr>
        ) : (
          keyedRows.map(({ rowKey, row }) => (
            <tr key={rowKey} className="align-top transition-colors hover:bg-hover/40">
              {data.columns.map((col) => {
                const raw = row[col.name];
                const isEmpty = raw === null || raw === undefined || raw === "";
                const display = developerView
                  ? formatDbCell(raw)
                  : isEmpty
                    ? "—"
                    : formatDbCell(raw);
                return (
                  <td
                    key={col.name}
                    title={isEmpty && !developerView ? undefined : display}
                    className={cn(
                      "max-w-[240px] truncate whitespace-nowrap px-3 py-2.5 text-caption",
                      developerView && "font-mono",
                      isEmpty && !developerView ? "text-faint" : "text-fg",
                    )}
                  >
                    {display}
                  </td>
                );
              })}
            </tr>
          ))
        )}
      </tbody>
    </table>
  );
}

type SiteDatabaseBrowserBodyProps = {
  loading: boolean;
  data: SiteDbInspectData | null;
  selectedTable: string | undefined;
  developerView: boolean;
  rowFilter: string;
  onRowFilterChange: (value: string) => void;
  onSelectTable: (table: string) => void;
  onExportTableCsv: () => void;
  onAnalyzeWithAi?: (tableName: string | null) => void;
  onAddFormWithAi?: () => void;
};

function SiteDatabaseTableSidebar({
  tables,
  activeTable,
  developerView,
  onSelectTable,
}: {
  tables: SiteDbInspectData["tables"];
  activeTable: string | undefined;
  developerView: boolean;
  onSelectTable: (table: string) => void;
}) {
  return (
    <div className="w-full shrink-0 border-b border-border/70 bg-bg/50 p-3 md:w-56 md:border-b-0 md:border-r">
      <p className="mb-2 px-2 text-caption font-semibold text-faint">
        数据表（{tables.length}）
      </p>
      <div className="flex flex-row gap-1 overflow-x-auto md:flex-col">
        {tables.map((tbl) => {
          const active = activeTable === tbl.name;
          return (
            <button
              key={tbl.name}
              type="button"
              onClick={() => onSelectTable(tbl.name)}
              className={cn(
                "oc-btn-tactile flex shrink-0 items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-body transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                active
                  ? "oc-segmented-thumb font-medium text-fg"
                  : "text-muted hover:bg-hover/60 hover:text-fg",
              )}
            >
              <span className={cn("truncate text-meta", developerView && "font-mono")}>
                {tbl.name}
              </span>
              <span className="oc-badge-craft rounded-full bg-hover px-1.5 py-0.5 text-micro tabular-nums text-faint">
                {tbl.rowCount}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function SiteDatabaseTableToolbar({
  data,
  filteredCount,
  trimmedFilter,
  rowFilter,
  developerView,
  onRowFilterChange,
  onExportTableCsv,
  onAnalyzeWithAi,
}: {
  data: SiteDbInspectData;
  filteredCount: number;
  trimmedFilter: string;
  rowFilter: string;
  developerView: boolean;
  onRowFilterChange: (value: string) => void;
  onExportTableCsv: () => void;
  onAnalyzeWithAi?: (tableName: string | null) => void;
}) {
  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className={cn("text-section font-semibold text-fg", developerView && "font-mono")}>
          {data.selectedTable}
        </h4>
        <span className="oc-badge-craft rounded-full bg-hover px-2.5 py-0.5 text-caption tabular-nums text-muted">
          {trimmedFilter
            ? `匹配 ${filteredCount} / ${data.rows.length} 行`
            : `显示最近 ${data.rows.length} 行`}
          {data.truncated ? "（内容过大已截断）" : ""}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full sm:w-52">
          <Search
            size={13}
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint"
          />
          <input
            type="search"
            value={rowFilter}
            onChange={(e) => onRowFilterChange(e.target.value)}
            aria-label="筛选当前表记录"
            placeholder="筛选当前表记录…"
            className="oc-field-control h-8 w-full rounded-lg border border-border-control/30 pl-8 pr-7 text-base text-fg outline-none placeholder:text-fg/40 placeholder:text-sm focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20 md:text-xs"
          />
          {rowFilter && (
            <button
              type="button"
              aria-label="清空筛选"
              onClick={() => onRowFilterChange("")}
              className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-faint hover:bg-hover hover:text-fg"
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>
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
  );
}

function SiteDatabaseBrowserBody({
  loading,
  data,
  selectedTable,
  developerView,
  rowFilter,
  onRowFilterChange,
  onSelectTable,
  onExportTableCsv,
  onAnalyzeWithAi,
  onAddFormWithAi,
}: SiteDatabaseBrowserBodyProps) {
  const trimmedFilter = rowFilter.trim();
  const filteredRows = useMemo(() => {
    if (!data) return [];
    if (!trimmedFilter) return data.rows;
    const needle = trimmedFilter.toLowerCase();
    return data.rows.filter((row) =>
      data.columns.some((col) => {
        const val = row[col.name];
        if (val === null || val === undefined) return false;
        const text = typeof val === "object" ? JSON.stringify(val) : String(val);
        return text.toLowerCase().includes(needle);
      }),
    );
  }, [data, trimmedFilter]);

  if (loading && !data) {
    return (
      <div className="bg-surface p-6">
        <Skeleton className="h-44 w-full rounded-lg" />
      </div>
    );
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
    );
  }

  return (
    <div className="flex min-h-[260px] flex-col bg-surface md:flex-row">
      <SiteDatabaseTableSidebar
        tables={data.tables}
        activeTable={selectedTable ?? data.selectedTable ?? undefined}
        developerView={developerView}
        onSelectTable={onSelectTable}
      />

      <div className="min-w-0 flex-1 overflow-x-auto p-4">
        <SiteDatabaseTableToolbar
          data={data}
          filteredCount={filteredRows.length}
          trimmedFilter={trimmedFilter}
          rowFilter={rowFilter}
          developerView={developerView}
          onRowFilterChange={onRowFilterChange}
          onExportTableCsv={onExportTableCsv}
          onAnalyzeWithAi={onAnalyzeWithAi}
        />
        <div className="overflow-x-auto">
          <SiteDatabaseRowsTable
            data={data}
            rows={filteredRows}
            developerView={developerView}
            hasFilter={Boolean(trimmedFilter)}
            filterText={trimmedFilter}
          />
        </div>
      </div>
    </div>
  );
}

export type SiteDatabaseTabProps = {
  auth: AuthSession;
  slug: string;
  site?: SiteItem;
  canEdit?: boolean;
  onAskAgent?: (prompt: string) => void;
  /** 开发者与运维抽屉场景强制展示 SQL 控制台与数据库技术详情。 */
  forceDeveloperView?: boolean;
};

function SiteDatabaseTabHeader({
  auth,
  slug,
  developerView,
  canEdit,
  hasDbFile,
  loading,
  onRefresh,
}: {
  auth: AuthSession;
  slug: string;
  developerView: boolean;
  canEdit: boolean;
  hasDbFile: boolean;
  loading: boolean;
  onRefresh: () => void;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h3 className="text-section font-semibold text-fg">
          {developerView ? "数据表" : "数据概览、备份与恢复"}
        </h3>
        <p className="text-caption text-muted">
          {canEdit
            ? "查看与搜索网站保存的表单、预约或业务记录，支持导出 CSV、备份下载与覆盖恢复"
            : "查看与搜索网站保存的表单、预约或业务记录，支持一键导出 CSV（仅所有者或可编辑成员可下载数据库备份）"}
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
        {canEdit && (
          <SiteDbRestoreControl
            auth={auth}
            slug={slug}
            disabled={loading}
            onRestored={onRefresh}
          />
        )}
        <Button
          variant="secondary"
          size="sm"
          className="rounded-full"
          disabled={loading}
          onClick={onRefresh}
        >
          <RefreshCw size={14} className={cn(loading && "animate-spin")} aria-hidden="true" />
          {loading ? "正在刷新…" : "刷新"}
        </Button>
      </div>
    </div>
  );
}

function SiteDatabaseDeveloperHint({ onEnable }: { onEnable: () => void }) {
  return (
    <div
      data-testid="site-db-developer-section-hint"
      className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border/70 bg-bg/40 px-4 py-3 text-caption text-muted"
    >
      <span className="inline-flex items-center gap-2">
        <Terminal size={13} className="shrink-0 text-faint" aria-hidden="true" />
        <span>开发者高级选项（高级 SQL 控制台、PostgreSQL 节点与命令行指引）已默认隐藏</span>
      </span>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="rounded-full text-muted hover:text-fg"
        onClick={onEnable}
      >
        开启开发者模式
      </Button>
    </div>
  );
}

export function SiteDatabaseTab({
  auth,
  slug,
  site,
  canEdit = true,
  onAskAgent,
  forceDeveloperView = false,
}: SiteDatabaseTabProps) {
  const toast = useToast();
  const [devModeEnabled, setDevModeEnabled] = useDeveloperMode();
  const developerView = Boolean(forceDeveloperView || devModeEnabled);
  const [selectedTable, setSelectedTable] = useState<string | undefined>(undefined);
  const [rowFilter, setRowFilter] = useState("");
  const [data, setData] = useState<SiteDbInspectData | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  const slugRef = useRef(slug);
  slugRef.current = slug;
  const reqIdRef = useRef(0);

  useEffect(() => {
    slugRef.current = slug;
    setSelectedTable(undefined);
    setRowFilter("");
    setData(null);
    setErr(null);
  }, [slug]);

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
      if (tableName === (selectedTable ?? data?.selectedTable)) return;
      setSelectedTable(tableName);
      setRowFilter("");
      void load(tableName);
    },
    [data?.selectedTable, load, selectedTable],
  );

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
      <SiteDatabaseTabHeader
        auth={auth}
        slug={slug}
        developerView={developerView}
        canEdit={canEdit}
        hasDbFile={hasDbFile}
        loading={loading}
        onRefresh={() => void load(selectedTable)}
      />

      {err && <Alert tone="danger">{err}</Alert>}

      <div className="oc-surface-card overflow-hidden rounded-2xl">
        <div className="flex items-center justify-between border-b border-border/70 bg-bg/50 px-4 py-3 text-body">
          <div className="flex items-center gap-2.5">
            <span className="oc-icon-badge oc-icon-badge-info size-6 rounded-md" aria-hidden="true">
              <Database size={13} strokeWidth={1.75} />
            </span>
            <StatusPill
              variant="pill"
              tone={hasDbFile ? "done" : "idle"}
              label={hasDbFile ? "已启用" : "待写入"}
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
          developerView={developerView}
          rowFilter={rowFilter}
          onRowFilterChange={setRowFilter}
          onSelectTable={handleSelectTable}
          onExportTableCsv={handleExportCurrentTableCsv}
          onAnalyzeWithAi={handleAnalyzeWithAi}
          onAddFormWithAi={handleAddFormWithAi}
        />
      </div>

      {developerView ? (
        <SiteDatabaseConsoleSection key={slug} auth={auth} slug={slug} activeTable={activeTable} />
      ) : (
        <SiteDatabaseDeveloperHint onEnable={() => setDevModeEnabled(true)} />
      )}

      <SiteCloudPgSection
        auth={auth}
        slug={slug}
        isOwner={site?.accessRole === "owner" || site?.accessRole === undefined}
        onAskAgent={onAskAgent}
        forceDeveloperView={developerView}
      />
    </div>
  );
}

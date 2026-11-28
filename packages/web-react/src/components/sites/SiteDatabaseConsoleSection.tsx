import { Download, FileSpreadsheet, Play, Terminal } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import { type SiteDbQueryResult, sitesApi } from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import { Alert, Badge, Button, Textarea, useToast } from "../ui";

export function formatDbCell(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

export function attachKeyedRows<T>(rows: T[]): Array<{ rowKey: string; row: T }> {
  return rows.map((row, idx) => ({ rowKey: `row-${idx}`, row }));
}

function escapeCsvCell(val: unknown): string {
  if (val === null || val === undefined) return "";
  const raw = typeof val === "object" ? JSON.stringify(val) : String(val);
  if (/[",\r\n]/.test(raw)) {
    return `"${raw.replace(/"/g, '""')}"`;
  }
  return raw;
}

export function buildQueryResultCsv(result: SiteDbQueryResult): string {
  const header = result.columns.map(escapeCsvCell).join(",");
  const lines = result.rows.map((row) =>
    result.columns.map((col) => escapeCsvCell(row[col])).join(","),
  );
  return `\uFEFF${[header, ...lines].join("\r\n")}`;
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") {
    return;
  }
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 1000);
}

function buildSqlTemplates(activeTable: string | null) {
  const safeTbl = activeTable ? `"${activeTable.replace(/"/g, '""')}"` : null;
  const base = [
    {
      label: "所有数据表",
      sql: "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name;",
    },
  ];
  if (safeTbl && activeTable) {
    base.push(
      {
        label: `前 50 行 (${activeTable})`,
        sql: `SELECT * FROM ${safeTbl} LIMIT 50;`,
      },
      {
        label: `统计行数 (${activeTable})`,
        sql: `SELECT COUNT(*) AS total_rows FROM ${safeTbl};`,
      },
      {
        label: "查询计划 (EXPLAIN)",
        sql: `EXPLAIN QUERY PLAN SELECT * FROM ${safeTbl} LIMIT 20;`,
      },
    );
  } else {
    base.push(
      {
        label: "CTE 示例 (WITH)",
        sql: "WITH seq(n) AS (VALUES (1), (2), (3)) SELECT n, n * 10 AS score FROM seq;",
      },
      {
        label: "SQLite 版本",
        sql: "SELECT sqlite_version() AS sqlite_version;",
      },
    );
  }
  return base;
}

type SiteDatabaseBackupButtonProps = {
  auth: AuthSession;
  slug: string;
  hasDbFile: boolean;
  loading: boolean;
};

export function SiteDatabaseBackupButton({
  auth,
  slug,
  hasDbFile,
  loading,
}: SiteDatabaseBackupButtonProps) {
  const toast = useToast();
  const [downloadingBackup, setDownloadingBackup] = useState(false);
  const slugRef = useRef(slug);
  slugRef.current = slug;

  useEffect(() => {
    slugRef.current = slug;
    setDownloadingBackup(false);
  }, [slug]);

  const handleDownloadBackup = async () => {
    if (!hasDbFile || downloadingBackup) return;
    const reqSlug = slug;
    setDownloadingBackup(true);
    try {
      const blob = await sitesApi.downloadSiteDbBackup(auth, reqSlug);
      if (slugRef.current !== reqSlug) return;
      const filename = `${reqSlug}-backup.sqlite`;
      triggerBrowserDownload(blob, filename);
      toast(`已导出数据库快照 ${filename}`, "success");
    } catch (e) {
      if (slugRef.current === reqSlug) {
        toast(apiErrorMessage(e, "下载数据库备份失败"), "error");
      }
    } finally {
      if (slugRef.current === reqSlug) setDownloadingBackup(false);
    }
  };

  return (
    <Button
      variant="primary"
      size="sm"
      className="rounded-full"
      disabled={!hasDbFile || loading || downloadingBackup}
      title={
        hasDbFile
          ? `下载 ${slug}-backup.sqlite 在线备份`
          : "站点尚未生成数据库文件，首次写入数据后可下载备份"
      }
      onClick={() => void handleDownloadBackup()}
    >
      <Download size={14} aria-hidden="true" />
      {downloadingBackup ? "正在打包备份…" : "一键备份下载 (.sqlite)"}
    </Button>
  );
}

function SiteDatabaseQueryResultView({ result }: { result: SiteDbQueryResult }) {
  const keyedRows = attachKeyedRows(result.rows);

  return (
    <div className="space-y-2.5 border-t border-border/70 pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="info" size="sm">
            返回 {result.rowCount} 行
          </Badge>
          {result.durationMs !== undefined && (
            <Badge tone="neutral" size="sm" className="font-mono">
              耗时 {result.durationMs} ms
            </Badge>
          )}
          {result.truncated && (
            <Badge tone="warning" size="sm">
              结果超出上限已截断
            </Badge>
          )}
        </div>
      </div>

      {result.columns.length === 0 ? (
        <p className="py-4 text-center text-body text-muted">查询已执行，无可展示的列数据</p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border/70">
          <table className="w-full border-collapse text-left text-body">
            <thead>
              <tr className="border-b border-border/70 bg-bg/60 text-caption text-faint">
                {result.columns.map((col) => (
                  <th key={col} className="whitespace-nowrap px-3 py-2 font-mono font-medium">
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {keyedRows.length === 0 ? (
                <tr>
                  <td colSpan={result.columns.length} className="py-6 text-center text-muted">
                    查询结果为空（0 行）
                  </td>
                </tr>
              ) : (
                keyedRows.map(({ rowKey, row }) => (
                  <tr key={rowKey} className="align-top transition-colors hover:bg-hover/40">
                    {result.columns.map((col) => (
                      <td
                        key={col}
                        className="max-w-[280px] break-all px-3 py-2 font-mono text-caption text-fg"
                      >
                        {formatDbCell(row[col])}
                      </td>
                    ))}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function SiteDatabaseConsoleHeader({
  templates,
  onSelectSql,
}: {
  templates: ReadonlyArray<{ label: string; sql: string }>;
  onSelectSql: (sql: string) => void;
}) {
  return (
    <div className="oc-code-shell-header flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
      <div className="flex items-center gap-2">
        <span className="oc-icon-badge oc-icon-badge-accent size-6 rounded-md" aria-hidden="true">
          <Terminal size={13} strokeWidth={1.75} />
        </span>
        <h4 className="text-body font-semibold text-fg">只读 SQL 查询</h4>
        <Badge tone="neutral" size="sm" className="font-mono">
          SELECT · WITH · EXPLAIN
        </Badge>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {templates.map((tpl) => (
          <button
            key={tpl.label}
            type="button"
            onClick={() => onSelectSql(tpl.sql)}
            className="oc-btn-tactile rounded-full border border-border bg-surface px-2.5 py-1 text-caption text-muted transition-colors hover:border-border-strong hover:text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {tpl.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function useSiteSqlQueryRunner(auth: AuthSession, slug: string) {
  const [queryLoading, setQueryLoading] = useState(false);
  const [queryErr, setQueryErr] = useState<string | null>(null);
  const [queryResult, setQueryResult] = useState<SiteDbQueryResult | null>(null);
  const slugRef = useRef(slug);
  slugRef.current = slug;
  const queryReqIdRef = useRef(0);

  const runSqlQuery = async (sqlInput: string) => {
    const trimmed = sqlInput.trim();
    if (!trimmed || queryLoading) return;
    const reqSlug = slug;
    const qId = ++queryReqIdRef.current;
    setQueryLoading(true);
    setQueryErr(null);
    try {
      const res = await sitesApi.querySiteDb(auth, reqSlug, { sql: trimmed, limit: 200 });
      if (slugRef.current !== reqSlug || queryReqIdRef.current !== qId) return;
      setQueryResult(res.result);
    } catch (e) {
      if (slugRef.current !== reqSlug || queryReqIdRef.current !== qId) return;
      setQueryErr(apiErrorMessage(e, "执行只读 SQL 查询失败"));
    } finally {
      if (slugRef.current === reqSlug && queryReqIdRef.current === qId) {
        setQueryLoading(false);
      }
    }
  };

  return { queryLoading, queryErr, queryResult, runSqlQuery };
}

type SiteDatabaseConsoleSectionProps = {
  auth: AuthSession;
  slug: string;
  activeTable: string | null;
};

export function SiteDatabaseConsoleSection({
  auth,
  slug,
  activeTable,
}: SiteDatabaseConsoleSectionProps) {
  const toast = useToast();
  const [sqlInput, setSqlInput] = useState(
    "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name;",
  );
  const { queryLoading, queryErr, queryResult, runSqlQuery } = useSiteSqlQueryRunner(auth, slug);
  const sqlTemplates = useMemo(() => buildSqlTemplates(activeTable), [activeTable]);

  const handleExportCsv = () => {
    if (!queryResult || queryResult.columns.length === 0) return;
    const csv = buildQueryResultCsv(queryResult);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const filename = `${slug}-query.csv`;
    triggerBrowserDownload(blob, filename);
    toast(`已导出查询结果 ${filename}`, "success");
  };

  return (
    <section className="oc-code-shell" aria-label="只读 SQL 查询控制台">
      <SiteDatabaseConsoleHeader templates={sqlTemplates} onSelectSql={setSqlInput} />
      <div className="space-y-3 bg-surface p-4">
        <Textarea
          aria-label="只读 SQL 查询语句"
          rows={4}
          value={sqlInput}
          placeholder="输入单条 SELECT / WITH / EXPLAIN 查询语句，按 Ctrl/Cmd + Enter 执行…"
          className="w-full font-mono"
          onChange={(e) => setSqlInput(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              void runSqlQuery(sqlInput);
            }
          }}
        />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-caption text-muted">
            安全沙箱强制只读连接，自动拦截写操作与多语句执行 · 快捷键 Ctrl/Cmd + Enter
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {queryResult && queryResult.columns.length > 0 && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="rounded-full"
                onClick={handleExportCsv}
              >
                <FileSpreadsheet size={14} aria-hidden="true" />
                导出 CSV
              </Button>
            )}
            <Button
              type="button"
              variant="primary"
              size="sm"
              className="rounded-full"
              disabled={queryLoading || !sqlInput.trim()}
              onClick={() => void runSqlQuery(sqlInput)}
            >
              <Play size={14} aria-hidden="true" />
              {queryLoading ? "正在查询…" : "执行查询"}
            </Button>
          </div>
        </div>

        {queryErr && <Alert tone="danger">{queryErr}</Alert>}
        {queryResult && <SiteDatabaseQueryResultView result={queryResult} />}
      </div>
    </section>
  );
}

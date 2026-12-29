import {
  ArrowUp, Bot, ChevronRight, Clock, Database, Download, FileSpreadsheet, Globe,
  KeyRound, MousePointerClick, Play, Search, Smartphone, Sparkles, Wrench, X,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import {
  type SiteAnalyticsData, type SiteCronJobItem, type SiteDbInspectData,
  type SiteItem, type SiteRuntimeLogEntry, sitesApi,
} from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import { userFacingError } from "../../lib/userErrorView";
import { cn } from "../../lib/utils";
import { Button, Skeleton, StatusPill, Switch, TimeAgo, useToast } from "../ui";
import { SiteDbRestoreControl } from "./SiteDbRestoreControl";
import { SiteDeploymentsSection } from "./SiteDeploymentsSection";
import { sharingLabel } from "./SiteSettingsTab";
import { type SiteAgentActionKind, buildSiteAgentPrompt } from "./siteAgentPrompts";

const WEEKDAY_LABELS: Record<string, string> = {
  "0": "周日", "1": "周一", "2": "周二", "3": "周三", "4": "周四", "5": "周五", "6": "周六", "7": "周日",
};

/**
 * 将标准 5 段 Cron 表达式转换为面向普通用户的友好中文频率；
 * 无法识别的复杂表达式回落为通用描述，绝不向普通用户裸露原始 Cron 语法。
 */
export function humanizeScheduleForUser(expr: string): string {
  const trimmed = expr.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return "按计划自动执行";
  const [min, hour, dom, mon, dow] = parts;

  if (trimmed === "* * * * *") return "每分钟";

  const everyMin = /^\*\/(\d+)$/.exec(min);
  if (everyMin && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
    const n = Number.parseInt(everyMin[1], 10);
    if (n === 1) return "每分钟";
    if (n > 1 && n < 60) return `每 ${n} 分钟`;
  }

  if (min === "0" && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
    return "每小时整点";
  }

  const everyHour = /^\*\/(\d+)$/.exec(hour);
  if (min === "0" && everyHour && dom === "*" && mon === "*" && dow === "*") {
    const n = Number.parseInt(everyHour[1], 10);
    if (n === 1) return "每小时整点";
    if (n > 1 && n < 24) return `每 ${n} 小时`;
  }

  if (/^\d{1,2}$/.test(min) && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
    const m = Number.parseInt(min, 10);
    if (m >= 0 && m <= 59) return `每小时第 ${m} 分`;
  }

  if (/^\d{1,2}$/.test(min) && /^\d{1,2}$/.test(hour) && mon === "*") {
    const m = Number.parseInt(min, 10);
    const h = Number.parseInt(hour, 10);
    if (m >= 0 && m <= 59 && h >= 0 && h <= 23) {
      const hhmm = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
      if (dom === "*" && dow === "*") return `每天 ${hhmm}`;
      if (dom === "*" && dow === "1-5") return `每个工作日 ${hhmm}`;
      if (dom === "*" && (dow === "0,6" || dow === "6,0")) return `每周末 ${hhmm}`;
      if (dom === "*" && WEEKDAY_LABELS[dow]) return `每${WEEKDAY_LABELS[dow]} ${hhmm}`;
      if (/^\d{1,2}$/.test(dom) && dow === "*") {
        const d = Number.parseInt(dom, 10);
        if (d >= 1 && d <= 31) return `每月 ${d} 日 ${hhmm}`;
      }
    }
  }

  return "按计划自动执行";
}

function isCronStatusSuccess(status: number | string | null): boolean {
  if (status === null || status === undefined) return false;
  if (typeof status === "number") return status >= 200 && status < 400;
  const norm = status.trim().toLowerCase();
  return norm === "ok" || norm === "success" || norm === "200" || norm === "204";
}

function cronFailureSummary(job: SiteCronJobItem): string {
  return userFacingError(job.lastError, "请检查该任务的运行日志");
}

function isCronJobFailed(job: SiteCronJobItem): boolean {
  return (
    Boolean(job.lastError) ||
    (job.lastStatus !== null && !isCronStatusSuccess(job.lastStatus))
  );
}

function escapeCsvCell(val: unknown): string {
  if (val === null || val === undefined) return "";
  const raw = typeof val === "object" ? JSON.stringify(val) : String(val);
  if (/[",\r\n]/.test(raw)) {
    return `"${raw.replace(/"/g, '""')}"`;
  }
  return raw;
}

export function buildSiteTableCsv(
  columns: string[],
  rows: Array<Record<string, unknown>>,
): string {
  const header = columns.map(escapeCsvCell).join(",");
  const lines = rows.map((row) => columns.map((col) => escapeCsvCell(row[col])).join(","));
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

function formatCellValue(val: unknown): string {
  if (val === null || val === undefined || val === "") return "—";
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

function buildErrorSummary(
  logs: SiteRuntimeLogEntry[],
  failedJobs: SiteCronJobItem[],
  apiErrors: number,
): string {
  const lines: string[] = [];
  for (const log of logs.slice(0, 3)) {
    const prefixParts: string[] = [];
    if (log.method && log.path) prefixParts.push(`${log.method} ${log.path}`);
    else if (log.path) prefixParts.push(log.path);
    if (typeof log.status === "number") prefixParts.push(`HTTP ${log.status}`);
    const prefix = prefixParts.length > 0 ? `[${prefixParts.join(" · ")}] ` : "";
    lines.push(`- ${prefix}${log.message}`);
  }
  if (lines.length < 3) {
    for (const job of failedJobs.slice(0, 3 - lines.length)) {
      const reason = cronFailureSummary(job);
      lines.push(`- 自动任务「${job.name}」：${reason}`);
    }
  }
  if (lines.length === 0 && apiErrors > 0) {
    lines.push(`- 近 7 天累计捕获 ${apiErrors} 次网站服务异常`);
  }
  return lines.join("\n");
}

type QuickCapability =
  | { id: "live_edit"; label: string; icon: typeof MousePointerClick; kind: "live_edit" }
  | { id: Exclude<SiteAgentActionKind, "custom">; label: string; icon: typeof Sparkles; kind: Exclude<SiteAgentActionKind, "custom"> };

const QUICK_CAPABILITIES: readonly QuickCapability[] = [
  { id: "live_edit", label: "点选页面修改", icon: MousePointerClick, kind: "live_edit" },
  { id: "polish_ui", label: "优化排版与手机端", icon: Smartphone, kind: "polish_ui" },
  { id: "add_form_db", label: "加表单与数据收集", icon: FileSpreadsheet, kind: "add_form_db" },
  { id: "add_visitor_sso", label: "开启访客登录", icon: KeyRound, kind: "add_visitor_sso" },
  { id: "add_visitor_ai", label: "加内置 AI 助手", icon: Bot, kind: "add_visitor_ai" },
  { id: "add_cron", label: "添加自动定时更新", icon: Clock, kind: "add_cron" },
];

export type SiteOverviewTabProps = {
  auth: AuthSession;
  site: SiteItem;
  baseDomain: string;
  canEdit: boolean;
  readOnly?: boolean;
  onAskAgent: (prompt: string) => void;
  onOpenLiveEdit: () => void;
  onNavigateTab: (tab: "data" | "analytics" | "share" | "settings") => void;
  onSiteUpdated?: (site: SiteItem) => void;
  onHasDbTablesChange?: (hasTables: boolean) => void;
};

export function SiteOverviewTab({
  auth,
  site,
  baseDomain,
  canEdit,
  readOnly = false,
  onAskAgent,
  onOpenLiveEdit,
  onNavigateTab,
  onSiteUpdated,
  onHasDbTablesChange,
}: SiteOverviewTabProps) {
  const toast = useToast();
  const slugRef = useRef(site.slug);
  slugRef.current = site.slug;
  const onHasDbTablesChangeRef = useRef(onHasDbTablesChange);
  onHasDbTablesChangeRef.current = onHasDbTablesChange;
  const tableReqGenRef = useRef(0);

  const [promptText, setPromptText] = useState("");
  const [statusLoading, setStatusLoading] = useState(true);
  const [analytics, setAnalytics] = useState<SiteAnalyticsData | null>(null);
  const [db, setDb] = useState<SiteDbInspectData | null>(null);
  const [selectedTable, setSelectedTable] = useState<string | undefined>(undefined);
  const [tableLoading, setTableLoading] = useState(false);
  const [tableFilter, setTableFilter] = useState("");
  const [downloadingBackup, setDownloadingBackup] = useState(false);
  const [cronJobs, setCronJobs] = useState<SiteCronJobItem[]>([]);
  const [togglingJobId, setTogglingJobId] = useState<string | null>(null);
  const [runningJobId, setRunningJobId] = useState<string | null>(null);
  const [errorLogs, setErrorLogs] = useState<SiteRuntimeLogEntry[]>([]);

  useEffect(() => {
    let alive = true;
    const reqSlug = site.slug;
    tableReqGenRef.current += 1;
    setStatusLoading(true);
    setTableLoading(false);
    setAnalytics(null);
    setDb(null);
    setSelectedTable(undefined);
    setTableFilter("");
    setCronJobs([]);
    setErrorLogs([]);
    setTogglingJobId(null);
    setRunningJobId(null);
    setDownloadingBackup(false);

    const analyticsPromise = sitesApi
      .getSiteAnalytics(auth, reqSlug, 7)
      .then((res) => res.analytics)
      .catch(() => null);

    const dbPromise = site.hasServerApi
      ? sitesApi
          .getSiteDbInspect(auth, reqSlug, { limit: 50 })
          .then((res) => res.db)
          .catch(() => null)
      : Promise.resolve(null);

    const cronPromise = site.hasServerApi
      ? sitesApi
          .listSiteCronJobs(auth, reqSlug)
          .then((res) => res.jobs)
          .catch(() => [])
      : Promise.resolve([]);

    const logsPromise = site.hasServerApi
      ? sitesApi
          .getSiteLogs(auth, reqSlug, { level: "error", limit: 5 })
          .then((res) => res.logs)
          .catch(() => [])
      : Promise.resolve([]);

    void Promise.all([analyticsPromise, dbPromise, cronPromise, logsPromise]).then(
      ([nextAnalytics, nextDb, nextJobs, nextLogs]) => {
        if (!alive || slugRef.current !== reqSlug) return;
        setAnalytics(nextAnalytics);
        setDb(nextDb);
        setSelectedTable(nextDb?.selectedTable ?? nextDb?.tables[0]?.name);
        setCronJobs(nextJobs);
        setErrorLogs(nextLogs);
        setStatusLoading(false);
        onHasDbTablesChangeRef.current?.(Boolean(nextDb && nextDb.tables.length > 0));
      },
    );

    return () => {
      alive = false;
    };
  }, [auth, site.hasServerApi, site.slug]);

  const handleSubmitPrompt = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = promptText.trim();
    if (!trimmed || !canEdit || readOnly) return;
    onAskAgent(buildSiteAgentPrompt(site, "custom", { userText: trimmed, baseDomain }));
    setPromptText("");
  };

  const handleSelectTable = useCallback(
    async (tableName: string) => {
      if (tableName === (selectedTable ?? db?.selectedTable)) return;
      const reqSlug = site.slug;
      const reqGen = ++tableReqGenRef.current;
      const prevTable = selectedTable ?? db?.selectedTable ?? undefined;
      setSelectedTable(tableName);
      setTableFilter("");
      setTableLoading(true);
      try {
        const res = await sitesApi.getSiteDbInspect(auth, reqSlug, { table: tableName, limit: 50 });
        if (slugRef.current !== reqSlug || tableReqGenRef.current !== reqGen) return;
        setDb(res.db);
      } catch (e) {
        if (slugRef.current !== reqSlug || tableReqGenRef.current !== reqGen) return;
        setSelectedTable(prevTable);
        toast(apiErrorMessage(e, "加载数据表失败", "toast"), "error");
      } finally {
        if (slugRef.current === reqSlug && tableReqGenRef.current === reqGen) {
          setTableLoading(false);
        }
      }
    },
    [auth, db?.selectedTable, selectedTable, site.slug, toast],
  );

  const activeTableName = selectedTable ?? db?.selectedTable ?? db?.tables[0]?.name ?? null;
  const totalRows = useMemo(
    () => (db?.tables ?? []).reduce((sum, tbl) => sum + tbl.rowCount, 0),
    [db?.tables],
  );
  const tableCount = db?.tables.length ?? 0;

  const filteredRows = useMemo(() => {
    const rows = db?.rows ?? [];
    const keyword = tableFilter.trim().toLowerCase();
    if (!keyword) return rows;
    const cols = db?.columns.map((c) => c.name) ?? [];
    return rows.filter((row) =>
      cols.some((col) => formatCellValue(row[col]).toLowerCase().includes(keyword)),
    );
  }, [db?.columns, db?.rows, tableFilter]);

  const keyedFilteredRows = useMemo(
    () =>
      filteredRows.map((row, idx) => ({
        rowKey: `${activeTableName ?? "tbl"}-row-${idx}`,
        row,
      })),
    [activeTableName, filteredRows],
  );

  const handleExportCsv = () => {
    if (!db || db.columns.length === 0) return;
    const colNames = db.columns.map((c) => c.name);
    const csv = buildSiteTableCsv(colNames, filteredRows);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const safeName = (activeTableName || "data").replace(/[^a-zA-Z0-9_-]/g, "_");
    triggerBrowserDownload(blob, `${site.slug}-${safeName}.csv`);
    toast(`已导出 ${filteredRows.length} 条记录`, "success");
  };

  const handleDbRestored = useCallback(async () => {
    const reqSlug = site.slug;
    const reqGen = ++tableReqGenRef.current;
    try {
      const res = await sitesApi.getSiteDbInspect(auth, reqSlug, { limit: 50 });
      if (slugRef.current !== reqSlug || tableReqGenRef.current !== reqGen) return;
      setDb(res.db);
      setSelectedTable(res.db.selectedTable ?? res.db.tables[0]?.name);
      onHasDbTablesChangeRef.current?.(res.db.tables.length > 0);
    } catch { /* ignore post-restore refresh failure */ }
  }, [auth, site.slug]);

  const handleDownloadBackup = async () => {
    if (!db?.hasDatabaseFile || downloadingBackup) return;
    const reqSlug = site.slug;
    setDownloadingBackup(true);
    try {
      const blob = await sitesApi.downloadSiteDbBackup(auth, reqSlug);
      if (slugRef.current !== reqSlug) return;
      triggerBrowserDownload(blob, `${reqSlug}-backup.sqlite`);
      toast("数据备份已开始下载", "success");
    } catch (e) {
      if (slugRef.current !== reqSlug) return;
      toast(apiErrorMessage(e, "下载数据备份失败", "toast"), "error");
    } finally {
      if (slugRef.current === reqSlug) setDownloadingBackup(false);
    }
  };

  const handleToggleCronJob = async (job: SiteCronJobItem, enabled: boolean) => {
    if (!canEdit || readOnly || togglingJobId) return;
    const reqSlug = site.slug;
    setTogglingJobId(job.id);
    try {
      const res = await sitesApi.upsertSiteCronJob(auth, reqSlug, {
        id: job.id,
        name: job.name,
        cronExpr: job.cronExpr,
        path: job.path,
        enabled,
      });
      if (slugRef.current !== reqSlug) return;
      setCronJobs(res.jobs);
      toast(enabled ? `已开启「${job.name}」` : `已暂停「${job.name}」`, "success");
    } catch (e) {
      if (slugRef.current !== reqSlug) return;
      toast(apiErrorMessage(e, "更新自动任务状态失败", "toast"), "error");
    } finally {
      if (slugRef.current === reqSlug) setTogglingJobId(null);
    }
  };

  const handleRunCronJob = async (job: SiteCronJobItem) => {
    if (!canEdit || readOnly || runningJobId) return;
    const reqSlug = site.slug;
    setRunningJobId(job.id);
    try {
      const res = await sitesApi.runSiteCronJob(auth, reqSlug, job.id);
      if (slugRef.current !== reqSlug) return;
      setCronJobs((cur) => cur.map((item) => (item.id === job.id ? res.job : item)));
      if (res.run.status >= 200 && res.run.status < 400) {
        toast(`「${job.name}」已运行完成`, "success");
      } else {
        toast(`「${job.name}」运行返回异常，可让 AI 帮你排查`, "error");
      }
    } catch (e) {
      if (slugRef.current !== reqSlug) return;
      toast(apiErrorMessage(e, "立即运行失败", "toast"), "error");
    } finally {
      if (slugRef.current === reqSlug) setRunningJobId(null);
    }
  };

  const recentErrors = useMemo(
    () =>
      errorLogs.filter(
        (log) => log.level === "error" || (typeof log.status === "number" && log.status >= 500),
      ),
    [errorLogs],
  );
  const failedCronJobs = useMemo(
    () => cronJobs.filter((job) => job.enabled && isCronJobFailed(job)),
    [cronJobs],
  );
  const apiErrors = analytics?.totals.apiErrors ?? 0;
  const issueCount =
    recentErrors.length > 0
      ? recentErrors.length
      : apiErrors > 0
        ? apiErrors
        : failedCronJobs.length;
  const errorSummary = useMemo(
    () => buildErrorSummary(recentErrors, failedCronJobs, apiErrors),
    [apiErrors, failedCronJobs, recentErrors],
  );

  const uniqueVisitors = analytics?.totals.uniqueVisitors ?? 0;
  const pageViews = analytics?.totals.pageViews ?? 0;
  const collaboratorCount = site.collaboratorCount ?? 0;

  return (
    <div className="space-y-5" data-testid="site-overview-tab">
      {/* ① 告诉 AI 你想怎么改这个网站 — Agent-First 指令舱 */}
      {canEdit && (
        <section
          aria-label="告诉 AI 修改网站"
          className="oc-surface-card rounded-2xl p-4 sm:p-5"
        >
          <div className="mb-3 flex items-center gap-2">
            <span className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
              <Sparkles size={14} aria-hidden="true" />
            </span>
            <h2 className="text-section font-semibold tracking-tight text-fg">
              告诉 AI 你想怎么改这个网站
            </h2>
          </div>

          <form onSubmit={handleSubmitPrompt}>
            <div className="flex items-center gap-2 rounded-2xl border border-border bg-bg/70 p-1.5 pl-3.5 transition-colors focus-within:border-border-strong focus-within:bg-surface focus-within:ring-2 focus-within:ring-ring/25">
              <input
                type="text"
                value={promptText}
                disabled={readOnly}
                onChange={(e) => setPromptText(e.target.value)}
                aria-label="描述你想修改的内容或新增的功能"
                placeholder="描述你想修改的内容或新功能…"
                className="min-w-0 flex-1 bg-transparent py-1.5 text-base text-fg outline-none placeholder:text-faint md:text-sm"
              />
              <Button
                type="submit"
                variant="primary"
                size="sm"
                shape="pill"
                disabled={readOnly || !promptText.trim()}
                aria-label="发送修改指令"
                className="h-9 shrink-0 px-3.5"
              >
                <ArrowUp size={15} aria-hidden="true" />
                <span className="hidden sm:inline">发送</span>
              </Button>
            </div>
          </form>

          <div className="mt-3 flex flex-wrap gap-2" aria-label="快捷能力">
            {QUICK_CAPABILITIES.map((cap) => {
              const Icon = cap.icon;
              return (
                <button
                  key={cap.id}
                  type="button"
                  disabled={readOnly}
                  data-testid={`overview-quick-${cap.id}`}
                  onClick={() => {
                    if (cap.kind === "live_edit") {
                      onOpenLiveEdit();
                    } else {
                      onAskAgent(buildSiteAgentPrompt(site, cap.kind, { baseDomain }));
                    }
                  }}
                  className="oc-btn-tactile inline-flex items-center gap-1.5 rounded-full border border-border/80 bg-surface px-3 py-1.5 text-caption font-medium text-fg transition-colors hover:border-border-strong hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [@media(hover:none)]:min-h-10"
                >
                  <Icon size={13} className="shrink-0 text-muted" aria-hidden="true" />
                  <span>{cap.label}</span>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* ② 网站状态一览 — 3 格轻量化摘要条 */}
      <section aria-label="网站状态一览" className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {/* 卡 1：近 7 天访客 */}
        <button
          type="button"
          onClick={() => onNavigateTab("analytics")}
          className="oc-surface-card group flex flex-col justify-between gap-2 rounded-2xl p-4 text-left transition-colors hover:border-border-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <div className="flex items-center justify-between gap-2 text-caption font-medium text-muted">
            <span>近 7 天访客</span>
            <ChevronRight
              size={14}
              aria-hidden="true"
              className="text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-fg"
            />
          </div>
          {statusLoading ? (
            <Skeleton className="h-7 w-20 rounded-md" />
          ) : (
            <div>
              <p className="text-xl font-semibold tabular-nums tracking-tight text-fg">
                {uniqueVisitors.toLocaleString()}
              </p>
              <p className="mt-0.5 text-caption text-faint">
                {analytics ? `浏览 ${pageViews.toLocaleString()} 次` : "点击查看访问趋势"}
              </p>
            </div>
          )}
        </button>

        {/* 卡 2：运行状态 */}
        <div
          className={cn(
            "oc-surface-card flex flex-col justify-between gap-2 rounded-2xl p-4",
            !statusLoading &&
              site.visibility !== "disabled" &&
              issueCount > 0 &&
              "border-warning/40 bg-warning-soft/30",
          )}
        >
          <div className="flex items-center justify-between gap-2 text-caption font-medium text-muted">
            <span>运行状态</span>
          </div>
          {statusLoading ? (
            <Skeleton className="h-7 w-28 rounded-md" />
          ) : site.visibility === "disabled" ? (
            <div>
              <div className="flex items-center gap-2 text-body font-semibold text-fg">
                <StatusPill tone="idle" variant="dot" decorative />
                <span>已暂停访问</span>
              </div>
              <p className="mt-0.5 text-caption text-faint">可在设置中随时恢复公开</p>
            </div>
          ) : issueCount > 0 ? (
            <div className="space-y-2">
              <div className="flex items-center gap-2 text-body font-semibold text-fg">
                <StatusPill tone="attention" variant="dot" decorative />
                <span>发现 {issueCount} 条运行异常</span>
              </div>
              {canEdit && (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={readOnly}
                  onClick={() =>
                    onAskAgent(
                      buildSiteAgentPrompt(site, "fix_errors", {
                        errorSummary,
                        baseDomain,
                      }),
                    )
                  }
                  className="h-7 px-2.5 text-caption"
                >
                  <Wrench size={12} aria-hidden="true" />
                  让 AI 一键排查修复
                </Button>
              )}
            </div>
          ) : (
            <div>
              <div className="flex items-center gap-2 text-body font-semibold text-fg">
                <StatusPill tone="done" variant="dot" decorative />
                <span>运行正常</span>
              </div>
              <p className="mt-0.5 text-caption text-faint">近 7 天未发现运行异常</p>
            </div>
          )}
        </div>

        {/* 卡 3：数据与自动化 / 访问与协作 */}
        {tableCount > 0 || site.hasServerApi ? (
          <button
            type="button"
            data-testid="overview-data-shortcut-card"
            onClick={() => onNavigateTab("data")}
            className="oc-surface-card group flex flex-col justify-between gap-2 rounded-2xl p-4 text-left transition-colors hover:border-border-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <div className="flex items-center justify-between gap-2 text-caption font-medium text-muted">
              <span>查看收集的数据</span>
              <ChevronRight
                size={14}
                aria-hidden="true"
                className="text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-fg"
              />
            </div>
            <div>
              <p className="text-body font-semibold tabular-nums text-fg">
                {tableCount > 0
                  ? `已收集 ${totalRows.toLocaleString()} 条数据（${tableCount} 张表）`
                  : "已启用数据存储"}
              </p>
              <p className="mt-0.5 text-caption text-faint">
                {cronJobs.length > 0
                  ? `另有 ${cronJobs.length} 个自动更新任务 · 点击直达数据表`
                  : tableCount > 0
                    ? "点击一键查看、筛选与导出数据"
                    : "访客提交表单或写入记录后可在此查看"}
              </p>
            </div>
          </button>
        ) : (
          <button
            type="button"
            onClick={() => onNavigateTab(collaboratorCount > 0 ? "share" : "settings")}
            className="oc-surface-card group flex flex-col justify-between gap-2 rounded-2xl p-4 text-left transition-colors hover:border-border-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <div className="flex items-center justify-between gap-2 text-caption font-medium text-muted">
              <span>访问与协作</span>
              <ChevronRight
                size={14}
                aria-hidden="true"
                className="text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-fg"
              />
            </div>
            <div>
              <div className="flex items-center gap-1.5 text-body font-semibold text-fg">
                <Globe size={14} className="shrink-0 text-muted" aria-hidden="true" />
                <span>{sharingLabel(site.visibility)}</span>
              </div>
              <p className="mt-0.5 text-caption text-faint">
                {collaboratorCount > 0
                  ? `${collaboratorCount} 位协作者共同维护`
                  : "点击管理访问权限或邀请协作者"}
              </p>
            </div>
          </button>
        )}
      </section>

      {/* ③ 网站收集的数据 — 极简可视化表格面板（仅存在数据表时展示，零 SQL 术语） */}
      {db && db.tables.length > 0 && (
        <section
          id="site-overview-data"
          data-testid="site-overview-data-panel"
          aria-label="网站收集的数据"
          className="oc-surface-card overflow-hidden rounded-2xl"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/70 px-4 py-3.5 sm:px-5">
            <div className="flex min-w-0 items-center gap-2">
              <Database size={16} className="shrink-0 text-muted" aria-hidden="true" />
              <h3 className="text-section font-semibold tracking-tight text-fg">
                网站收集的数据
              </h3>
              <span className="rounded-full bg-hover px-2 py-0.5 text-caption tabular-nums text-muted">
                {totalRows.toLocaleString()} 条
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={tableLoading || db.columns.length === 0}
                onClick={handleExportCsv}
              >
                <FileSpreadsheet size={13} aria-hidden="true" />
                导出 CSV
              </Button>
              <Button
                type="button" variant="secondary" size="sm"
                disabled={!db.hasDatabaseFile || downloadingBackup} loading={downloadingBackup}
                onClick={() => void handleDownloadBackup()}
              >
                <Download size={13} aria-hidden="true" />
                下载备份
              </Button>
              {canEdit && (
                <SiteDbRestoreControl
                  auth={auth} slug={site.slug} disabled={readOnly || downloadingBackup}
                  onRestored={handleDbRestored}
                />
              )}
              {canEdit && (
                <Button
                  type="button"
                  variant="subtle"
                  size="sm"
                  disabled={readOnly}
                  onClick={() =>
                    onAskAgent(
                      buildSiteAgentPrompt(site, "analyze_data", {
                        tableName: activeTableName ?? undefined,
                        baseDomain,
                      }),
                    )
                  }
                >
                  <Sparkles size={13} aria-hidden="true" />
                  让 AI 分析数据
                </Button>
              )}
            </div>
          </div>

          <div className="flex flex-col gap-3 border-b border-border/60 bg-bg/40 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5">
            <fieldset
              className="m-0 flex flex-wrap items-center gap-1.5 border-0 p-0"
              aria-label="数据表切换"
            >
              {db.tables.map((tbl) => {
                const active = activeTableName === tbl.name;
                return (
                  <button
                    key={tbl.name}
                    type="button"
                    aria-pressed={active}
                    onClick={() => void handleSelectTable(tbl.name)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-caption font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      active
                        ? "bg-primary text-primary-fg"
                        : "border border-border/80 bg-surface text-muted hover:border-border-strong hover:text-fg",
                    )}
                  >
                    <span>{tbl.name}</span>
                    <span
                      className={cn(
                        "text-micro tabular-nums",
                        active ? "opacity-80" : "text-faint",
                      )}
                    >
                      {tbl.rowCount}
                    </span>
                  </button>
                );
              })}
            </fieldset>

            <div className="relative w-full sm:w-56">
              <Search
                size={13}
                aria-hidden="true"
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint"
              />
              <input
                type="search"
                value={tableFilter}
                onChange={(e) => setTableFilter(e.target.value)}
                aria-label="筛选当前表记录"
                placeholder="筛选当前表记录…"
                className="oc-field-control h-8 w-full rounded-lg border border-border-control/30 pl-8 pr-7 text-base text-fg outline-none placeholder:text-fg/40 placeholder:text-sm focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20 md:text-xs"
              />
              {tableFilter && (
                <button
                  type="button"
                  aria-label="清空筛选"
                  onClick={() => setTableFilter("")}
                  className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-faint hover:bg-hover hover:text-fg"
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>

          <div className="overflow-x-auto">
            {tableLoading ? (
              <div className="p-5">
                <Skeleton className="h-32 w-full rounded-lg" />
              </div>
            ) : db.columns.length === 0 ? (
              <p className="px-5 py-8 text-center text-body text-muted">当前数据表暂无字段</p>
            ) : filteredRows.length === 0 ? (
              <p className="px-5 py-8 text-center text-body text-muted">
                {tableFilter.trim()
                  ? `未找到包含「${tableFilter.trim()}」的记录`
                  : "当前数据表还没有收集到记录"}
              </p>
            ) : (
              <table className="min-w-full border-collapse text-left text-body">
                <thead>
                  <tr className="border-b border-border/70 bg-bg/50 text-caption font-medium text-muted">
                    {db.columns.map((col) => (
                      <th key={col.name} className="whitespace-nowrap px-4 py-2.5 font-medium">
                        {col.name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/60">
                  {keyedFilteredRows.map(({ rowKey, row }) => (
                    <tr
                      key={rowKey}
                      className="align-top transition-colors hover:bg-hover/40"
                    >
                      {db.columns.map((col) => {
                        const raw = row[col.name];
                        const isEmpty = raw === null || raw === undefined || raw === "";
                        const display = formatCellValue(raw);
                        return (
                          <td
                            key={col.name}
                            title={isEmpty ? undefined : display}
                            className={cn(
                              "max-w-[240px] truncate whitespace-nowrap px-4 py-2.5 text-caption",
                              isEmpty ? "text-faint" : "text-fg",
                            )}
                          >
                            {display}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-bg/30 px-4 py-2 text-caption text-faint sm:px-5">
            <span>
              当前显示 {filteredRows.length} / {db.rows.length} 条
              {db.truncated ? "（仅预览最近记录）" : ""}
            </span>
            <button
              type="button"
              onClick={() => onNavigateTab("data")}
              className="inline-flex items-center gap-1 font-medium text-accent transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span>前往「数据」页管理全部记录与备份</span>
              <ChevronRight size={13} aria-hidden="true" />
            </button>
          </div>
        </section>
      )}

      {/* ④ 自动更新任务 — 极简自然语言列表（仅存在任务时展示，零路径/零 Cron 表达式暴露） */}
      {cronJobs.length > 0 && (
        <SiteOverviewCronSection
          site={site}
          baseDomain={baseDomain}
          cronJobs={cronJobs}
          canEdit={canEdit}
          readOnly={readOnly}
          togglingJobId={togglingJobId}
          runningJobId={runningJobId}
          onAskAgent={onAskAgent}
          onToggleCronJob={handleToggleCronJob}
          onRunCronJob={handleRunCronJob}
        />
      )}

      {/* ⑤ 发布记录与版本回滚 */}
      <SiteDeploymentsSection
        auth={auth}
        site={site}
        canEdit={canEdit}
        readOnly={readOnly}
        onSiteUpdated={onSiteUpdated}
      />
    </div>
  );
}

function SiteOverviewCronSection({
  site,
  baseDomain,
  cronJobs,
  canEdit,
  readOnly,
  togglingJobId,
  runningJobId,
  onAskAgent,
  onToggleCronJob,
  onRunCronJob,
}: {
  site: SiteItem;
  baseDomain?: string;
  cronJobs: SiteCronJobItem[];
  canEdit: boolean;
  readOnly: boolean;
  togglingJobId: string | null;
  runningJobId: string | null;
  onAskAgent: (prompt: string) => void;
  onToggleCronJob: (job: SiteCronJobItem, checked: boolean) => Promise<void>;
  onRunCronJob: (job: SiteCronJobItem) => Promise<void>;
}) {
  return (
    <section
      data-testid="site-overview-cron-panel"
      aria-label="自动更新任务"
      className="oc-surface-card overflow-hidden rounded-2xl"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/70 px-4 py-3.5 sm:px-5">
        <div className="flex items-center gap-2">
          <Clock size={16} className="shrink-0 text-muted" aria-hidden="true" />
          <h3 className="text-section font-semibold tracking-tight text-fg">自动更新任务</h3>
          <span className="rounded-full bg-hover px-2 py-0.5 text-caption tabular-nums text-muted">
            {cronJobs.length}
          </span>
        </div>
        {canEdit && (
          <Button
            type="button"
            variant="subtle"
            size="sm"
            disabled={readOnly}
            onClick={() => onAskAgent(buildSiteAgentPrompt(site, "manage_cron", { baseDomain }))}
          >
            <Sparkles size={13} aria-hidden="true" />
            让 AI 调整
          </Button>
        )}
      </div>
      <ul className="divide-y divide-border/60">
        {cronJobs.map((job) => (
          <SiteOverviewCronRow
            key={job.id}
            site={site}
            baseDomain={baseDomain}
            job={job}
            canEdit={canEdit}
            readOnly={readOnly}
            toggling={togglingJobId === job.id}
            running={runningJobId === job.id}
            onAskAgent={onAskAgent}
            onToggle={(checked) => void onToggleCronJob(job, checked)}
            onRun={() => void onRunCronJob(job)}
          />
        ))}
      </ul>
    </section>
  );
}

function SiteOverviewCronRow({
  site,
  baseDomain,
  job,
  canEdit,
  readOnly,
  toggling,
  running,
  onAskAgent,
  onToggle,
  onRun,
}: {
  site: SiteItem;
  baseDomain?: string;
  job: SiteCronJobItem;
  canEdit: boolean;
  readOnly: boolean;
  toggling: boolean;
  running: boolean;
  onAskAgent: (prompt: string) => void;
  onToggle: (checked: boolean) => void;
  onRun: () => void;
}) {
  const failed = isCronJobFailed(job);
  const tone = !job.enabled ? "idle" : failed ? "attention" : "done";
  return (
    <li className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill tone={tone} variant="dot" decorative />
          <span className="truncate text-body font-medium text-fg">{job.name}</span>
          <span className="rounded-full bg-hover px-2 py-0.5 text-caption text-muted">
            {humanizeScheduleForUser(job.cronExpr)}
          </span>
        </div>
        <p className="text-caption text-faint">
          {!job.lastRunAt ? (
            "尚未运行"
          ) : failed ? (
            <span className="text-warning">
              上次运行异常 · <TimeAgo value={job.lastRunAt} format="relative" />
            </span>
          ) : (
            <>
              上次运行正常 · <TimeAgo value={job.lastRunAt} format="relative" />
            </>
          )}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2.5 sm:shrink-0">
        {failed && canEdit && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={readOnly}
            onClick={() =>
              onAskAgent(
                buildSiteAgentPrompt(site, "fix_errors", {
                  errorSummary: `自动任务「${job.name}」上次运行异常：${cronFailureSummary(job)}`,
                  baseDomain,
                }),
              )
            }
          >
            <Wrench size={13} aria-hidden="true" />
            让 AI 修复
          </Button>
        )}
        <Switch
          aria-label={`启用自动任务 ${job.name}`}
          checked={job.enabled}
          disabled={!canEdit || readOnly || toggling}
          onCheckedChange={onToggle}
        />
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={!canEdit || readOnly || running}
          loading={running}
          onClick={onRun}
        >
          <Play size={12} aria-hidden="true" />
          立即运行
        </Button>
      </div>
    </li>
  );
}

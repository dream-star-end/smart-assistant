import { AlertTriangle, RefreshCw, Search, Sparkles, Terminal } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import {
  type SiteItem,
  type SiteRuntimeLogEntry,
  type SiteRuntimeLogLevel,
  sitesApi,
} from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  Input,
  SegmentedControl,
  Skeleton,
} from "../ui";
import { type SitePromptTarget, buildSiteAgentPrompt } from "./siteAgentPrompts";

function fallbackPromptTarget(slug: string, site?: SiteItem): SitePromptTarget {
  return (
    site ?? {
      title: slug,
      slug,
      url: "",
      customDomain: null,
      customDomainStatus: "none",
      sourceDir: null,
    }
  );
}

function formatLogTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}:${ss}`;
}

function isErrorEntry(entry: SiteRuntimeLogEntry): boolean {
  if (entry.level === "error" || entry.stream === "stderr") return true;
  if (entry.status !== undefined && entry.status >= 400) return true;
  return false;
}

function streamBadgeTone(
  entry: SiteRuntimeLogEntry,
): "danger" | "warning" | "info" | "neutral" {
  if (entry.level === "error" || entry.stream === "stderr") return "danger";
  if (entry.level === "warn") return "warning";
  if (entry.stream === "http") return "info";
  return "neutral";
}

function formatStreamLabel(stream: string): string {
  if (stream === "http") return "请求";
  if (stream === "stdout") return "输出";
  if (stream === "stderr") return "异常";
  return stream;
}

function statusBadgeTone(status: number): "success" | "warning" | "danger" {
  if (status >= 500) return "danger";
  if (status >= 400) return "warning";
  return "success";
}

function filterRuntimeLogs(
  logs: SiteRuntimeLogEntry[],
  levelFilter: SiteRuntimeLogLevel,
  keyword: string,
): SiteRuntimeLogEntry[] {
  const q = keyword.trim().toLowerCase();
  return logs.filter((entry) => {
    if (levelFilter === "error" && !isErrorEntry(entry)) return false;
    if (!q) return true;
    const haystack = [
      entry.message,
      entry.stream,
      formatStreamLabel(entry.stream),
      entry.level,
      entry.method ?? "",
      entry.path ?? "",
      entry.status !== undefined ? String(entry.status) : "",
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

type SiteLogsToolbarProps = {
  levelFilter: SiteRuntimeLogLevel;
  onLevelFilterChange: (level: SiteRuntimeLogLevel) => void;
  keyword: string;
  onKeywordChange: (value: string) => void;
  loading: boolean;
  onRefresh: () => void;
};

function SiteLogsToolbar({
  levelFilter,
  onLevelFilterChange,
  keyword,
  onKeywordChange,
  loading,
  onRefresh,
}: SiteLogsToolbarProps) {
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-section font-semibold text-fg">运行日志</h3>
          <p className="text-caption text-muted">
            查看网站最近的访问请求与异常记录（敏感信息已自动脱敏）
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl<SiteRuntimeLogLevel>
            aria-label="日志级别筛选"
            size="sm"
            value={levelFilter}
            onValueChange={onLevelFilterChange}
            options={[
              { value: "all", label: "全部记录" },
              { value: "error", label: "仅看错误" },
            ]}
          />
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

      <div className="relative">
        <Search
          size={15}
          className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-faint"
          aria-hidden="true"
        />
        <Input
          type="search"
          value={keyword}
          aria-label="搜索运行日志"
          placeholder="搜索页面路径、状态或日志内容…"
          className="pl-9"
          onChange={(e) => onKeywordChange(e.target.value)}
        />
      </div>
    </>
  );
}

function SiteLogEntryRow({ entry }: { entry: SiteRuntimeLogEntry }) {
  const hasHttpMeta = Boolean(entry.method || entry.path || entry.status !== undefined);
  return (
    <div className="flex flex-col gap-1.5 px-4 py-2.5 transition-colors hover:bg-hover/40 sm:flex-row sm:items-start sm:gap-3">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:w-44">
        <span className="font-mono text-caption tabular-nums text-faint">
          {formatLogTimestamp(entry.ts)}
        </span>
        <Badge tone={streamBadgeTone(entry)} size="sm">
          {formatStreamLabel(entry.stream)}
        </Badge>
      </div>

      <div className="min-w-0 flex-1 space-y-1">
        {hasHttpMeta && (
          <div className="flex flex-wrap items-center gap-1.5 font-mono text-caption">
            {entry.method && <span className="font-semibold text-fg">{entry.method}</span>}
            {entry.path && <span className="text-muted">{entry.path}</span>}
            {entry.status !== undefined && (
              <Badge tone={statusBadgeTone(entry.status)} size="sm" className="font-mono">
                {entry.status}
              </Badge>
            )}
            {entry.durationMs !== undefined && (
              <span className="tabular-nums text-faint">{entry.durationMs}ms</span>
            )}
          </div>
        )}
        <p className="break-all whitespace-pre-wrap font-mono text-caption leading-relaxed text-fg">
          {entry.message}
        </p>
      </div>
    </div>
  );
}

type SiteLogsListShellProps = {
  loading: boolean;
  logs: SiteRuntimeLogEntry[];
  filteredLogs: SiteRuntimeLogEntry[];
  levelFilter: SiteRuntimeLogLevel;
};

function SiteLogsListShell({
  loading,
  logs,
  filteredLogs,
  levelFilter,
}: SiteLogsListShellProps) {
  const emptyTitle =
    logs.length === 0
      ? "暂无运行记录"
      : levelFilter === "error"
        ? "当前没有异常记录"
        : "没有匹配的运行记录";
  const emptyHint =
    logs.length === 0
      ? "当访客访问网站接口、触发定时任务或产生运行输出时，最近记录会自动展示在这里。"
      : "尝试清空搜索关键词或切换为「全部记录」查看完整内容。";

  return (
    <div className="oc-surface-card overflow-hidden rounded-2xl">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-bg/50 px-4 py-3">
        <div className="flex items-center gap-2">
          <span className="oc-icon-badge oc-icon-badge-info size-6 rounded-md" aria-hidden="true">
            <Terminal size={13} strokeWidth={1.75} />
          </span>
          <span className="text-body font-medium text-fg">最近运行记录</span>
        </div>
        <Badge tone="neutral" size="sm">
          显示 {filteredLogs.length} / {logs.length} 条
        </Badge>
      </div>

      {loading && logs.length === 0 ? (
        <div className="bg-surface p-5">
          <Skeleton className="h-48 w-full rounded-lg" />
        </div>
      ) : filteredLogs.length === 0 ? (
        <div className="bg-surface py-10">
          <EmptyState icon={Terminal} title={emptyTitle} hint={emptyHint} />
        </div>
      ) : (
        <div className="max-h-[480px] divide-y divide-border/60 overflow-y-auto bg-surface">
          {filteredLogs.map((entry) => (
            <SiteLogEntryRow key={entry.id} entry={entry} />
          ))}
        </div>
      )}
    </div>
  );
}

export type SiteLogsTabProps = {
  auth: AuthSession;
  slug: string;
  site?: SiteItem;
  readOnly?: boolean;
  onAskAgent?: (prompt: string) => void;
  onEditSite?: (site: SiteItem) => void;
};

function formatErrorLogSummary(entries: SiteRuntimeLogEntry[]): string {
  return entries
    .slice(0, 3)
    .map((entry) => {
      const meta = [
        formatLogTimestamp(entry.ts),
        entry.method,
        entry.path,
        entry.status !== undefined ? `HTTP ${entry.status}` : null,
      ]
        .filter(Boolean)
        .join(" ");
      const msg = entry.message.trim().slice(0, 200);
      return `- [${meta}] ${msg}`;
    })
    .join("\n");
}

export function SiteLogsTab({
  auth,
  slug,
  site,
  readOnly = false,
  onAskAgent,
  onEditSite,
}: SiteLogsTabProps) {
  const isStaticSite = site !== undefined && site.hasServerApi === false;
  const [levelFilter, setLevelFilter] = useState<SiteRuntimeLogLevel>("all");
  const [keyword, setKeyword] = useState("");
  const [logs, setLogs] = useState<SiteRuntimeLogEntry[]>([]);
  const [loading, setLoading] = useState(!isStaticSite);
  const [err, setErr] = useState<string | null>(null);
  const slugRef = useRef(slug);
  slugRef.current = slug;
  const reqIdRef = useRef(0);

  useEffect(() => {
    slugRef.current = slug;
    setLogs([]);
    setErr(null);
    setKeyword("");
    setLevelFilter("all");
  }, [slug]);

  const loadLogs = useCallback(
    async (targetLevel: SiteRuntimeLogLevel) => {
      if (isStaticSite) {
        setLoading(false);
        return;
      }
      const reqSlug = slug;
      const reqId = ++reqIdRef.current;
      setLoading(true);
      setErr(null);
      try {
        const res = await sitesApi.getSiteLogs(auth, reqSlug, { limit: 200, level: targetLevel });
        if (slugRef.current !== reqSlug || reqIdRef.current !== reqId) return;
        setLogs(res.logs ?? []);
      } catch (e) {
        if (slugRef.current !== reqSlug || reqIdRef.current !== reqId) return;
        setErr(apiErrorMessage(e, "加载网站运行日志失败"));
      } finally {
        if (slugRef.current === reqSlug && reqIdRef.current === reqId) setLoading(false);
      }
    },
    [auth, isStaticSite, slug],
  );

  useEffect(() => {
    if (isStaticSite) {
      setLoading(false);
      return;
    }
    void loadLogs(levelFilter);
  }, [isStaticSite, loadLogs, levelFilter]);

  const filteredLogs = useMemo(
    () => filterRuntimeLogs(logs, levelFilter, keyword),
    [keyword, levelFilter, logs],
  );
  const errorLogs = useMemo(() => logs.filter(isErrorEntry), [logs]);

  const handleUpgradeToInteractive =
    !readOnly && (onAskAgent || (site && onEditSite))
      ? () => {
          if (onAskAgent) {
            onAskAgent(buildSiteAgentPrompt(fallbackPromptTarget(slug, site), "upgrade_interactive"));
          } else if (site && onEditSite) {
            onEditSite(site);
          }
        }
      : undefined;

  if (isStaticSite) {
    return (
      <div className="space-y-4" data-testid="site-logs-static-guide">
        <div>
          <h3 className="text-section font-semibold text-fg">运行日志</h3>
          <p className="text-caption text-muted">
            记录网站服务端接口请求与后台运行输出
          </p>
        </div>
        <div className="oc-surface-card rounded-2xl py-10">
          <EmptyState
            icon={Terminal}
            title="当前为静态展示站，暂未启用服务端接口"
            hint="静态展示站由边缘节点直接分发，无需服务端运行日志；如需查看访客浏览情况可前往「访问数据」。如果想增加表单收集、账号登录或后台接口，可以让 AI 帮你一键升级为互动应用。"
            action={
              handleUpgradeToInteractive ? (
                <Button
                  variant="primary"
                  size="sm"
                  className="rounded-full"
                  onClick={handleUpgradeToInteractive}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  让 AI 帮你升级为互动应用
                </Button>
              ) : undefined
            }
          />
        </div>
      </div>
    );
  }

  const handleTroubleshootErrors = () => {
    if (!onAskAgent || errorLogs.length === 0) return;
    const errorSummary = formatErrorLogSummary(errorLogs);
    onAskAgent(
      buildSiteAgentPrompt(fallbackPromptTarget(slug, site), "fix_errors", { errorSummary }),
    );
  };

  return (
    <div className="space-y-4">
      <SiteLogsToolbar
        levelFilter={levelFilter}
        onLevelFilterChange={setLevelFilter}
        keyword={keyword}
        onKeywordChange={setKeyword}
        loading={loading}
        onRefresh={() => void loadLogs(levelFilter)}
      />

      {err && (
        <Alert tone="danger">
          <div className="flex items-center justify-between gap-3">
            <span>{err}</span>
            <Button size="sm" variant="secondary" onClick={() => void loadLogs(levelFilter)}>
              重试
            </Button>
          </div>
        </Alert>
      )}

      {onAskAgent && errorLogs.length > 0 && (
        <div className="oc-callout oc-callout-warning flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <AlertTriangle size={16} className="shrink-0 text-warning" aria-hidden="true" />
            <p className="text-body text-fg">
              最近检测到 <span className="font-semibold tabular-nums">{errorLogs.length}</span>{" "}
              条异常记录，可直接让 AI 定位原因并修复。
            </p>
          </div>
          <Button
            type="button"
            variant="primary"
            size="sm"
            className="shrink-0 rounded-full"
            onClick={handleTroubleshootErrors}
          >
            <Sparkles size={14} aria-hidden="true" />
            让 AI 排查最近错误
          </Button>
        </div>
      )}

      <SiteLogsListShell
        loading={loading}
        logs={logs}
        filteredLogs={filteredLogs}
        levelFilter={levelFilter}
      />
    </div>
  );
}

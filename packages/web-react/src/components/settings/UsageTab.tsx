import { BarChart3, ChevronDown, History } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChartCard } from "../charts";
import { api, apiErrorMessage } from "../../lib/api";
import { useDeveloperMode } from "../../lib/developerMode";
import type { AuthSession, UsageReport, UsageReportWindow, UsageResponse, UsageSessionRow } from "../../lib/types";
import { cn, formatCompactCount, formatCredits, groupDigits } from "../../lib/utils";
import { agentDisplayName } from "../../lib/chat/agentNames";
import { Alert, Badge, Button, Progress, SegmentedControl, Skeleton, Spinner, Tabs } from "../ui";
import { AtelierIcon } from "../ui/AtelierIcons";
import { ModelFamilyIcon } from "../ui/ModelFamilyIcons";
import { REPORT_WINDOW_NOUN, shortTime } from "./labels";
import { StatTile } from "./StatTile";

import { appendSessionRows, extractDailyReportBuckets, groupSessionsByDay, sumBig, useUsageCharts } from "./useUsageCharts";
export { appendSessionRows, extractDailyReportBuckets, groupSessionsByDay, topModelsWithOther, type DailyReportBucket, type DailySessionGroup } from "./useUsageCharts";

const SESSIONS_PAGE = 20;

const WINDOWS: { value: UsageReportWindow; label: string }[] = [
  { value: "24h", label: "24 小时" },
  { value: "7d", label: "7 天" },
  { value: "30d", label: "30 天" },
];

export type UsageView = "overview" | "by-model" | "daily";

const VIEWS: { value: UsageView; label: string }[] = [
  { value: "overview", label: "用量概览" },
  { value: "by-model", label: "按模型" },
  { value: "daily", label: "按日明细" },
];


function UsageCumulativeCard({ data, hitPct }: { data: UsageResponse; hitPct: number | null }) {
  const s = data.summary;
  return (
    <div className="px-5 py-2 md:px-7">
      <section className="rounded-xl border border-border bg-surface p-4">
        <div className="mb-3 flex items-center gap-2">
          <AtelierIcon name="sparkles" size={14} className="text-success" />
          <div className="text-section font-semibold text-fg">累计 · 自开通以来</div>
        </div>
        <div className="flex items-center justify-between pb-1.5">
          <div className="min-w-0">
            <span className="text-meta text-muted">缓存命中率</span>
            <span className="ml-2 text-caption text-faint">重复上下文复用比例，越高越省积分</span>
          </div>
          <span className="font-mono text-meta font-semibold tabular-nums text-fg">
            {hitPct != null ? `${hitPct}%` : "—"}
          </span>
        </div>
        <Progress value={hitPct ?? 0} aria-label="缓存命中率" />
        <div className="mt-3 flex items-center justify-between">
          <span className="text-meta text-muted">缓存为你节省</span>
          <span className="font-mono text-section font-semibold tabular-nums text-success">
            {data.savings.savings_unavailable || data.savings.savings_credits == null
              ? "—"
              : `${formatCredits(data.savings.savings_credits)} 积分`}
            {data.savings.savings_is_estimate ? (
              <span className="ml-1 font-sans text-caption font-normal text-faint">（估算）</span>
            ) : null}
          </span>
        </div>
        {data.savings.savings_unavailable && (
          <p className="mt-1 text-caption text-faint">数据量较大，暂不显示估算值。</p>
        )}
        <div className="oc-surface-recessed mt-3.5 grid grid-cols-2 gap-3 rounded-xl px-3.5 py-2.5 text-meta">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted">累计请求</span>
            <span className="font-mono font-medium tabular-nums text-fg">{groupDigits(s.requests_total)}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted">累计实际扣费</span>
            <span className="font-mono font-medium tabular-nums text-fg">{formatCredits(s.debited_credits)}</span>
          </div>
        </div>
      </section>
    </div>
  );
}

/**
 * 用量与计费统计 Tab（Manus 2.0 极简底线 Tab：总览 | 按模型 | 按日明细）：
 *  - 顶部极简底线 Tab（纯黑选中态 + 2px 下划线，无厚重胶囊底）；
 *  - 新增「按日明细」视图，按 今天 / 昨天 / YYYY-MM-DD 分组渲染会话消耗流水；
 *  - 保留窗口统计图表、按模型明细、累计缓存节省与会话组队展开。
 */
export function UsageTab({
  auth,
  onOpenProjectSettings,
  requestedView,
}: {
  auth: AuthSession;
  /** @deprecated OCV5-1001 用量页默认全局统计，不再展示项目范围提示，保留可选类型兼容旧调用方。 */
  onOpenProjectSettings?: () => void;
  /** 由设置中心搜索直达触发的子视图切换请求。 */
  requestedView?: { view: UsageView; nonce: number } | null;
}) {
  void onOpenProjectSettings;
  const [data, setData] = useState<UsageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [sessions, setSessions] = useState<UsageSessionRow[]>([]);
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [usageReloadTick, setUsageReloadTick] = useState(0);
  const [usageView, setUsageView] = useState<UsageView>(requestedView?.view ?? "overview");
  const lastRequestedNonceRef = useRef<number | null>(requestedView?.nonce ?? null);
  const [expandedDelegates, setExpandedDelegates] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const [sessionTitles, setSessionTitles] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );

  const [window, setWindow] = useState<UsageReportWindow>("7d");
  const [report, setReport] = useState<UsageReport | null>(null);
  const [reportLoading, setReportLoading] = useState(true);
  const [reportErr, setReportErr] = useState<string | null>(null);
  const [reportReloadTick, setReportReloadTick] = useState(0);
  const [developerMode] = useDeveloperMode();
  const [techDetailsOpen, setTechDetailsOpen] = useState(false);
  const showTechDetails = developerMode || techDetailsOpen;

  useEffect(() => {
    if (!requestedView || requestedView.nonce === lastRequestedNonceRef.current) return;
    lastRequestedNonceRef.current = requestedView.nonce;
    setUsageView(requestedView.view);
  }, [requestedView]);

  const toggleDelegates = useCallback((sessionId: string) => {
    setExpandedDelegates((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr(null);
    api
      .getUsage(auth, { sessionsLimit: SESSIONS_PAGE })
      .then((u) => {
        if (!alive) return;
        setData(u);
        setSessions(appendSessionRows([], u.sessions.rows));
        setOffset(u.sessions.rows.length);
        setHasMore(u.sessions.has_more);
      })
      .catch((e) => {
        if (alive) setErr(apiErrorMessage(e, "加载用量统计失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, usageReloadTick]);

  useEffect(() => {
    let alive = true;
    setReportLoading(true);
    setReportErr(null);
    setReport(null);
    api
      .getMyUsageReport(auth, window)
      .then((r) => {
        if (alive) setReport(r);
      })
      .catch((e) => {
        if (alive) setReportErr(apiErrorMessage(e, "加载图表数据失败"));
      })
      .finally(() => {
        if (alive) setReportLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, window, reportReloadTick]);

  useEffect(() => {
    let alive = true;
    if (typeof api.listSessions !== "function") return;
    api
      .listSessions(auth)
      .then((list) => {
        if (!alive) return;
        const map = new Map<string, string>();
        for (const session of list) {
          map.set(session.id, session.title);
        }
        setSessionTitles(map);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [auth]);

  const loadMore = useCallback(async () => {
    if (!hasMore || loadingMore) return;
    setLoadingMore(true);
    try {
      const u = await api.getUsage(auth, {
        sessionsLimit: SESSIONS_PAGE,
        sessionsOffset: offset,
      });
      setSessions((prev) => appendSessionRows(prev, u.sessions.rows));
      setOffset((o) => o + u.sessions.rows.length);
      setHasMore(u.sessions.has_more);
    } catch (e) {
      setErr(apiErrorMessage(e, "加载更多失败"));
    } finally {
      setLoadingMore(false);
    }
  }, [auth, hasMore, loadingMore, offset]);

  const dailyGroups = useMemo(() => groupSessionsByDay(sessions), [sessions]);
  const dailyReport = useMemo(() => extractDailyReportBuckets(report, window), [report, window]);

  const {
    rs, trendLabels, creditTrendHasData, requestTrendHasData, creditRef, requestRef, modelRef, tokenRef,
    modelHasData, tokenHasData,
  } = useUsageCharts(report, window, !loading && !reportLoading && usageView === "overview");

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-16 text-body text-faint">
        <Spinner /> 加载用量统计…
      </div>
    );
  }
  if (err) {
    return (
      <div className="px-5 py-4 md:px-7">
        <Alert tone="danger" className="text-meta">
          {err}
        </Alert>
        <Button
          size="sm"
          variant="secondary"
          className="mt-2"
          onClick={() => setUsageReloadTick((tick) => tick + 1)}
        >
          重试
        </Button>
      </div>
    );
  }
  if (!data) return null;

  const hitPct = data.cache.hit_rate != null ? Math.round(data.cache.hit_rate * 1000) / 10 : null;

  return (
    <div className="flex flex-col">
      {/* 顶部 Manus 2.0 极简底线 Tab + 窗口控件（1440×900 弹窗紧凑排版，保证两张趋势图首屏完整可见） */}
      <div className="flex flex-col gap-2 px-5 pt-3 md:px-7">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2">
            <BarChart3 size={15} strokeWidth={1.75} className="text-muted" aria-hidden />
            <div className="text-section font-semibold text-fg">用量统计</div>
          </div>
        </div>

        {/* 极简底线 Tab（总览 | 按模型 | 按日明细）+ 右侧克制紧凑时间窗分段控件 */}
        <div className="flex flex-wrap items-end justify-between gap-2.5 border-b border-border">
          <Tabs
            variant="underline"
            size="md"
            bordered={false}
            aria-label="用量视图"
            value={usageView}
            onValueChange={(v) => setUsageView(v as UsageView)}
            items={VIEWS}
            className="-mb-px"
          />

          <div className="flex items-center gap-2 pb-1.5">
            {!developerMode && (
              <button
                type="button"
                data-testid="usage-tech-details-toggle"
                aria-expanded={techDetailsOpen}
                onClick={() => setTechDetailsOpen((prev) => !prev)}
                className="oc-mobile-target inline-flex h-7 items-center gap-1 rounded-md px-2 text-caption font-medium text-faint transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
              >
                <span>{techDetailsOpen ? "收起技术明细" : "查看技术明细"}</span>
                <ChevronDown
                  size={13}
                  strokeWidth={1.8}
                  aria-hidden
                  className={cn("transition-transform", techDetailsOpen && "rotate-180")}
                />
              </button>
            )}
            <SegmentedControl<UsageReportWindow>
              aria-label="统计窗口"
              size="sm"
              value={window}
              onValueChange={setWindow}
              options={WINDOWS}
              className="[@media(hover:none)]:[&_button]:min-w-11"
            />
          </div>
        </div>
      </div>

      {/* 按日明细视图：上方优先展示真实自然日聚合汇总，下方明确标注按会话最近活跃日分组 */}
      {usageView === "daily" ? (
        <div
          id="settings-usage-daily"
          className="scroll-mt-4 flex flex-col gap-5 px-5 py-4 md:px-7"
          data-testid="usage-daily-view"
        >
          <section
            className="rounded-xl border border-border bg-surface p-4"
            data-testid="usage-daily-summary"
          >
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3 className="text-section font-semibold text-fg">
                  {dailyReport.isCalendarDaily ? "每日用量汇总" : "分时段用量汇总"} · 近{" "}
                  {REPORT_WINDOW_NOUN[window]}
                </h3>
                {dailyReport.isCalendarDaily && (
                  <Badge tone="neutral" size="sm">
                    按天汇总
                  </Badge>
                )}
              </div>
              {dailyReport.rows.length > 0 && (
                <span className="text-caption tabular-nums text-faint">
                  共 {dailyReport.rows.length} {dailyReport.isCalendarDaily ? "天有消耗" : "个时段"}
                </span>
              )}
            </div>

            {reportLoading ? (
              <div className="space-y-2">
                {[0, 1, 2].map((i) => (
                  <Skeleton key={i} className="h-10 rounded-lg" />
                ))}
              </div>
            ) : reportErr ? (
              <div>
                <Alert tone="danger" className="text-meta">
                  {reportErr}
                </Alert>
                <Button
                  size="sm"
                  variant="secondary"
                  className="mt-2"
                  onClick={() => setReportReloadTick((t) => t + 1)}
                >
                  重试
                </Button>
              </div>
            ) : dailyReport.rows.length === 0 ? (
              <div className="oc-surface-recessed rounded-xl py-6 text-center text-meta text-faint">
                该时段暂无按日用量记录。
              </div>
            ) : (
              <ul className="divide-y divide-border/60">
                {dailyReport.rows.map((day) => (
                  <li
                    key={day.bucket}
                    data-testid={`daily-bucket-${day.bucket}`}
                    className="flex items-center justify-between gap-4 py-2.5"
                  >
                    <div className="min-w-0">
                      <div className="text-body font-medium text-fg">{day.label}</div>
                      <div className="text-caption tabular-nums text-faint">
                        {groupDigits(day.requests)} 次请求
                      </div>
                    </div>
                    <div className="shrink-0 text-right font-mono text-body font-semibold tabular-nums text-fg">
                      -{formatCredits(day.credits)}
                      <span className="ml-1 font-sans text-caption font-normal text-faint">积分</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section data-testid="usage-daily-sessions">
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-section font-semibold text-fg">
                按会话查看（最近活跃日）
              </h3>
              <span className="text-caption tabular-nums text-faint">
                已加载 {sessions.length} 条会话
              </span>
            </div>
            <p className="mb-3 text-caption leading-relaxed text-muted">
              以下按会话累计消耗归入其最近活跃日，便于定位高消耗会话；精准每日扣费以上方汇总为准。
            </p>

            {dailyGroups.length === 0 ? (
              <div className="oc-surface-recessed rounded-xl py-8 text-center text-meta text-faint">
                暂无会话用量记录{data.cutoff_started_at ? "" : "（功能上线后开始记录）"}。
              </div>
            ) : (
              <div className="flex flex-col gap-5">
                {dailyGroups.map((group) => (
                  <section key={group.dateKey} data-testid={`daily-group-${group.dateKey}`}>
                    <div className="flex items-center justify-between border-b border-border pb-2 text-caption">
                      <span className="font-medium text-muted">{group.label}</span>
                      <span className="font-mono tabular-nums text-faint">
                        会话合计 -{formatCredits(group.totalCredits)} 积分
                      </span>
                    </div>
                    <ul className="divide-y divide-border/50">
                      {group.rows.map((row) => {
                        const tok = sumBig(row.input_tokens, row.output_tokens);
                        const title = sessionTitles.get(row.session_id);
                        return (
                          <li
                            key={row.session_id}
                            className="flex items-center justify-between gap-4 py-3 transition-colors hover:bg-hover/40"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                {title ? (
                                  <span className="truncate text-body font-medium text-fg">
                                    {title}
                                  </span>
                                ) : showTechDetails ? (
                                  <span className="truncate font-mono text-meta text-fg">
                                    {row.session_id}
                                  </span>
                                ) : (
                                  <span className="truncate text-body font-medium text-fg">
                                    未命名对话
                                  </span>
                                )}
                                {showTechDetails && row.delegate_only && (
                                  <Badge tone="neutral" size="sm" className="shrink-0">
                                    组队
                                  </Badge>
                                )}
                              </div>
                              <div className="mt-0.5 text-caption tabular-nums text-faint">
                                {groupDigits(row.requests)} 次
                                {showTechDetails ? ` · ${formatCompactCount(tok)} token` : ""} ·{" "}
                                {shortTime(row.last_used_at)}
                              </div>
                            </div>
                            <div className="shrink-0 text-right font-mono text-body font-semibold tabular-nums text-fg">
                              -{formatCredits(row.billed_credits)}
                              <span className="ml-1 font-sans text-caption font-normal text-faint">
                                积分
                              </span>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ))}

                {hasMore && (
                  <div className="pt-1 text-center">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={loadMore}
                      disabled={loadingMore}
                    >
                      {loadingMore ? "加载中…" : "加载更多"}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      ) : (
        <>
          {reportLoading ? (
            <div className="px-5 py-3 md:px-7">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {[0, 1, 2, 3].map((i) => (
                  <Skeleton key={i} className="h-[58px] rounded-xl" />
                ))}
              </div>
              <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {[0, 1, 2, 3].map((i) => (
                  <Skeleton key={i} className="h-[196px] rounded-xl" />
                ))}
              </div>
            </div>
          ) : reportErr ? (
            <div className="px-5 py-3 md:px-7">
              <Alert tone="danger" className="text-meta">
                {reportErr}
              </Alert>
              <Button
                size="sm"
                variant="secondary"
                className="mt-2"
                onClick={() => setReportReloadTick((t) => t + 1)}
              >
                重试
              </Button>
            </div>
          ) : (
            report &&
            rs && (
              <>
                <div className="px-5 py-3 md:px-7">
                  <div className="pb-1.5 text-caption font-medium uppercase tracking-wide text-faint">
                    近 {REPORT_WINDOW_NOUN[window]}
                  </div>
                  <div className={cn("grid grid-cols-2 gap-2", showTechDetails && "sm:grid-cols-4")}>
                    <StatTile label="请求数" value={groupDigits(rs.requests)} />
                    <StatTile label="消耗积分" value={formatCredits(rs.credits)} unit="积分" accent />
                    {showTechDetails && (
                      <>
                        <StatTile label="输入 token" value={formatCompactCount(rs.input_tokens)} />
                        <StatTile label="输出 token" value={formatCompactCount(rs.output_tokens)} />
                      </>
                    )}
                  </div>
                </div>

                {usageView === "by-model" ? (
                  <div id="settings-usage-by-model" className="scroll-mt-4 px-5 pb-3 md:px-7">
                    {report.models.length === 0 ? (
                      <div className="oc-surface-recessed rounded-xl py-8 text-center text-meta text-faint">
                        该时段暂无模型用量。
                      </div>
                    ) : (
                      <div className="overflow-x-auto rounded-xl border border-border bg-surface">
                        <table className={cn("w-full text-left text-meta [&_tbody_tr]:transition-colors [&_tbody_tr:hover]:bg-hover/60", showTechDetails && "min-w-[40rem]")}>
                          <caption className="sr-only">
                            {`按模型用量，近 ${REPORT_WINDOW_NOUN[window]}`}
                          </caption>
                          <thead className="bg-bg/95 text-caption font-medium uppercase tracking-wide text-faint">
                            <tr>
                              <th className="px-3 py-2">模型</th>
                              <th className="px-3 py-2 text-right">请求</th>
                              {showTechDetails && (
                                <>
                                  <th className="px-3 py-2 text-right">输入</th>
                                  <th className="px-3 py-2 text-right">输出</th>
                                  <th className="px-3 py-2 text-right">缓存命中</th>
                                  <th className="px-3 py-2 text-right">缓存写入</th>
                                </>
                              )}
                              <th className="px-3 py-2 text-right">积分</th>
                            </tr>
                          </thead>
                          <tbody>
                            {report.models.map((model) => (
                              <tr key={model.model} className="border-t border-border">
                                <td className="px-3 py-2 font-mono text-fg">
                                  <span className="inline-flex items-center gap-2">
                                    <ModelFamilyIcon model={model.model} size={14} className="text-muted" />
                                    <span>{model.model}</span>
                                  </span>
                                </td>
                                <td className="px-3 py-2 text-right tabular-nums">{groupDigits(model.requests)}</td>
                                {showTechDetails && (
                                  <>
                                    <td className="px-3 py-2 text-right tabular-nums">{formatCompactCount(model.input_tokens)}</td>
                                    <td className="px-3 py-2 text-right tabular-nums">{formatCompactCount(model.output_tokens)}</td>
                                    <td className="px-3 py-2 text-right tabular-nums">{formatCompactCount(model.cache_read_tokens)}</td>
                                    <td className="px-3 py-2 text-right tabular-nums">{formatCompactCount(model.cache_write_tokens)}</td>
                                  </>
                                )}
                                <td className="px-3 py-2 text-right font-mono font-medium tabular-nums">{formatCredits(model.credits)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-2.5 px-5 pb-3 sm:grid-cols-2 md:px-7">
                    <ChartCard
                      title="积分消耗趋势"
                      height={164}
                      ariaLabel={`积分消耗趋势，近 ${REPORT_WINDOW_NOUN[window]}`}
                      dataTable={{
                        columns: ["时间", "消耗积分"],
                        rows: report.trend.map((point, index) => [
                          trendLabels[index],
                          `${formatCredits(point.credits)} 积分`,
                        ]),
                        emptyText: "该时段暂无积分消耗数据。",
                      }}
                    >
                      {creditTrendHasData ? (
                        <canvas ref={creditRef} />
                      ) : (
                        <div className="flex h-full items-center justify-center text-meta text-faint">
                          该时段暂无积分消耗数据。
                        </div>
                      )}
                    </ChartCard>
                    <ChartCard
                      title="请求次数"
                      height={164}
                      ariaLabel={`请求次数趋势，近 ${REPORT_WINDOW_NOUN[window]}`}
                      dataTable={{
                        columns: ["时间", "请求次数"],
                        rows: report.trend.map((point, index) => [
                          trendLabels[index],
                          groupDigits(point.requests),
                        ]),
                        emptyText: "该时段暂无请求数据。",
                      }}
                    >
                      {requestTrendHasData ? (
                        <canvas ref={requestRef} />
                      ) : (
                        <div className="flex h-full items-center justify-center text-meta text-faint">
                          该时段暂无请求数据。
                        </div>
                      )}
                    </ChartCard>
                    <ChartCard
                      title="按模型积分构成"
                      hint="消耗最高的 5 个模型，其余合并为「其他」"
                      height={188}
                      ariaLabel={`按模型积分构成，近 ${REPORT_WINDOW_NOUN[window]}`}
                      dataTable={{
                        columns: ["模型", "消耗积分"],
                        rows: report.models.map((model) => [
                          model.model,
                          `${formatCredits(model.credits)} 积分`,
                        ]),
                        emptyText: "该时段暂无模型用量。",
                      }}
                    >
                      {modelHasData ? (
                        <canvas ref={modelRef} />
                      ) : (
                        <div className="flex h-full items-center justify-center text-meta text-faint">
                          该时段暂无模型用量。
                        </div>
                      )}
                    </ChartCard>
                    {showTechDetails && (
                      <ChartCard
                        title="Token 构成"
                        height={188}
                        ariaLabel={`Token 构成，近 ${REPORT_WINDOW_NOUN[window]}`}
                        dataTable={{
                          columns: ["类型", "Token 数"],
                          rows: [
                            ["输入", groupDigits(rs.input_tokens)],
                            ["输出", groupDigits(rs.output_tokens)],
                            ["缓存命中", groupDigits(rs.cache_read_tokens)],
                            ["缓存写入", groupDigits(rs.cache_write_tokens)],
                          ],
                          emptyText: "该时段暂无用量数据。",
                        }}
                      >
                        {tokenHasData ? (
                          <canvas ref={tokenRef} />
                        ) : (
                          <div className="flex h-full items-center justify-center text-meta text-faint">
                            该时段暂无用量数据。
                          </div>
                        )}
                      </ChartCard>
                    )}
                  </div>
                )}
              </>
            )
          )}

          {/* 累计口径（全生命周期，独立于窗口） */}
          <UsageCumulativeCard data={data} hitPct={hitPct} />

          {/* 会话维度明细 */}
          <div className="px-5 py-3 pb-5 md:px-7">
            <section className="rounded-xl border border-border bg-surface p-4">
              <div className="mb-2.5 flex items-center justify-between gap-2.5">
                <div className="flex items-center gap-2">
                  <History size={15} strokeWidth={1.75} className="text-muted" aria-hidden />
                  <div className="text-section font-semibold text-fg">会话用量明细</div>
                </div>
                {sessions.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setUsageView("daily")}
                    className="inline-flex items-center rounded-md px-1.5 text-caption font-medium text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                  >
                    按日查看 →
                  </button>
                )}
              </div>
              {sessions.length === 0 ? (
                <div className="oc-surface-recessed rounded-xl py-5 text-center text-meta text-faint">
                  暂无会话用量记录{data.cutoff_started_at ? "" : "（功能上线后开始记录）"}。
                </div>
              ) : (
                <>
                  <ul className="flex flex-col divide-y divide-border/60">
                    {sessions.map((row) => {
                      const tok = sumBig(row.input_tokens, row.output_tokens);
                      const delegates = row.delegates ?? [];
                      const hasDelegate = delegates.length > 0;
                      const isOpen = hasDelegate && expandedDelegates.has(row.session_id);
                      const title = sessionTitles.get(row.session_id);
                      const hasTitle = Boolean(title);
                      return (
                        <li
                          key={row.session_id}
                          className="rounded-lg px-2 py-2.5 transition-colors hover:bg-hover/70"
                        >
                          <div className="flex items-center gap-3">
                            <span className="min-w-0 flex-1">
                              <span className="flex min-w-0 items-center gap-1.5">
                                {hasTitle ? (
                                  <span className="truncate text-body font-medium text-fg">{title}</span>
                                ) : showTechDetails ? (
                                  <span className="truncate font-mono text-meta text-fg">
                                    {row.session_id}
                                  </span>
                                ) : (
                                  <span className="truncate text-body font-medium text-fg">
                                    未命名对话
                                  </span>
                                )}
                                {showTechDetails && row.delegate_only ? (
                                  <Badge tone="neutral" size="sm" className="shrink-0">
                                    组队
                                  </Badge>
                                ) : null}
                              </span>
                              <span className="mt-0.5 block truncate text-caption tabular-nums text-faint">
                                {groupDigits(row.requests)} 次
                                {showTechDetails ? ` · ${formatCompactCount(tok)} token` : ""} ·{" "}
                                {shortTime(row.last_used_at)}
                                {showTechDetails && hasTitle ? (
                                  <>
                                    {" · "}
                                    <span className="font-mono">{row.session_id.slice(0, 12)}</span>
                                  </>
                                ) : null}
                              </span>
                            </span>
                            <span className="shrink-0 font-mono text-body font-semibold tabular-nums text-fg">
                              <span>{formatCredits(row.billed_credits)}</span>
                              <span className="ml-0.5 font-sans text-caption font-normal text-faint">积分</span>
                            </span>
                          </div>
                          {showTechDetails && hasDelegate && (
                            <button
                              type="button"
                              onClick={() => toggleDelegates(row.session_id)}
                              aria-expanded={isOpen}
                              className="oc-btn-tactile oc-badge-craft mt-1.5 inline-flex items-center gap-1 rounded-full bg-bg px-2.5 py-0.5 text-caption font-medium tabular-nums text-muted outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3"
                            >
                              含组队 {formatCredits(row.delegate_credits ?? "0")} 积分
                              <span
                                aria-hidden
                                className={cn("transition-transform", isOpen && "rotate-180")}
                              >
                                ▾
                              </span>
                            </button>
                          )}
                          {showTechDetails && isOpen && (
                            <ul className="mt-2 flex flex-col gap-1.5 border-l-2 border-accent/35 pl-3">
                              {delegates.map((d, i) => (
                                <li
                                  key={`${d.delegate_agent_id ?? "unknown"}:${d.model}:${i}`}
                                  className="flex items-center gap-2 text-caption"
                                >
                                  <span className="min-w-0 flex-1 truncate">
                                    <span className="font-medium text-fg">
                                      {agentDisplayName(d.delegate_agent_id) || "未知成员"}
                                    </span>
                                    <span className="text-faint">
                                      {" "}
                                      · {d.model} · {groupDigits(d.requests)} 次
                                    </span>
                                  </span>
                                  <span className="shrink-0 font-mono tabular-nums text-muted">
                                    <span>{formatCredits(d.billed_credits)}</span>
                                    <span className="ml-0.5 font-sans text-caption text-faint">积分</span>
                                  </span>
                                </li>
                              ))}
                            </ul>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                  {hasMore && (
                    <div className="pt-3 text-center">
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={loadMore}
                        disabled={loadingMore}
                      >
                        {loadingMore ? "加载中…" : "加载更多"}
                      </Button>
                    </div>
                  )}
                  {showTechDetails && /[1-9]/.test(data.legacy_unattributed.requests) && (
                    <p className="mt-2.5 text-caption text-faint">
                      另有 {groupDigits(data.legacy_unattributed.requests)} 次早期请求未归属到具体会话。
                    </p>
                  )}
                </>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}

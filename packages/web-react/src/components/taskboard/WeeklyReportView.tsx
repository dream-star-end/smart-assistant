import {
  AlertOctagon,
  AlertTriangle,
  ArrowRightLeft,
  CalendarRange,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Coins,
  PlusCircle,
  RefreshCw,
  Timer,
  XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from "react";
import { AuthEpochStaleError } from "../../lib/api";
import {
  type Project,
  TICKET_STATUS_LABEL,
  type TicketStatus,
  type WeeklyReport,
  formatDurationMs,
  taskboardApi,
  taskboardErrorMessage,
} from "../../lib/taskboard";
import { humanizeTicketStatus } from "./fourColumnModel";
import { blockedReasonText, runNotice, wasStopped } from "./runNotices";
import type { AuthSession } from "../../lib/types";
import {
  Badge,
  Button,
  Card,
  DescriptionList,
  DescriptionRow,
  EmptyState,
  ListSkeleton,
  Select,
  StatCard,
  TimeAgo,
} from "../ui";
import { CostCoverageBlock } from "./CostCoverageBlock";
import {
  addDaysYmd,
  buildQuickRangePresets,
  buildReportProjectOptions,
  getLocalTimeZone,
  ymdInZone,
} from "./CostStatsView";

function statusLabel(raw: string): string {
  if ((raw as TicketStatus) in TICKET_STATUS_LABEL) {
    return humanizeTicketStatus(raw as TicketStatus);
  }
  return raw || "空";
}

function WeeklyBlockedSection({
  blocked,
  onOpenTicket,
}: {
  blocked: WeeklyReport["blocked"];
  onOpenTicket?: (identifier: string) => void;
}) {
  return (
    <Card padding="md" className="flex flex-col gap-2.5" data-testid="weekly-blocked">
      <div className="flex items-center gap-2">
        <AlertOctagon size={15} strokeWidth={1.75} className="shrink-0 text-faint" aria-hidden />
        <h3 className="text-section font-semibold tracking-tight text-fg">暂缓中任务</h3>
        {blocked.length > 0 && (
          <Badge tone="warning" size="sm" className="ml-auto tabular-nums">
            {blocked.length}
          </Badge>
        )}
      </div>
      {blocked.length === 0 ? (
        <p className="text-caption text-muted">当前没有暂缓中的任务。</p>
      ) : (
        <div className="flex flex-col gap-2">
          {blocked.map((item) =>
            onOpenTicket ? (
              <button
                key={item.identifier}
                type="button"
                data-testid={`weekly-blocked-item-${item.identifier}`}
                onClick={() => onOpenTicket(item.identifier)}
                className="oc-callout oc-callout-warning group flex w-full flex-col gap-1 rounded-xl px-3.5 py-2.5 text-left transition-colors hover:brightness-[0.98] outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
              >
                <div className="flex w-full flex-wrap items-center gap-1.5 text-body font-medium text-fg">
                  <span className="inline-flex items-center rounded-md bg-hover px-1.5 py-0.5 font-mono text-caption text-muted tabular-nums">
                    {item.identifier}
                  </span>
                  <span className="min-w-0 flex-1 truncate group-hover:text-accent">
                    {item.title}
                  </span>
                  <ChevronRight
                    size={14}
                    aria-hidden="true"
                    className="ml-auto shrink-0 text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-accent"
                  />
                </div>
                {item.blockedReason && (
                  <p className="text-caption text-muted">{blockedReasonText(item.blockedReason)}</p>
                )}
              </button>
            ) : (
              <div
                key={item.identifier}
                className="oc-callout oc-callout-warning flex flex-col gap-1 rounded-xl px-3.5 py-2.5"
              >
                <p className="flex flex-wrap items-center gap-1.5 text-body font-medium text-fg">
                  <span className="inline-flex items-center rounded-md bg-hover px-1.5 py-0.5 font-mono text-caption text-muted tabular-nums">
                    {item.identifier}
                  </span>
                  <span>{item.title}</span>
                </p>
                {item.blockedReason && (
                  <p className="text-caption text-muted">{blockedReasonText(item.blockedReason)}</p>
                )}
              </div>
            ),
          )}
        </div>
      )}
    </Card>
  );
}

function WeeklyFailedRunsSection({
  failedRuns,
  hasStops,
  onOpenTicket,
}: {
  failedRuns: WeeklyReport["failedRuns"];
  hasStops: boolean;
  onOpenTicket?: (identifier: string) => void;
}) {
  return (
    <Card padding="md" className="flex flex-col gap-2.5" data-testid="weekly-failed-runs">
      <div className="flex items-center gap-2">
        <AlertTriangle size={15} strokeWidth={1.75} className="shrink-0 text-faint" aria-hidden />
        <h3 className="text-section font-semibold tracking-tight text-fg">
          {hasStops ? "未完成的执行" : "失败的执行"}
        </h3>
        {failedRuns.length > 0 && (
          <Badge tone={hasStops ? "neutral" : "danger"} size="sm" className="ml-auto tabular-nums">
            {failedRuns.length}
          </Badge>
        )}
      </div>
      {failedRuns.length === 0 ? (
        <p className="text-caption text-muted">本周没有失败或超时的执行。</p>
      ) : (
        <div className="flex flex-col gap-2">
          {failedRuns.map((run) => {
            const stopped = wasStopped(run.error);
            const cardClass = stopped
              ? "oc-surface-recessed flex w-full flex-col gap-1 rounded-xl px-3.5 py-2.5"
              : "oc-callout oc-callout-danger flex w-full flex-col gap-1 rounded-xl px-3.5 py-2.5";
            const inner = (
              <>
                <div className="flex w-full flex-wrap items-center gap-1.5 text-body font-medium text-fg">
                  <span className="inline-flex items-center rounded-md bg-hover px-1.5 py-0.5 font-mono text-caption text-muted tabular-nums">
                    {run.identifier}
                  </span>
                  {run.stageName ? <span className="text-body text-fg">· {run.stageName}</span> : null}
                  <Badge tone={stopped ? "neutral" : "danger"} size="sm">
                    {stopped ? "已停止" : run.status === "timeout" ? "超时" : "失败"}
                  </Badge>
                  <span className="ml-auto inline-flex items-center gap-1 text-caption tabular-nums text-faint">
                    <TimeAgo value={run.createdAt} />
                    {onOpenTicket && (
                      <ChevronRight
                        size={14}
                        aria-hidden="true"
                        className="shrink-0 text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-accent"
                      />
                    )}
                  </span>
                </div>
                {run.error && !stopped && (
                  <p className="text-caption break-words text-danger">{runNotice(run)}</p>
                )}
              </>
            );
            return onOpenTicket ? (
              <button
                key={run.runId}
                type="button"
                data-testid={`weekly-failed-run-${run.runId}`}
                onClick={() => onOpenTicket(run.identifier)}
                className={`${cardClass} group text-left transition-colors hover:brightness-[0.98] outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11`}
              >
                {inner}
              </button>
            ) : (
              <div key={run.runId} className={cardClass}>
                {inner}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

/**
 * 周报：由 TaskboardView 传入局部活跃看板项目 `projectId` 与项目列表，不再读写全局 `useProjectScope`。
 */
export function WeeklyReportView({
  auth,
  projectId,
  projects,
  onProjectChange,
  onOpenTicket,
}: {
  auth: AuthSession;
  projectId?: string | null;
  projects?: readonly Project[];
  onProjectChange?: (projectId: string) => void;
  onOpenTicket?: (identifier: string) => void;
}) {
  const scopedProjectId = projectId ?? null;
  const timeZone = useMemo(() => getLocalTimeZone(), []);
  const today = ymdInZone(new Date(), timeZone);
  const rangePresets = useMemo(() => buildQuickRangePresets(today), [today]);
  const projectOptions = useMemo(
    () => (projects ? buildReportProjectOptions(projects) : []),
    [projects],
  );
  const [range, setRange] = useState<{ from?: string; to?: string }>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<WeeklyReport | null>(null);

  const load = useCallback(async () => {
    if (!scopedProjectId) {
      setLoading(false);
      setError(null);
      setReport(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const fresh = await taskboardApi.getWeeklyReport(auth, {
        projectId: scopedProjectId,
        from: range.from,
        to: range.to,
        timeZone,
      });
      setReport(fresh);
    } catch (e) {
      if (e instanceof AuthEpochStaleError) return;
      setReport(null);
      setError(taskboardErrorMessage(e, "加载周报失败"));
    } finally {
      setLoading(false);
    }
  }, [auth, range.from, range.to, scopedProjectId, timeZone]);

  useEffect(() => {
    void load();
  }, [load]);

  const shiftWeek = (delta: number) => {
    const from = report?.period.fromYmd;
    const to = report?.period.toYmd;
    if (!from || !to) return;
    setRange({ from: addDaysYmd(from, delta * 7), to: addDaysYmd(to, delta * 7) });
  };

  // 「下一周」在当前周期已经覆盖到今天时禁用:未来一周没有数据可看(审计 T-21 ②)。
  const nextDisabled = !report || report.period.toYmd >= today;
  const activeTimeZone = report?.period.timeZone || timeZone;
  const hasStops = report?.failedRuns.some((run) => wasStopped(run.error));
  const isDefaultCurrentWeek = !range.from && !range.to;

  return (
    <div
      data-testid="weekly-report"
      className="min-h-0 flex-1 overflow-y-auto"
      aria-busy={loading || undefined}
    >
      <div className="mx-auto flex w-full max-w-[960px] flex-col gap-5 px-4 py-5 sm:px-6 sm:py-6">
        <div className="flex flex-col gap-3 border-b border-border/60 pb-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <fieldset
              data-testid="weekly-range-presets"
              className="m-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0"
              aria-label="快捷时间范围"
            >
              <Button
                type="button"
                size="sm"
                shape="pill"
                variant={isDefaultCurrentWeek ? "accent" : "secondary"}
                aria-pressed={isDefaultCurrentWeek}
                data-testid="weekly-range-preset-week"
                className="px-3 text-caption [@media(hover:none)]:min-h-11"
                onClick={() => setRange({})}
              >
                本周
              </Button>
              {rangePresets.map((preset) => {
                const active = range.from === preset.from && range.to === preset.to;
                return (
                  <Button
                    key={preset.id}
                    type="button"
                    size="sm"
                    shape="pill"
                    variant={active ? "accent" : "secondary"}
                    aria-pressed={active}
                    data-testid={`weekly-range-preset-${preset.id}`}
                    className="px-3 text-caption [@media(hover:none)]:min-h-11"
                    onClick={() => setRange({ from: preset.from, to: preset.to })}
                  >
                    {preset.label}
                  </Button>
                );
              })}
            </fieldset>
            {projectOptions.length > 0 && onProjectChange && (
              <div className="flex items-center gap-2">
                <span className="shrink-0 text-caption text-muted">项目</span>
                <Select
                  data-testid="weekly-project-select"
                  aria-label="切换汇总项目"
                  inputSize="sm"
                  value={scopedProjectId ?? ""}
                  onValueChange={(nextId) => {
                    if (nextId) onProjectChange(nextId);
                  }}
                  options={projectOptions}
                  className="min-w-[10rem] max-w-[16rem]"
                />
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="min-w-0 flex-1 text-caption leading-relaxed text-muted">
              按本地时区（{activeTimeZone}）统计，默认周期为周一到周日。这里的成本只算任务面板里专家执行的用量，不含对话里的模型用量。
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {/* 上一周 / 区间 / 下一周包成一组,窄屏下不再被换行拆散(审计 T-21 ③)。 */}
              <div className="oc-surface-recessed flex shrink-0 items-center gap-1 rounded-xl p-1">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label="上一周"
                  data-testid="weekly-prev"
                  disabled={!report}
                  onClick={() => shiftWeek(-1)}
                >
                  <ChevronLeft size={14} />
                  <span className="hidden sm:inline">上一周</span>
                </Button>
                <span
                  data-testid="weekly-period"
                  className="oc-segmented-thumb rounded-lg px-2.5 py-1 text-body font-medium tabular-nums text-fg"
                >
                  {report ? `${report.period.week} · ${report.period.fromYmd} → ${report.period.toYmd}` : "本周"}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label="下一周"
                  data-testid="weekly-next"
                  disabled={nextDisabled}
                  title={nextDisabled && report ? "已经是最近一周" : undefined}
                  onClick={() => shiftWeek(1)}
                >
                  <span className="hidden sm:inline">下一周</span>
                  <ChevronRight size={14} />
                </Button>
              </div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                loading={loading && !!report}
                disabled={!scopedProjectId}
                onClick={() => void load()}
              >
                <RefreshCw size={14} />
                刷新
              </Button>
            </div>
          </div>
        </div>
        {!scopedProjectId ? (
          <EmptyState
            icon={CalendarRange}
            title="还没有可用的工作项目"
            hint="请先在任务面板创建或选择一个工作项目后再查看周报。"
          />
        ) : loading && !report ? (
          <ListSkeleton rows={6} variant="card" />
        ) : error ? (
          <EmptyState
            icon={CalendarRange}
            title="周报加载失败"
            hint={error}
            action={
              <Button type="button" variant="secondary" onClick={() => void load()}>
                重试
              </Button>
            }
          />
        ) : !report ? (
          <EmptyState icon={CalendarRange} title="没有周报" hint="换一周或换个项目再试。" />
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2.5 md:grid-cols-5">
              <StatCard label="新建" value={report.flow.created} icon={PlusCircle} />
              <StatCard label="完成" value={report.flow.completed} tone="success" icon={CheckCircle2} />
              <StatCard label="取消" value={report.flow.canceled} icon={XCircle} />
              <StatCard label="等你确认" value={report.flow.waitingHuman} tone="accent" icon={Clock} />
              <StatCard label="暂缓中" value={report.flow.blockedNow} tone="danger" icon={AlertOctagon} />
            </div>
            <Card padding="md" className="flex flex-col gap-2.5">
              <div className="flex items-center gap-2">
                <Coins size={15} strokeWidth={1.75} className="shrink-0 text-faint" aria-hidden />
                <h3 className="text-section font-semibold tracking-tight text-fg">成本</h3>
              </div>
              <CostCoverageBlock totals={report.cost} testId="weekly-cost" />
            </Card>
            <Card padding="md" className="flex flex-col gap-2.5">
              <div className="flex items-center gap-2">
                <Timer size={15} strokeWidth={1.75} className="shrink-0 text-faint" aria-hidden />
                <h3 className="text-section font-semibold tracking-tight text-fg">各阶段耗时</h3>
              </div>
              {report.stages.length === 0 ? (
                <p className="text-caption text-muted">本周还没有记上耗时的执行。</p>
              ) : (
                <DescriptionList divided>
                  {report.stages.map((s) => (
                    <DescriptionRow
                      key={s.stageId}
                      label={s.stageName}
                      value={`${formatDurationMs(s.totalDurationMs) ?? "0 秒"} · ${s.runCount} 次`}
                      hint={`成功 ${s.succeeded} / 失败 ${s.failed} / 超时 ${s.timeout}，平均 ${formatDurationMs(s.avgDurationMs) ?? "—"}`}
                    />
                  ))}
                </DescriptionList>
              )}
            </Card>
            {report.flow.statusTransitions.length > 0 && (
              <Card padding="md" className="flex flex-col gap-2.5">
                <div className="flex items-center gap-2">
                  <ArrowRightLeft size={15} strokeWidth={1.75} className="shrink-0 text-faint" aria-hidden />
                  <h3 className="text-section font-semibold tracking-tight text-fg">状态流转</h3>
                </div>
                <DescriptionList divided>
                  {report.flow.statusTransitions.map((row) => (
                    <DescriptionRow
                      key={`${row.from}->${row.to}`}
                      label={`${statusLabel(row.from)} → ${statusLabel(row.to)}`}
                      value={`${row.count} 次`}
                    />
                  ))}
                </DescriptionList>
              </Card>
            )}
            <WeeklyBlockedSection blocked={report.blocked} onOpenTicket={onOpenTicket} />
            <WeeklyFailedRunsSection
              failedRuns={report.failedRuns}
              hasStops={Boolean(hasStops)}
              onOpenTicket={onOpenTicket}
            />
          </>
        )}
      </div>
    </div>
  );
}

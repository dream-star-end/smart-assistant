import {
  Bell,
  CalendarCheck,
  CalendarClock,
  Clock,
  FileText,
  History,
  MessageSquarePlus,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Search,
  SearchX,
  Trash2,
  X,
} from "lucide-react";
import { type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHorizontalScrollFade } from "../../hooks/useHorizontalScrollFade";
import { api, apiErrorMessage } from "../../lib/api";
import { cronHuman } from "../../lib/cron";
import type { AuthSession, CronJob } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  CRON_RUN_STATUS_META,
  CronForm,
  CronRunHistoryPanel,
  type CronProjectOption,
  type CronRunHistoryState,
  FALLBACK_DELIVER_SELECT,
  NextRunMeta,
  deliverCopy,
  deliverLabel,
  formatCronDuration,
  jobStatus,
  jobTitle,
  shortTitle,
  type FormSeed,
  type JobStatus,
} from "../manage/CronPanel";
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  Modal,
  StatusDot,
  Switch,
  TimeAgo,
  useConfirm,
  useToast,
} from "../ui";

type ScheduledFilter = "all" | "active" | "paused" | "done";

const SCHEDULED_STATUS_LABEL: Record<JobStatus, { label: string; tone: "success" | "neutral" | "accent" }> = {
  active: { label: "运行中", tone: "success" },
  paused: { label: "已暂停", tone: "neutral" },
  done: { label: "已完成", tone: "accent" },
};

const NATURAL_CREATE_PROMPT = `我想创建一个定时任务，请你帮我一步配置并确认：

1. 问清楚我希望执行的时间频率、需要你具体做什么、以及结果如何通知我。
2. 信息确认后，直接帮我创建好定时任务并告诉我下次执行时间。

我想要的定时任务：【例如：每天早上 9 点整理昨日进展和今日待办发给我】`;

interface QuickTemplate {
  id: string;
  title: string;
  scheduleTag: string;
  description: string;
  icon: typeof Clock;
  seed?: FormSeed;
  kind: "seed" | "chat";
}

const SCHEDULED_TEMPLATES: ReadonlyArray<QuickTemplate> = [
  {
    id: "daily-brief",
    title: "每日早报 09:00",
    scheduleTag: "每天 09:00",
    description: "每天上午准时汇总昨日进展、今日待办与关键提醒。",
    icon: CalendarClock,
    kind: "seed",
    seed: {
      mode: "daily",
      time: "09:00",
      label: "每日早报",
      prompt: "汇总我昨天的进展与今天要优先推进的事项，整理成简明晨间简报推送给我。",
      deliver: "webchat",
    },
  },
  {
    id: "weekly-summary",
    title: "每周汇总",
    scheduleTag: "每周一 10:00",
    description: "定期盘点本周核心产出、待处理风险与下周计划。",
    icon: FileText,
    kind: "seed",
    seed: {
      mode: "weekly",
      weekday: 1,
      time: "10:00",
      label: "每周汇总",
      prompt: "汇总本周核心进展、待解决风险与下周重点计划，输出结构化周报推送给我。",
      deliver: "webchat",
    },
  },
  {
    id: "once-reminder",
    title: "一次性提醒",
    scheduleTag: "30 分钟后",
    description: "设定单次时间点提醒或跟进，执行完成后自动归档。",
    icon: Bell,
    kind: "seed",
    seed: {
      mode: "after",
      minutes: 30,
      label: "定时提醒",
      prompt: "提醒我跟进当前待办事项，并简短列出需要确认的关键点。",
      deliver: "webchat",
    },
  },
  {
    id: "chat-create",
    title: "对话自然语言创建",
    scheduleTag: "一句话配置",
    description: "直接用日常语言说明时间与要求，让专家替你配好。",
    icon: MessageSquarePlus,
    kind: "chat",
  },
];

export interface ScheduledTasksTabProps {
  auth: AuthSession;
  projects?: ReadonlyArray<CronProjectOption>;
  defaultBoardProjectId?: string | null;
  createNonce?: number;
  onAskInChat?: (text: string) => void;
  onActiveCountChange?: (count: number) => void;
}

export function ScheduledTasksTab({
  auth,
  projects,
  defaultBoardProjectId = null,
  createNonce = 0,
  onAskInChat,
  onActiveCountChange,
}: ScheduledTasksTabProps) {
  const [jobs, setJobs] = useState<CronJob[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [filter, setFilter] = useState<ScheduledFilter>("all");
  const [query, setQuery] = useState("");
  const [deliverSelect, setDeliverSelect] = useState(FALLBACK_DELIVER_SELECT);
  const [pendingIds, setPendingIds] = useState<string[]>([]);
  const [runningIds, setRunningIds] = useState<string[]>([]);
  const [openHistoryIds, setOpenHistoryIds] = useState<string[]>([]);
  const [historyByJob, setHistoryByJob] = useState<Record<string, CronRunHistoryState>>({});
  const [modalState, setModalState] = useState<{
    open: boolean;
    job?: CronJob;
    seed?: FormSeed | null;
    nonce: number;
  }>({ open: false, nonce: 0 });
  const [cronFormState, setCronFormState] = useState<{ busy: boolean; canSubmit: boolean }>({
    busy: false,
    canSubmit: false,
  });
  const cronFormSubmitRef = useRef<(() => void) | null>(null);

  const [confirmDialog, confirmDialogEl] = useConfirm();
  const toast = useToast();
  const mounted = useRef(true);
  const epoch = useRef(0);
  const lastCreateNonce = useRef(createNonce);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const commitJobs = useCallback((next: SetStateAction<CronJob[] | null>) => {
    epoch.current += 1;
    setJobs(next);
  }, []);

  useEffect(() => {
    void reloadTick;
    let alive = true;
    setLoading(true);
    setErr(null);
    api
      .listCron(auth)
      .then((list) => {
        if (alive) commitJobs(list);
      })
      .catch((e) => {
        if (alive) setErr(apiErrorMessage(e, "加载定时任务失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, commitJobs, reloadTick]);

  useEffect(() => {
    let alive = true;
    api
      .listCronChannels(auth)
      .then((channels) => {
        if (!alive) return;
        const opts = channels
          .filter((c) => c.available)
          .map((c) => ({ value: c.value, label: deliverCopy(c.value).label }));
        if (opts.length > 0) setDeliverSelect(opts);
      })
      .catch(() => {
        if (alive) setDeliverSelect(FALLBACK_DELIVER_SELECT);
      });
    return () => {
      alive = false;
    };
  }, [auth]);

  const openCreateModal = useCallback((seed?: FormSeed) => {
    setModalState((cur) => ({
      open: true,
      job: undefined,
      seed: seed ?? null,
      nonce: cur.nonce + 1,
    }));
  }, []);

  const openEditModal = useCallback((job: CronJob, seed?: FormSeed) => {
    setModalState((cur) => ({
      open: true,
      job,
      seed: seed ?? null,
      nonce: cur.nonce + 1,
    }));
  }, []);

  useEffect(() => {
    if (createNonce > lastCreateNonce.current) {
      lastCreateNonce.current = createNonce;
      openCreateModal();
    }
  }, [createNonce, openCreateModal]);

  const counts = useMemo(() => {
    const list = jobs ?? [];
    let active = 0;
    let paused = 0;
    let done = 0;
    for (const j of list) {
      const st = jobStatus(j);
      if (st === "active") active += 1;
      else if (st === "paused") paused += 1;
      else done += 1;
    }
    return { all: list.length, active, paused, done };
  }, [jobs]);

  useEffect(() => {
    if (jobs !== null) {
      onActiveCountChange?.(counts.active);
    }
  }, [counts.active, jobs, onActiveCountChange]);

  const reconcile = useCallback(async () => {
    const ticket = (epoch.current += 1);
    try {
      const fresh = await api.listCron(auth);
      if (mounted.current && epoch.current === ticket) setJobs(fresh);
    } catch {
      // 后台静默对账，保留乐观态
    }
  }, [auth]);

  const markPending = useCallback((id: string, on: boolean) => {
    setPendingIds((cur) =>
      on ? (cur.includes(id) ? cur : [...cur, id]) : cur.filter((x) => x !== id),
    );
  }, []);

  const patchJob = useCallback(
    (id: string, patch: Partial<CronJob>) => {
      commitJobs((cur) => cur?.map((j) => (j.id === id ? { ...j, ...patch } : j)) ?? cur);
    },
    [commitJobs],
  );

  const loadHistory = useCallback(
    async (jobId: string) => {
      setHistoryByJob((cur) => ({
        ...cur,
        [jobId]: { loading: true, error: null, runs: cur[jobId]?.runs ?? null },
      }));
      try {
        const runs = await api.listCronRuns(auth, jobId);
        if (!mounted.current) return;
        setHistoryByJob((cur) => ({
          ...cur,
          [jobId]: { loading: false, error: null, runs },
        }));
      } catch (e) {
        if (!mounted.current) return;
        setHistoryByJob((cur) => ({
          ...cur,
          [jobId]: {
            loading: false,
            error: apiErrorMessage(e, "加载执行记录失败"),
            runs: cur[jobId]?.runs ?? null,
          },
        }));
      }
    },
    [auth],
  );

  const toggleHistory = useCallback(
    (jobId: string) => {
      const opening = !openHistoryIds.includes(jobId);
      setOpenHistoryIds((cur) =>
        opening ? [...cur, jobId] : cur.filter((x) => x !== jobId),
      );
      if (opening) void loadHistory(jobId);
    },
    [loadHistory, openHistoryIds],
  );

  const handleRunNow = useCallback(
    async (job: CronJob) => {
      if (runningIds.includes(job.id)) return;
      const name = shortTitle(jobTitle(job));
      setRunningIds((cur) => (cur.includes(job.id) ? cur : [...cur, job.id]));
      try {
        const res = await api.runCronNow(auth, job.id);
        if (!mounted.current) return;
        const run = res.run;
        setHistoryByJob((cur) => {
          const prev = cur[job.id]?.runs ?? [];
          const merged = [run, ...prev.filter((r) => r.id !== run.id)].slice(0, 20);
          return {
            ...cur,
            [job.id]: { loading: false, error: null, runs: merged },
          };
        });
        setOpenHistoryIds((cur) => (cur.includes(job.id) ? cur : [...cur, job.id]));
        patchJob(job.id, {
          lastRunStatus: run.status,
          lastRunDurationMs: run.durationMs,
          lastRunSummary: run.summary ?? null,
          lastRunError: run.error ?? null,
          lastRunTrigger: run.trigger,
          lastRunFinishedAt: new Date(run.finishedAt).toISOString(),
        });
        if (run.status === "failed") {
          toast(`试跑「${name}」失败：${run.error || "请查看执行记录"}`, "error");
        } else if (run.status === "silent") {
          toast(`试跑「${name}」完成（无新内容需推送）`, "success");
        } else {
          toast(`试跑「${name}」完成`, "success");
        }
        void reconcile();
      } catch (e) {
        if (mounted.current) toast(apiErrorMessage(e, "立即试跑失败"), "error");
      } finally {
        if (mounted.current) setRunningIds((cur) => cur.filter((x) => x !== job.id));
      }
    },
    [auth, patchJob, reconcile, runningIds, toast],
  );

  const handleToggle = useCallback(
    async (job: CronJob) => {
      const next = job.enabled === false;
      const name = shortTitle(jobTitle(job));
      markPending(job.id, true);
      patchJob(job.id, { enabled: next, nextRunAt: next ? undefined : null });
      try {
        await api.updateCron(auth, job.id, { enabled: next });
        toast(next ? `已启用「${name}」` : `已暂停「${name}」`, "success");
        void reconcile();
      } catch (e) {
        patchJob(job.id, { enabled: job.enabled, nextRunAt: job.nextRunAt });
        toast(apiErrorMessage(e, "操作失败"), "error");
      } finally {
        if (mounted.current) markPending(job.id, false);
      }
    },
    [auth, markPending, patchJob, reconcile, toast],
  );

  const handleDelete = useCallback(
    async (job: CronJob) => {
      const name = shortTitle(jobTitle(job));
      const ok = await confirmDialog({
        title: `删除定时任务「${name}」？`,
        body: "删除后该定时任务将不再执行，且无法恢复。",
        confirmText: "删除",
        danger: true,
      });
      if (!ok) return;
      markPending(job.id, true);
      try {
        await api.deleteCron(auth, job.id);
        commitJobs((cur) => cur?.filter((j) => j.id !== job.id) ?? cur);
        setModalState((cur) => (cur.job?.id === job.id ? { open: false, nonce: cur.nonce } : cur));
        toast(`已删除「${name}」`, "success");
      } catch (e) {
        toast(apiErrorMessage(e, "删除失败"), "error");
      } finally {
        if (mounted.current) markPending(job.id, false);
      }
    },
    [auth, commitJobs, confirmDialog, markPending, toast],
  );

  const handleSaved = useCallback(
    (saved: CronJob | null, isEdit: boolean) => {
      setModalState((cur) => ({ open: false, nonce: cur.nonce }));
      if (isEdit && saved) {
        patchJob(saved.id, saved);
        toast("已保存修改", "success");
      } else {
        if (saved) commitJobs((cur) => (cur ? [...cur, saved] : [saved]));
        toast("已创建定时任务", "success");
      }
      void reconcile();
    },
    [commitJobs, patchJob, reconcile, toast],
  );

  const handleTemplateClick = (tpl: QuickTemplate) => {
    if (tpl.kind === "chat") {
      if (onAskInChat) {
        onAskInChat(NATURAL_CREATE_PROMPT);
      } else {
        openCreateModal();
      }
      return;
    }
    openCreateModal(tpl.seed);
  };

  const visibleJobs = useMemo(() => {
    if (!jobs) return [];
    const needle = query.trim().toLowerCase();
    return jobs.filter((job) => {
      const st = jobStatus(job);
      if (filter !== "all" && st !== filter) return false;
      if (needle) {
        const hay = `${job.label ?? ""} ${job.prompt ?? ""} ${cronHuman(job.schedule)} ${job.schedule ?? ""}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
  }, [jobs, filter, query]);

  const filterPills: ReadonlyArray<{ value: ScheduledFilter; label: string; count: number }> = [
    { value: "all", label: "全部", count: counts.all },
    { value: "active", label: "运行中", count: counts.active },
    { value: "paused", label: "已暂停", count: counts.paused },
    { value: "done", label: "已完成", count: counts.done },
  ];
  const filterFade = useHorizontalScrollFade<HTMLDivElement>(
    filterPills.map((p) => `${p.value}:${p.count}`).join("|"),
  );

  return (
    <div
      data-testid="scheduled-tasks-tab"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pb-6 pt-3 sm:px-6"
    >
      {confirmDialogEl}
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-5">
        {/* 顶部状态筛选胶囊 + 紧凑搜索 */}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div
            ref={filterFade.ref}
            role="tablist"
            aria-label="定时任务状态筛选"
            data-scroll-fade={filterFade.edge}
            onScroll={filterFade.syncEdge}
            style={filterFade.maskStyle}
            className="no-scrollbar flex items-center gap-1.5 overflow-x-auto overscroll-x-contain"
          >
            {filterPills.map((pill) => {
              const selected = filter === pill.value;
              return (
                <button
                  key={pill.value}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-testid={`scheduled-filter-${pill.value}`}
                  onClick={() => setFilter(pill.value)}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 text-caption font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                    selected
                      ? "border-accent/35 bg-accent-soft text-accent"
                      : "border-border bg-surface text-muted hover:border-border-strong hover:text-fg",
                  )}
                >
                  <span>{pill.label}</span>
                  <span className="tabular-nums opacity-75">{pill.count}</span>
                </button>
              );
            })}
          </div>

          <div className="relative w-full sm:w-60">
            <Search
              size={14}
              strokeWidth={1.75}
              aria-hidden="true"
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索定时任务"
              aria-label="搜索定时任务"
              className="oc-field-control h-9 w-full rounded-lg border border-border-control/30 pl-8 pr-7 text-base text-fg outline-none placeholder:text-fg/40 placeholder:text-sm focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20 md:text-sm"
            />
            {query && (
              <button
                type="button"
                aria-label="清空定时任务搜索"
                onClick={() => setQuery("")}
                className="absolute right-1.5 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded text-faint hover:bg-hover hover:text-fg"
              >
                <X size={13} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {/* 主内容区 */}
        {err && jobs === null ? (
          <Alert
            tone="danger"
            density="compact"
            action={
              <Button size="sm" variant="secondary" onClick={() => setReloadTick((n) => n + 1)}>
                重试
              </Button>
            }
          >
            {err}
          </Alert>
        ) : loading && jobs === null ? (
          <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
            {[0, 1, 2, 3].map((i) => (
              <div
                key={i}
                className="h-36 animate-pulse rounded-xl border border-border bg-surface/80"
              />
            ))}
          </div>
        ) : counts.all === 0 ? (
          <div className="flex flex-col gap-5">
            <div className="oc-surface-card rounded-2xl p-6 text-center">
              <EmptyState
                icon={Clock}
                title="还没有定时任务"
                hint="设定一个固定时间或周期，让专家按时为你整理简报、跟进提醒或检查更新。"
                action={
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    data-testid="scheduled-empty-create"
                    onClick={() => openCreateModal()}
                  >
                    <Plus size={14} aria-hidden="true" />
                    新建定时任务
                  </Button>
                }
              />
            </div>

            <QuickTemplateStrip onSelect={handleTemplateClick} />
          </div>
        ) : visibleJobs.length === 0 ? (
          <div className="oc-surface-card rounded-2xl py-6">
            <EmptyState
              icon={SearchX}
              title="没有符合条件的定时任务"
              hint={
                query.trim()
                  ? `没有包含「${query.trim()}」的定时任务。`
                  : "当前筛选状态下暂时没有任务。"
              }
              action={
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setQuery("");
                    setFilter("all");
                  }}
                >
                  查看全部定时任务
                </Button>
              }
            />
          </div>
        ) : (
          <>
            <ul
              data-testid="scheduled-job-grid"
              className="grid grid-cols-1 gap-3.5 lg:grid-cols-2"
            >
              {visibleJobs.map((job) => {
                const status = jobStatus(job);
                const meta = SCHEDULED_STATUS_LABEL[status];
                const title = jobTitle(job);
                const name = shortTitle(title);
                const human = job.schedule ? cronHuman(job.schedule) : "";
                const busy = pendingIds.includes(job.id);
                const runningNow = runningIds.includes(job.id);
                const historyOpen = openHistoryIds.includes(job.id);
                const historyState: CronRunHistoryState = historyByJob[job.id] ?? {
                  loading: false,
                  error: null,
                  runs: null,
                };
                const latestRunMeta = job.lastRunStatus
                  ? CRON_RUN_STATUS_META[job.lastRunStatus]
                  : null;

                return (
                  <li
                    key={job.id}
                    data-scheduled-card={job.id}
                    className="oc-surface-card oc-surface-card-hover flex flex-col justify-between gap-3.5 rounded-xl p-4"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 flex-1 items-start gap-3">
                        <span
                          aria-hidden="true"
                          className={cn(
                            "oc-icon-badge mt-0.5 size-9 shrink-0 rounded-lg",
                            status === "active"
                              ? "oc-icon-badge-accent"
                              : status === "done"
                                ? "oc-icon-badge-success"
                                : "",
                          )}
                        >
                          {status === "done" ? (
                            <CalendarCheck size={16} strokeWidth={1.75} />
                          ) : (
                            <Clock size={16} strokeWidth={1.75} />
                          )}
                        </span>

                        <div className="min-w-0 flex-1">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <span
                              className={cn(
                                "truncate text-section font-semibold tracking-tight",
                                status === "active" ? "text-fg" : "text-muted",
                              )}
                            >
                              {title}
                            </span>
                            <span
                              data-scheduled-status={status}
                              className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-hover px-2 py-0.5 text-caption font-medium text-muted"
                            >
                              <StatusDot tone={meta.tone} />
                              <span>{meta.label}</span>
                            </span>
                          </div>

                          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-body tabular-nums">
                            {human && (
                              <Badge tone="neutral" size="sm">
                                {human}
                              </Badge>
                            )}
                            {status === "active" && (
                              <span className="text-meta">
                                <NextRunMeta nextRunAt={job.nextRunAt} />
                              </span>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center">
                        {status === "done" ? (
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={() => openEditModal(job, { mode: "once", at: "" })}
                            className="gap-1.5 [@media(hover:none)]:min-h-11"
                          >
                            <RotateCcw size={13} strokeWidth={1.75} aria-hidden="true" />
                            再跑一次
                          </Button>
                        ) : (
                          <Switch
                            checked={status === "active"}
                            disabled={busy}
                            onCheckedChange={() => void handleToggle(job)}
                            aria-label={`启用「${name}」`}
                          />
                        )}
                      </div>
                    </div>

                    {job.label && job.prompt && job.prompt !== job.label && (
                      <p className="line-clamp-2 text-meta leading-relaxed text-muted">
                        {job.prompt}
                      </p>
                    )}

                    <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-caption text-faint">
                        {job.deliver && (
                          <span className="inline-flex items-center rounded-md bg-hover px-2 py-0.5 font-medium text-muted">
                            {deliverLabel(job.deliver)}
                          </span>
                        )}
                        {job.oneshot && status !== "done" && (
                          <span className="inline-flex items-center rounded-md bg-hover px-2 py-0.5 font-medium text-muted">
                            一次性
                          </span>
                        )}
                        <span className="tabular-nums">
                          {job.lastRunAt ? (
                            <>
                              上次 <TimeAgo value={job.lastRunAt} />
                            </>
                          ) : (
                            "尚未执行过"
                          )}
                        </span>
                        {latestRunMeta && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-hover px-2 py-0.5 font-medium text-muted">
                            <StatusDot tone={latestRunMeta.tone} />
                            <span>{latestRunMeta.shortLabel}</span>
                            {job.lastRunDurationMs != null && (
                              <span className="tabular-nums text-faint">
                                {formatCronDuration(job.lastRunDurationMs)}
                              </span>
                            )}
                          </span>
                        )}
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-1">
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          loading={runningNow}
                          disabled={busy || runningNow}
                          aria-label={`立即试跑「${name}」`}
                          data-testid={`scheduled-run-now-${job.id}`}
                          data-scheduled-run-now={job.id}
                          onClick={() => void handleRunNow(job)}
                          className="h-7 gap-1 rounded-lg px-2 text-caption [@media(hover:none)]:min-h-11"
                        >
                          {!runningNow && <Play size={11} strokeWidth={1.75} aria-hidden="true" />}
                          {runningNow ? "试跑中…" : "立即试跑"}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-expanded={historyOpen}
                          aria-label={`查看「${name}」执行记录`}
                          data-testid={`scheduled-history-toggle-${job.id}`}
                          data-scheduled-history-toggle={job.id}
                          onClick={() => toggleHistory(job.id)}
                          className="h-7 gap-1 rounded-lg px-2 text-caption text-muted hover:text-fg [@media(hover:none)]:min-h-11"
                        >
                          <History size={12} strokeWidth={1.75} aria-hidden="true" />
                          执行记录
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          aria-label={`编辑「${name}」`}
                          onClick={() => openEditModal(job)}
                          className="h-7 gap-1 rounded-lg px-2 text-caption text-muted hover:text-fg [@media(hover:none)]:min-h-11"
                        >
                          <Pencil size={12} strokeWidth={1.75} aria-hidden="true" />
                          编辑
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          aria-label={`删除「${name}」`}
                          onClick={() => void handleDelete(job)}
                          className="h-7 gap-1 rounded-lg px-2 text-caption text-faint hover:bg-danger-soft hover:text-danger [@media(hover:none)]:min-h-11"
                        >
                          <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
                          删除
                        </Button>
                      </div>
                    </div>
                    {historyOpen && (
                      <CronRunHistoryPanel
                        jobId={job.id}
                        state={historyState}
                        testId={`scheduled-history-${job.id}`}
                        onRefresh={() => void loadHistory(job.id)}
                      />
                    )}
                  </li>
                );
              })}
            </ul>

            <QuickTemplateStrip compact onSelect={handleTemplateClick} />
          </>
        )}
      </div>

      {/* 新建 / 编辑定时任务弹窗 */}
      {modalState.open && (
        <Modal
          open={modalState.open}
          onOpenChange={(next) => {
            if (!next) setModalState((cur) => ({ open: false, nonce: cur.nonce }));
          }}
          title={modalState.job ? "编辑定时任务" : "新建定时任务"}
          description="设置执行时间、要做的事情与通知方式，到点后由专家自动完成。"
          size="lg"
          bodyClassName="p-0"
          footer={
            <div
              data-cron-form-actions=""
              className="flex w-full items-center gap-2 max-sm:flex-col-reverse max-sm:[&>*]:w-full"
            >
              {modalState.job && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void handleDelete(modalState.job!)}
                  disabled={cronFormState.busy || pendingIds.includes(modalState.job.id)}
                  className="oc-btn-tactile gap-1.5 rounded-lg px-2.5 font-normal text-danger hover:bg-danger-soft sm:-ml-2"
                >
                  <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                  删除任务
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setModalState((cur) => ({ open: false, nonce: cur.nonce }))}
                disabled={cronFormState.busy}
                className="sm:ml-auto"
              >
                取消
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                loading={cronFormState.busy}
                disabled={!cronFormState.canSubmit}
                onClick={() => cronFormSubmitRef.current?.()}
              >
                {modalState.job ? "保存修改" : "创建任务"}
              </Button>
            </div>
          }
        >
          <CronForm
            key={`${modalState.job?.id ?? "new"}-${modalState.nonce}`}
            auth={auth}
            job={modalState.job}
            seed={modalState.seed}
            deliverSelect={deliverSelect}
            projects={projects}
            defaultBoardProjectId={defaultBoardProjectId}
            simplified
            hideActions
            onSubmitStateChange={setCronFormState}
            submitRef={cronFormSubmitRef}
            onCancel={() => setModalState((cur) => ({ open: false, nonce: cur.nonce }))}
            onSaved={(saved) => handleSaved(saved, Boolean(modalState.job))}
            onDelete={modalState.job ? () => void handleDelete(modalState.job!) : undefined}
            deleteDisabled={modalState.job ? pendingIds.includes(modalState.job.id) : false}
          />
        </Modal>
      )}
    </div>
  );
}

function QuickTemplateStrip({
  compact = false,
  onSelect,
}: {
  compact?: boolean;
  onSelect: (tpl: QuickTemplate) => void;
}) {
  return (
    <section aria-label="快捷定时模板" data-testid="scheduled-quick-templates" className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-meta font-semibold text-muted">
          {compact ? "快捷新建模板" : "从高频场景快速开始"}
        </h3>
        <span className="text-caption text-faint">点击直接预填</span>
      </div>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
        {SCHEDULED_TEMPLATES.map((tpl) => {
          const Icon = tpl.icon;
          return (
            <button
              key={tpl.id}
              type="button"
              data-testid={`scheduled-template-${tpl.id}`}
              onClick={() => onSelect(tpl)}
              className="oc-surface-card oc-surface-card-hover flex flex-col gap-1.5 rounded-xl p-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="oc-icon-badge size-7 rounded-lg" aria-hidden="true">
                  <Icon size={14} strokeWidth={1.75} />
                </span>
                <span className="rounded-md bg-hover px-1.5 py-0.5 text-caption font-medium tabular-nums text-muted">
                  {tpl.scheduleTag}
                </span>
              </div>
              <div className="mt-0.5 text-body font-semibold text-fg">{tpl.title}</div>
              {!compact && (
                <p className="line-clamp-2 text-caption leading-relaxed text-muted">
                  {tpl.description}
                </p>
              )}
            </button>
          );
        })}
      </div>
    </section>
  );
}

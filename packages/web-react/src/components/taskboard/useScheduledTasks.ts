import type { Clock } from "lucide-react";
import { type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHorizontalScrollFade } from "../../hooks/useHorizontalScrollFade";
import { api, apiErrorMessage } from "../../lib/api";
import { cronHuman } from "../../lib/cron";
import type { AuthSession, CronJob } from "../../lib/types";
import type { CronRunHistoryState } from "../../hooks/cron/CronExecutionFields";
import {
  type CronProjectOption,
  FALLBACK_DELIVER_SELECT,
  deliverCopy,
  jobStatus,
  jobTitle,
  shortTitle,
  type FormSeed,
} from "../../hooks/cron/cronPresentation";
import { useConfirm, useToast } from "../ui";

type ScheduledFilter = "all" | "active" | "paused" | "done";

const NATURAL_CREATE_PROMPT = `我想创建一个定时任务，请你帮我一步配置并确认：

1. 问清楚我希望执行的时间频率、需要你具体做什么、以及结果如何通知我。
2. 信息确认后，直接帮我创建好定时任务并告诉我下次执行时间。

我想要的定时任务：【例如：每天早上 9 点整理昨日进展和今日待办发给我】`;

export interface QuickTemplate {
  id: string;
  title: string;
  scheduleTag: string;
  description: string;
  icon: typeof Clock;
  seed?: FormSeed;
  kind: "seed" | "chat";
}

export interface ScheduledTasksTabProps {
  auth: AuthSession;
  projects?: ReadonlyArray<CronProjectOption>;
  defaultBoardProjectId?: string | null;
  createNonce?: number;
  onAskInChat?: (text: string) => void;
  onActiveCountChange?: (count: number) => void;
}

export function useScheduledTasks({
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
        if (mounted.current) toast(apiErrorMessage(e, "立即试跑失败", "toast"), "error");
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
        toast(apiErrorMessage(e, "操作失败", "toast"), "error");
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
        toast(apiErrorMessage(e, "删除失败", "toast"), "error");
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
    { value: "active", label: "已启用", count: counts.active },
    { value: "paused", label: "已暂停", count: counts.paused },
    { value: "done", label: "已完成", count: counts.done },
  ];
  const filterFade = useHorizontalScrollFade<HTMLDivElement>(
    filterPills.map((p) => `${p.value}:${p.count}`).join("|"),
  );

  return {
    jobs, loading, err, setReloadTick, filter, setFilter, query, setQuery, deliverSelect, pendingIds,
    runningIds, openHistoryIds, historyByJob, modalState, setModalState, cronFormState,
    setCronFormState, cronFormSubmitRef, confirmDialog, confirmDialogEl, openCreateModal, openEditModal, counts,
    loadHistory, toggleHistory, handleRunNow, handleToggle, handleDelete, handleSaved,
    handleTemplateClick, visibleJobs, filterPills, filterFade,
  };
}

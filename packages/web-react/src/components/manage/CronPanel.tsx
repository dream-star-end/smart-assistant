import { userFacingError } from "../../lib/userErrorView";
import { CalendarCheck, ChevronRight, Clock, History, Play, Plus, RotateCcw, X } from "lucide-react";
import { type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import { cronHuman } from "../../lib/cron";
import { useProjectScope } from "../../hooks/useProjectScope";
import type { AuthSession, CronJob, PublicModel } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  ActiveCronOriginSessionContext,
  CRON_ORIGIN_MODEL_CONFLICT_REASON,
  CRON_RUN_STATUS_META,
  CronRunHistoryPanel,
  type CronRunHistoryState,
  formatCronDuration,
  isValidWebchatOriginSessionKey,
} from "./CronExecutionFields";

export {
  ActiveCronOriginSessionContext,
  CRON_ORIGIN_MODEL_CONFLICT_REASON,
  CRON_RUN_STATUS_META,
  CronRunHistoryPanel,
  type CronRunHistoryState,
  formatCronDuration,
  isValidWebchatOriginSessionKey,
};
import {
  Alert,
  Button,
  Card,
  EmptyState,
  ListGroup,
  ListRow,
  ListSkeleton,
  PanelHeader,
  StatusDot,
  Switch,
  TimeAgo,
  Toolbar,
  useConfirm,
  useToast,
} from "../ui";

import {
  QUICK_PRESETS, META_CLASS, FALLBACK_DELIVER_SELECT, type CronProjectOption,
  NextRunMeta, deliverCopy, deliverLabel, jobStatus, jobTitle, shortTitle, STATUS_META, type JobStatus, type FormSeed,
} from "../../hooks/cron/cronPresentation";
import { CronForm } from "../../hooks/cron/CronForm";
export { CronForm };
export {
  FALLBACK_DELIVER_SELECT, type CronProjectOption, NextRunMeta, deliverCopy,
  deliverLabel, jobStatus, jobTitle, shortTitle, STATUS_META, type JobStatus, type FormSeed,
} from "../../hooks/cron/cronPresentation";

/**
 * 定时任务中心：列出 / 启停 / 编辑 / 删除 / 新建 cron 任务（经容器代理 /api/cron*）。
 * 编辑走 PUT /api/cron/:id，schedule/prompt/label/deliver/oneshot 全量可改
 *（gateway updateJob 已支持；label 空串 = 清空标题）。
 *
 * ── 写路径为什么不再 refresh() 整表 ─────────────────────────────────────
 * 改造前启停/删除/新建/保存四条写路径共用一条 `setReload(n+1)`，useEffect 立刻
 * setLoading(true)，整张列表塌回居中 spinner：点一下开关，所有任务消失几秒再回来，
 * 滚动位置与展开中的编辑表单一并丢失，成功了也没有任何回执。
 * 现在：**乐观更新 + 局部替换 + Toast**，`loading` 只服务首屏（jobs === null）；
 * 写成功后 `reconcile()` 在后台静默重拉（不动 loading）只为回填后端算的 nextRunAt。
 */
export function CronPanel({
  auth,
  currentSessionKey,
  models,
}: {
  auth: AuthSession;
  currentSessionKey?: string | null;
  models?: ReadonlyArray<PublicModel>;
}) {
  const { scope, setToken } = useProjectScope();
  /**
   * 未绑定看板的聊天项目（「会话组」）：定时任务按工作项目归属，这个作用域下**没有可查的表**。
   * 改造前这条判定算出来只用来跳过请求，主体区照常落进「还没有定时任务 / 创建第一个」空态 ——
   * 用户的任务表被渲染成"不存在"，还被邀请重建（P1）。现在它是第一优先的渲染分支。
   */
  const cronBlocked = scope.kind === "chat" && !scope.workProject;
  const boardProjectId =
    scope.kind === "ungrouped" ? "none" : scope.workProject?.id;
  const [jobs, setJobs] = useState<CronJob[] | null>(null);
  const [loading, setLoading] = useState(true);
  /** 顶层 Alert 只承载「整表加载失败」；写操作的失败一律回到发起它的容器（行 → toast / 表单 → 内联）。 */
  const [err, setErr] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [createSeed, setCreateSeed] = useState<FormSeed | null>(null);
  const [editSeed, setEditSeed] = useState<FormSeed | null>(null);
  /** 表单实例身份：换种子（预设 chip / 再跑一次）必须重挂表单才能吃到新初值。 */
  const [formNonce, setFormNonce] = useState(0);
  /** 请求飞行中的行：该行的开关/删除禁用，防连点重复发 PUT。 */
  const [pending, setPending] = useState<string[]>([]);
  /** 正在「立即试跑」中的行。 */
  const [runningIds, setRunningIds] = useState<string[]>([]);
  /** 已展开「执行记录」的行。 */
  const [openHistoryIds, setOpenHistoryIds] = useState<string[]>([]);
  const [historyByJob, setHistoryByJob] = useState<Record<string, CronRunHistoryState>>({});
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [showRest, setShowRest] = useState(false);
  /** 拉取失败只保留兜底两项（网页对话 / 仅记录）;成功后只展示 available 通道。 */
  const [deliverSelect, setDeliverSelect] = useState(FALLBACK_DELIVER_SELECT);
  const [confirmDialog, confirmDialogEl] = useConfirm();
  const toast = useToast();
  const mounted = useRef(true);
  useEffect(() => {
    // 每次挂载都置回 true —— StrictMode 下 ref 跨「卸载再挂载」保留，只在 cleanup 置 false 会永久失效。
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /**
   * 列表纪元（epoch）：`jobs` 的本地版本号，也是后台对账的**顺序栅栏**。
   *
   * 对账是**整表覆盖**（`setJobs(fresh)`），而它在飞的时候界面还能继续变：
   *   ① 启停成功 → 发出一次慢速 listCron；② 用户随即删除该任务，行正确移除；
   *   ③ 旧 listCron 才返回 —— 它拍到的是「删除之前」的表，无栅栏就会把已删任务整行写回（复活）。
   * 多次启停/编辑的对账响应乱序同理：先发的旧快照后到，会盖掉更新的结果。
   *
   * 规则（单一权威）：**任何本地写 `jobs` 都推进 epoch**（整表重载 / 乐观启停 / 失败回滚 /
   * 删除 / 新建 / 保存），**每次对账发起也推进一次并捕获自己的号**；响应回来时若号已不等于
   * 当前 epoch，说明期间发生过更新的本地写或更新的对账 —— 这张快照**整体丢弃**。
   *
   * 为什么是「整体丢弃」而不是按行合并：过期快照里「某行不存在」既可能是它本来就没有，
   * 也可能是它当时还没被创建；把负向事实（删除）与字段缺失混在一起合并，只会换一种方式复活。
   * 用 ref 而非 state：写完必须**同步**可见，`void reconcile()` 紧接在 setState 之后执行。
   */
  const epoch = useRef(0);

  /** 本地写 `jobs` 的唯一入口：推进 epoch（令一切在飞的对账失效）+ 落态。 */
  const commitJobs = useCallback((next: SetStateAction<CronJob[] | null>) => {
    epoch.current += 1;
    setJobs(next);
  }, []);

  useEffect(() => {
    void reload;
    let alive = true;
    setLoading(true);
    setErr(null);
    if (cronBlocked) {
      setLoading(false);
      commitJobs(null);
      return;
    }
    api
      .listCron(auth, boardProjectId ? { boardProjectId } : undefined)
      .then((j) => {
        if (alive) commitJobs(j);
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
  }, [auth, boardProjectId, commitJobs, cronBlocked, reload]);

  useEffect(() => {
    let alive = true;
    api
      .listCronChannels(auth)
      .then((channels) => {
        if (!alive) return;
        const options = channels
          .filter((c) => c.available)
          .map((c) => ({ value: c.value, label: deliverCopy(c.value).label }));
        if (options.length > 0) setDeliverSelect(options);
      })
      .catch(() => {
        if (alive) setDeliverSelect(FALLBACK_DELIVER_SELECT);
      });
    return () => {
      alive = false;
    };
  }, [auth]);

  /** 首屏重试：唯一还会把面板塌回骨架的入口（此时本来也没有内容可保留）。 */
  const refresh = useCallback(() => setReload((n) => n + 1), []);

  /**
   * 后台对账：写成功后静默重拉，只为回填 nextRunAt（后端算的，前端无法乐观推导）。
   * 刻意不动 loading、不报错 —— 界面上已是乐观值，对账失败下次进面板自然纠正。
   *
   * 落地前必须过 epoch 栅栏（见上）：被丢弃的那次对账不做补偿重拉，因为**能让它失效的
   * 只有更新的本地写或更新的对账**，两者要么本身就是当前真值、要么会带回更新的整表。
   */
  const reconcile = useCallback(async () => {
    const ticket = (epoch.current += 1);
    try {
      const fresh = await api.listCron(auth, boardProjectId ? { boardProjectId } : undefined);
      // 注意：这里刻意直接 setJobs 而非 commitJobs —— 服务端快照落地不是本地写，
      // 推进 epoch 会把与它同轮的其它在飞对账误杀。
      if (mounted.current && epoch.current === ticket) setJobs(fresh);
    } catch {
      /* 静默 */
    }
  }, [auth, boardProjectId]);

  const markPending = useCallback((id: string, on: boolean) => {
    setPending((cur) =>
      on ? (cur.includes(id) ? cur : [...cur, id]) : cur.filter((x) => x !== id),
    );
  }, []);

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

  const patchJob = useCallback(
    (id: string, patch: Partial<CronJob>) => {
      commitJobs((cur) => cur?.map((j) => (j.id === id ? { ...j, ...patch } : j)) ?? cur);
    },
    [commitJobs],
  );

  const runNow = useCallback(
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
          toast(`试跑「${name}」失败：${userFacingError(run.error, "请查看执行记录")}`, "error");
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

  const toggle = useCallback(
    async (job: CronJob) => {
      const next = job.enabled === false;
      const name = shortTitle(jobTitle(job));
      markPending(job.id, true);
      // 乐观：先落态，失败再回滚 —— 开关必须立刻响应，不能等一次网络往返。
      patchJob(job.id, { enabled: next, nextRunAt: next ? undefined : null });
      try {
        await api.updateCron(auth, job.id, { enabled: next });
        toast(next ? `已启用「${name}」` : `已停用「${name}」`, "success");
        // 停用会让该行落到折叠分组里；行会「消失」，所以顺手把分组展开。
        if (!next) setShowRest(true);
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

  const remove = useCallback(
    async (job: CronJob) => {
      const name = shortTitle(jobTitle(job));
      const ok = await confirmDialog({
        title: `删除定时任务「${name}」？`,
        body: "删除后该任务不再执行，且无法恢复。",
        confirmText: "删除",
        danger: true,
      });
      if (!ok) return;
      markPending(job.id, true);
      try {
        await api.deleteCron(auth, job.id);
        // 走 commitJobs：删除是最不能被旧快照翻案的一种本地写（复活一条已删任务
        // 比丢一次 nextRunAt 回填严重得多），必须让所有在飞的对账立刻失效。
        commitJobs((cur) => cur?.filter((j) => j.id !== job.id) ?? cur);
        setEditingId((cur) => (cur === job.id ? null : cur));
        toast(`已删除「${name}」`, "success");
      } catch (e) {
        toast(apiErrorMessage(e, "删除失败", "toast"), "error");
      } finally {
        if (mounted.current) markPending(job.id, false);
      }
    },
    [auth, commitJobs, confirmDialog, markPending, toast],
  );

  const startCreate = useCallback((seed?: FormSeed) => {
    setCreateSeed(seed ?? null);
    setEditingId(null);
    setCreating(true);
    setFormNonce((n) => n + 1);
  }, []);

  const startEdit = useCallback((job: CronJob, seed?: FormSeed) => {
    setCreating(false);
    setEditSeed(seed ?? null);
    // 再点一次铅笔 = 收起；带种子进来（再跑一次）则强制展开并重挂表单。
    setEditingId((cur) => (cur === job.id && !seed ? null : job.id));
    setFormNonce((n) => n + 1);
  }, []);

  const handleCreated = useCallback(
    (saved: CronJob | null) => {
      setCreating(false);
      setCreateSeed(null);
      // 后端按创建顺序返回（gateway listJobs 直读 yaml 顺序），故追加到末尾即与对账结果一致。
      if (saved) {
        commitJobs((cur) => (cur ? [...cur, saved] : [saved]));
        setHighlightId(saved.id);
      }
      toast("已创建定时任务", "success");
      void reconcile();
    },
    [commitJobs, reconcile, toast],
  );

  const handleUpdated = useCallback(
    (saved: CronJob) => {
      setEditingId(null);
      setEditSeed(null);
      patchJob(saved.id, saved);
      toast("已保存修改", "success");
      void reconcile();
    },
    [patchJob, reconcile, toast],
  );

  const total = jobs?.length ?? 0;
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!jobs) return [];
    if (!q) return jobs;
    return jobs.filter((j) =>
      `${j.label ?? ""} ${j.prompt ?? ""} ${cronHuman(j.schedule)} ${j.schedule ?? ""}`
        .toLowerCase()
        .includes(q),
    );
  }, [jobs, query]);
  const activeJobs = filtered.filter((j) => jobStatus(j) === "active");
  const restJobs = filtered.filter((j) => jobStatus(j) !== "active");
  // 没有进行中的任务时强制展开，否则整张列表看起来是空的。
  const restOpen = showRest || activeJobs.length === 0;

  const renderJob = (job: CronJob) => {
    const status = jobStatus(job);
    const meta = STATUS_META[status];
    const title = jobTitle(job);
    const name = shortTitle(title);
    const rowBusy = pending.includes(job.id);
    const rowRunning = runningIds.includes(job.id);
    const historyOpen = openHistoryIds.includes(job.id);
    const historyState: CronRunHistoryState = historyByJob[job.id] ?? {
      loading: false,
      error: null,
      runs: null,
    };
    const latestRunMeta = job.lastRunStatus ? CRON_RUN_STATUS_META[job.lastRunStatus] : null;
    const human = job.schedule ? cronHuman(job.schedule) : "";
    // 翻得出中文就只显示中文;翻不出来时原串本身才是唯一信息,原样显示(不再用等宽字体)。
    const descId = `cron-row-${job.id}-desc`;
    const editing = editingId === job.id;
    return (
      // OCV5-360 第 4 轮:整行(开关以外)是一个点按目标 → 展开编辑表单;唯一的行内控件是右侧开关
      //(已完成的一次性任务换成「再跑一次」)。铅笔 / 垃圾桶按钮簇取消,删除进编辑表单底部。
      <ListRow
        key={job.id}
        data-interactive=""
        className={cn("p-0 transition-colors hover:bg-hover/70", job.id === highlightId && "animate-in")}
      >
        <div className="flex items-start">
          <button
            type="button"
            onClick={() => startEdit(job)}
            aria-expanded={editing}
            aria-label={`编辑「${name}」`}
            aria-describedby={descId}
            className="group flex min-w-0 flex-1 items-start gap-3 py-3.5 pl-4 pr-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <span
              aria-hidden="true"
              className={cn(
                "oc-icon-badge mt-0.5 size-8 rounded-lg",
                status === "active"
                  ? "oc-icon-badge-accent"
                  : status === "done"
                    ? "oc-icon-badge-success"
                    : "",
              )}
            >
              {status === "done" ? (
                <CalendarCheck size={14} strokeWidth={1.85} />
              ) : (
                <Clock size={14} strokeWidth={1.85} />
              )}
            </span>
            <span id={descId} className="flex min-w-0 flex-1 flex-col gap-1">
              {/* 一级:标题 + 状态胶囊(圆点 + 文字)。停用 / 已完成的标题降为弱化色。 */}
              <span className="flex min-w-0 items-center gap-2">
                <span
                  className={cn(
                    "min-w-0 truncate text-sm font-medium leading-5 tracking-tight",
                    status === "active" ? "text-fg" : "text-muted",
                  )}
                >
                  {title}
                </span>
                <span
                  data-cron-status=""
                  className="oc-badge-craft inline-flex shrink-0 items-center gap-1.5 rounded-full bg-hover/80 px-2 py-0.5 text-caption font-medium text-muted"
                >
                  <StatusDot tone={meta.tone} />
                  {meta.label}
                </span>
              </span>
              {/* 二级:什么时候跑。翻得出中文只显示中文(裸 cron 是实现细节,进编辑表单)。 */}
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-body tabular-nums text-fg">
                {human && <span className="font-medium">{human}</span>}
                {status === "active" ? (
                  <span className="text-meta">
                    <NextRunMeta nextRunAt={job.nextRunAt} />
                  </span>
                ) : null}
              </span>
              {job.label && job.prompt && job.prompt !== job.label && (
                <span data-cron-desc="" className="mt-0.5 line-clamp-2 max-w-[62ch] text-body text-muted">
                  {job.prompt}
                </span>
              )}
              {/* 三级:属性与历史 —— 一条弱化元信息行,纯文字,项之间自动「·」分隔。 */}
              <span className={cn(META_CLASS, "mt-0.5 flex-wrap")}>
                {job.oneshot && status !== "done" && <span>一次性</span>}
                {job.heartbeat && <span>心跳探针</span>}
                {job.resume === "origin-session" && <span>在当前对话里继续执行</span>}
                {job.deliver && <span>{deliverLabel(job.deliver)}</span>}
                {job.lastRunAt ? (
                  <span>
                    上次 <TimeAgo value={job.lastRunAt} />
                  </span>
                ) : (
                  <span>尚未执行过</span>
                )}
                {latestRunMeta && (
                  <span className="inline-flex items-center gap-1">
                    <StatusDot tone={latestRunMeta.tone} />
                    <span>{latestRunMeta.shortLabel}</span>
                    {job.lastRunDurationMs != null && (
                      <span>({formatCronDuration(job.lastRunDurationMs)})</span>
                    )}
                  </span>
                )}
              </span>
            </span>
          </button>
          {/* 行内操作区:立即试跑 / 执行记录 / 启停开关（或再跑一次）。 */}
          <div className="mt-1 flex min-h-11 shrink-0 items-center gap-1 pr-4">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              loading={rowRunning}
              disabled={rowBusy || rowRunning}
              aria-label={`立即试跑「${name}」`}
              data-cron-run-now={job.id}
              onClick={() => void runNow(job)}
              className="oc-btn-tactile h-8 gap-1 rounded-lg px-2 text-caption font-normal text-muted hover:text-fg [@media(hover:none)]:min-h-11"
            >
              {!rowRunning && <Play size={12} strokeWidth={1.75} aria-hidden="true" />}
              {rowRunning ? "试跑中…" : "立即试跑"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-expanded={historyOpen}
              aria-label={`查看「${name}」执行记录`}
              data-cron-history-toggle={job.id}
              onClick={() => toggleHistory(job.id)}
              className="oc-btn-tactile h-8 gap-1 rounded-lg px-2 text-caption font-normal text-muted hover:text-fg [@media(hover:none)]:min-h-11"
            >
              <History size={12} strokeWidth={1.75} aria-hidden="true" />
              记录
            </Button>
            {status === "done" ? (
              // 已完成的一次性任务:把开关拨回去毫无意义(那个时刻已经过去),
              // 给一条真出口 —— 打开编辑表单并切到「某时一次」,选个新时间即可重跑。
              <Button
                variant="ghost"
                size="sm"
                className="oc-btn-tactile -mr-2 gap-1.5 rounded-lg px-2.5 font-normal text-muted hover:text-fg"
                onClick={() => startEdit(job, { mode: "once", at: "" })}
              >
                <RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />
                再跑一次
              </Button>
            ) : (
              <Switch
                checked={status === "active"}
                disabled={rowBusy}
                onCheckedChange={() => toggle(job)}
                aria-label={`启用「${name}」`}
              />
            )}
          </div>
        </div>
        {historyOpen && (
          <div className="border-t border-border/60 bg-bg/40 px-4 py-3">
            <CronRunHistoryPanel
              jobId={job.id}
              state={historyState}
              onRefresh={() => void loadHistory(job.id)}
            />
          </div>
        )}
        {editing && (
          <div className="border-t border-border bg-bg/55">
            <CronForm
              key={`edit-${job.id}-${formNonce}`}
              auth={auth}
              job={job}
              seed={editSeed}
              deliverSelect={deliverSelect}
              currentSessionKey={currentSessionKey}
              models={models}
              onCancel={() => setEditingId(null)}
              onSaved={(saved) => saved && handleUpdated(saved)}
              onDelete={() => remove(job)}
              deleteDisabled={rowBusy}
            />
          </div>
        )}
      </ListRow>
    );
  };

  return (
    <div className="flex flex-col">
      {confirmDialogEl}
      <PanelHeader
        title="定时任务"
        hint="让专家到点主动干活，并把结果按你选的方式推送。"
        action={
          cronBlocked ? undefined : (
            <Button
              // 紧凑的次级按钮(窄屏 portal 进上下文行右侧);空态里已有「创建第一个定时任务」主按钮,
              // 页头不再放第二个同权重的黑按钮。
              variant="ghost"
              size="sm"
              className="oc-btn-tactile gap-1.5 rounded-lg px-2.5 text-muted hover:text-fg"
              onClick={() => (creating ? setCreating(false) : startCreate())}
            >
              {creating ? (
                <X size={14} strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
              )}
              {creating ? "取消" : "新建"}
            </Button>
          )
        }
      />

      {cronBlocked && (
        <EmptyState
          icon={Clock}
          title="这个会话组没有绑定工作项目"
          hint="定时任务按工作项目归属。切到「全部项目」或某个工作项目，就能查看和创建定时任务。"
          action={
            <Button variant="secondary" size="sm" onClick={() => setToken("all")}>
              查看全部项目的定时任务
            </Button>
          }
        />
      )}

      {!cronBlocked && creating && (
        <div className="px-4 pb-5">
          <Card className="overflow-visible">
            <div className="oc-code-shell-header flex items-center gap-2 rounded-t-xl px-4 py-2.5">
              <span className="oc-icon-badge oc-icon-badge-accent size-6 rounded-md" aria-hidden="true">
                <Clock size={12} strokeWidth={1.85} />
              </span>
              <span className="text-meta font-semibold text-fg">新建定时任务</span>
            </div>
            <CronForm
              key={`create-${formNonce}`}
              auth={auth}
              seed={createSeed}
              deliverSelect={deliverSelect}
              currentSessionKey={currentSessionKey}
              models={models}
              onCancel={() => setCreating(false)}
              onSaved={handleCreated}
            />
          </Card>
        </div>
      )}

      {err && jobs === null && (
        <div className="px-4 pb-2">
          <Alert
            tone="danger"
            density="compact"
            action={
              <Button size="sm" variant="secondary" onClick={refresh}>
                重试
              </Button>
            }
          >
            {err}
          </Alert>
        </div>
      )}

      {cronBlocked ? null : loading && jobs === null ? (
        <div className="px-4 pb-4">
          <ListSkeleton rows={3} />
        </div>
      ) : err && jobs === null ? null : total === 0 ? (
        <EmptyState
          icon={Clock}
          title="还没有定时任务"
          hint="到点让专家自动跑一件事，并把结果推给你。也可以在对话里直接说「每天 9 点推送…」。"
          action={
            <div className="flex flex-col items-start gap-3">
              <Button variant="primary" size="sm" onClick={() => startCreate()}>
                <Plus size={14} strokeWidth={1.75} />
                创建第一个定时任务
              </Button>
              {/* 预设:安静的次级按钮,一行排开,与标题同一左缘。 */}
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-meta text-faint">或从常用开始</span>
                {QUICK_PRESETS.map((p) => (
                  <Button
                    key={p.chip}
                    variant="secondary"
                    size="sm"
                    shape="pill"
                    className="font-normal"
                    onClick={() => startCreate(p.seed)}
                  >
                    {p.chip}
                  </Button>
                ))}
              </div>
            </div>
          }
        />
      ) : (
        <>
          {total > 8 && (
            <Toolbar
              search={query}
              onSearchChange={setQuery}
              searchPlaceholder="搜索任务标题 / 指令"
              debounceMs={150}
              sticky={false}
              // 安静表面:不画吸顶色带与底边线;计数是搜索框右侧的弱化等宽数字。
              className="border-b-0 bg-transparent px-4 pb-4 pt-0"
              actions={
                <span className="oc-badge-craft inline-flex items-center whitespace-nowrap rounded-full bg-hover px-2.5 py-0.5 text-caption font-medium tabular-nums text-muted">
                  {filtered.length} 个任务
                </span>
              }
            />
          )}
          <div className="flex flex-col gap-6 px-4 pb-4">
            {filtered.length === 0 ? (
              <div className="oc-surface-recessed flex flex-col items-start gap-3 rounded-xl p-4">
                <p className="text-body text-muted">没有匹配「{query.trim()}」的任务</p>
                <Button variant="secondary" size="sm" onClick={() => setQuery("")}>
                  清除筛选
                </Button>
              </div>
            ) : (
              <>
                {/* overflow-visible:编辑表单的保存条在窄屏要吸底(overflow-hidden 的祖先会让 sticky 失效);
                    圆角由行自己的 first/last 圆角补齐。 */}
                {activeJobs.length > 0 && <ListGroup className="overflow-visible">{activeJobs.map(renderJob)}</ListGroup>}
                {restJobs.length > 0 && (
                  <section>
                    {/* 折叠分组的组头即开关:与 GroupHeading 同字号,计数弱化等宽。 */}
                    <Button
                      variant="ghost"
                      size="sm"
                      className="oc-btn-tactile -ml-2 gap-1.5 rounded-lg px-2 text-sm font-semibold tracking-tight text-fg"
                      aria-expanded={restOpen}
                      onClick={() => setShowRest((v) => !v)}
                    >
                      <ChevronRight
                        size={14}
                        strokeWidth={1.75}
                        aria-hidden="true"
                        className={cn(
                          "text-faint transition-transform duration-150 motion-reduce:transition-none",
                          restOpen && "rotate-90",
                        )}
                      />
                      已停用 / 已完成 <span className="font-normal tabular-nums text-faint">· {restJobs.length}</span>
                    </Button>
                    {restOpen && <ListGroup className="mt-2 overflow-visible">{restJobs.map(renderJob)}</ListGroup>}
                  </section>
                )}
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}

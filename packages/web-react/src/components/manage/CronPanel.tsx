import {
  CalendarCheck,
  ChevronRight,
  Clock,
  History,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import {
  type FormEvent,
  type SetStateAction,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, apiErrorMessage } from "../../lib/api";
import {
  buildSchedule,
  cronHuman,
  describeNextRun,
  FRIENDLY_SCHEDULE_MODE_LABELS,
  formatShanghaiTimeInLocal,
  MONTHDAY_OPTIONS,
  type ScheduleMode,
  scheduleToPreset,
  WEEKDAY_OPTIONS,
} from "../../lib/cron";
import { useProjectScope } from "../../hooks/useProjectScope";
import type { AuthSession, CronJob, CronRunRecord, CronRunStatus } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  ListGroup,
  ListRow,
  ListSkeleton,
  PanelHeader,
  Select,
  StatusDot,
  Switch,
  Textarea,
  TimeAgo,
  Toolbar,
  useConfirm,
  useToast,
} from "../ui";

/**
 * 送达方式。hint 常驻在表单里 —— 「仅记录」这个词用户无从判断结果去了哪里。
 * `fallback`：拉不到 /api/cron/channels 时是否进兜底列表。Telegram 不进 —— 个人版用户侧没有
 * Telegram 绑定入口，偏好页的「Telegram 通知」开关也已随 settings 审计 SET-05 一并移除，把它写死
 * 摆出来等于承诺一件做不到的事；只有后端明确下发 available 才展示，hint 也不再引导去一个不存在的开关。
 * 存量 deliver=telegram 的任务仍按这里的 label 回显、编辑时仍可保留原值（见 deliverOptions 补项）。
 */
const DELIVER_OPTIONS = [
  {
    value: "webchat",
    label: "网页对话",
    hint: "结果会作为一条新消息出现在网页对话里。",
    fallback: true,
  },
  {
    value: "telegram",
    label: "Telegram",
    hint: "结果推送到 Telegram。",
    fallback: false,
  },
  {
    value: "local",
    label: "仅记录",
    hint: "只写进专家的记录，不会主动通知你。",
    fallback: true,
  },
] as const;

export const FALLBACK_DELIVER_SELECT: Array<{ value: string; label: string }> = DELIVER_OPTIONS.filter(
  (o) => o.fallback,
).map((o) => ({ value: o.value, label: o.label }));

export function deliverCopy(value: string): { label: string; hint?: string } {
  return DELIVER_OPTIONS.find((o) => o.value === value) ?? { label: value };
}

const WEEKDAY_SELECT = WEEKDAY_OPTIONS.map((o) => ({ value: String(o.value), label: o.label }));
const MONTHDAY_SELECT = MONTHDAY_OPTIONS.map((o) => ({ value: String(o.value), label: o.label }));

/**
 * 时区/计时口径说明**常驻**（按 mode 换措辞）。改造前它只在 daily/weekly/advanced 下出现，
 * 切到「某时一次」时凭空消失 —— 而那一档恰恰是唯一读设备本地时钟的，最需要解释。
 */
const MODE_HINT: Record<ScheduleMode, string> = {
  daily: "按北京时间（服务时区）执行。",
  weekdays: "每周一至周五按北京时间（服务时区）执行。",
  weekly: "按北京时间（服务时区）执行。",
  monthly: "每月指定日期按北京时间（服务时区）执行（若当月不足该日则跳过）。",
  hourly: "按固定小时步进循环执行（北京时间整点基准）。",
  advanced: "按北京时间（服务时区）执行。",
  once: "按你设备的本地时间选择，保存时自动换算成北京时间。",
  after: "从现在开始计时。",
};

/** 未填完 ≠ 填错：这两句走 faint 引导语气，不进 danger。 */
const INCOMPLETE_HINT: Partial<Record<ScheduleMode, string>> = {
  once: "选择日期时间后即可创建。",
  advanced: "填写 Cron 表达式后即可创建。",
};

const CRON_EXAMPLES = [
  { cron: "*/30 * * * *", label: "每 30 分钟" },
  { cron: "0 9 1 * *", label: "每月 1 号 9:00" },
  { cron: "0 18 * * 5", label: "每周五 18:00" },
];

/** 空态预设：把「我该写什么」一并解决，点一下就是填好的表单。 */
const QUICK_PRESETS: { chip: string; seed: FormSeed }[] = [
  {
    chip: "每天 9:00 日报",
    seed: {
      mode: "daily",
      time: "09:00",
      label: "每日早报",
      prompt: "汇总我昨天的进展与今天要做的事，简明推送给我。",
    },
  },
  {
    chip: "每周一 10:00 周报",
    seed: {
      mode: "weekly",
      time: "10:00",
      weekday: 1,
      label: "每周汇总",
      prompt: "汇总本周进展、风险与下周计划，整理成周报推送给我。",
    },
  },
  {
    chip: "每 30 分钟检查一次",
    seed: {
      mode: "advanced",
      cron: "*/30 * * * *",
      label: "定时检查",
      prompt: "检查一次我关注的更新，有变化再告诉我。",
    },
  },
];

/**
 * 任务的三态。改造前「停用」与「一次性已跑完」都是一个灰开关，用户从没关过它却发现
 * 开关是关的，界面上也没有「已完成」的说法 —— 只能猜是不是出错了。
 */
export type JobStatus = "active" | "paused" | "done";

/** MetaLine 的同款样式(MetaLine 渲染 <div>,行在 <button> 里只能放短语内容,故用 <span> 复刻)。 */
const META_CLASS = "oc-meta flex min-w-0 items-center gap-x-1.5 gap-y-0.5 text-meta tabular-nums text-faint";

export function jobStatus(job: CronJob): JobStatus {
  if (job.enabled !== false) return "active";
  // 一次性任务触发后由后端自动停用（cron.ts）：跑过 = 已完成，不是被人按停的。
  if (job.oneshot && job.lastRunAt) return "done";
  return "paused";
}

export const STATUS_META = {
  active: { label: "启用中", tone: "success" },
  paused: { label: "已停用", tone: "neutral" },
  done: { label: "已完成", tone: "accent" },
} as const satisfies Record<JobStatus, { label: string; tone: "success" | "neutral" | "accent" }>;

export function jobTitle(job: CronJob): string {
  return job.label || job.prompt || "未命名任务";
}

/** 读屏 aria-label / 确认弹窗标题统一截断口径 —— 无标题任务会把整段 prompt 塞进标题。 */
export function shortTitle(s: string, max = 20): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function deliverLabel(v: string): string {
  return deliverCopy(v).label;
}

export const CRON_RUN_STATUS_META: Record<
  CronRunStatus,
  { label: string; shortLabel: string; tone: "success" | "neutral" | "danger" }
> = {
  succeeded: { label: "成功", shortLabel: "最近成功", tone: "success" },
  silent: { label: "静默完成", shortLabel: "最近静默", tone: "neutral" },
  failed: { label: "执行失败", shortLabel: "最近失败", tone: "danger" },
};

export function formatCronDuration(ms?: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return rem > 0 ? `${mins}分${rem}秒` : `${mins}分`;
}

function formatRunClock(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export interface CronRunHistoryState {
  loading: boolean;
  error: string | null;
  runs: CronRunRecord[] | null;
}

export function CronRunHistoryPanel({
  jobId,
  state,
  onRefresh,
  testId,
}: {
  jobId: string;
  state: CronRunHistoryState;
  onRefresh: () => void;
  testId?: string;
}) {
  return (
    <div
      data-testid={testId ?? `cron-history-panel-${jobId}`}
      className="flex flex-col gap-2 rounded-xl border border-border/70 bg-bg/60 p-3 text-caption"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-muted">最近执行记录</span>
        <button
          type="button"
          onClick={onRefresh}
          disabled={state.loading}
          aria-label="刷新执行记录"
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-caption text-faint transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
        >
          <RefreshCw size={11} className={cn(state.loading && "animate-spin")} aria-hidden="true" />
          刷新
        </button>
      </div>
      {state.loading && state.runs === null ? (
        <div className="flex flex-col gap-1.5">
          <div className="h-8 animate-pulse rounded-lg bg-hover/70" />
          <div className="h-8 animate-pulse rounded-lg bg-hover/50" />
        </div>
      ) : state.error ? (
        <div className="flex items-center justify-between gap-2 rounded-lg bg-danger-soft/60 px-2.5 py-2 text-danger">
          <span className="min-w-0 truncate">{state.error}</span>
          <button
            type="button"
            onClick={onRefresh}
            className="shrink-0 font-medium underline underline-offset-2"
          >
            重试
          </button>
        </div>
      ) : !state.runs || state.runs.length === 0 ? (
        <p className="py-1 text-faint">暂无执行记录，可点击「立即试跑」验证指令效果。</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {state.runs.map((run) => {
            const stMeta = CRON_RUN_STATUS_META[run.status] ?? CRON_RUN_STATUS_META.failed;
            return (
              <li
                key={run.id}
                data-cron-run-item={run.id}
                className="flex flex-col gap-1 rounded-lg border border-border/60 bg-surface/90 px-2.5 py-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                  <div className="flex items-center gap-1.5">
                    <StatusDot tone={stMeta.tone} />
                    <span
                      className={cn(
                        "font-medium",
                        run.status === "failed" ? "text-danger" : "text-fg",
                      )}
                    >
                      {stMeta.label}
                    </span>
                    <span className="rounded bg-hover px-1.5 py-0.5 text-caption text-muted">
                      {run.trigger === "manual" ? "试跑" : "定时"}
                    </span>
                    <span className="tabular-nums text-faint">
                      耗时 {formatCronDuration(run.durationMs)}
                    </span>
                  </div>
                  <span className="tabular-nums text-faint">
                    <TimeAgo value={run.finishedAt} /> · {formatRunClock(run.finishedAt)}
                  </span>
                </div>
                {run.status === "failed" && run.error ? (
                  <p className="line-clamp-2 break-words text-danger">{run.error}</p>
                ) : run.summary ? (
                  <p className="line-clamp-2 break-words text-muted">{run.summary}</p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** `datetime-local` 的 `min`：设备本地此刻，`YYYY-MM-DDTHH:mm`（该控件不认时区与秒）。 */
function localDateTimeMin(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}T${p(now.getHours())}:${p(now.getMinutes())}`;
}

/**
 * 下次执行：相对时间 + 精确时刻**都直接可见**。改造前精确时刻只塞在 `title` 里 ——
 * 触屏永远看不到、键盘聚焦不到、读屏基本不读，等于只给鼠标用户。
 */
export function NextRunMeta({ nextRunAt }: { nextRunAt: string | number | null | undefined }) {
  const desc = describeNextRun(nextRunAt, Date.now());
  const exact = desc.title ? <span className="tabular-nums text-faint">（{desc.title.slice(5)}）</span> : null;
  if (desc.kind === "future") {
    return (
      <span className="tabular-nums text-muted">
        {desc.label} <TimeAgo value={nextRunAt} tooltip={false} /> {exact}
      </span>
    );
  }
  if (desc.kind === "overdue") {
    // 语义色只给圆点,文字保持弱化色(规格 §5:状态 = 圆点 + 文字)。
    return (
      <span data-cron-overdue="" className="inline-flex items-center gap-1.5 tabular-nums text-muted">
        <StatusDot tone="warning" />
        {desc.label}
      </span>
    );
  }
  if (desc.kind === "soon") {
    return (
      <span className="tabular-nums text-muted">
        {desc.label} {exact}
      </span>
    );
  }
  return <span className="tabular-nums text-faint">{desc.label}</span>;
}

/** 表单预填种子：空态预设 chip 与「再跑一次」共用。 */
export type FormSeed = {
  mode?: ScheduleMode;
  time?: string;
  weekday?: number;
  monthday?: number;
  everyHours?: number;
  minute?: number;
  minutes?: number;
  at?: string;
  cron?: string;
  label?: string;
  prompt?: string;
  deliver?: string;
};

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
export function CronPanel({ auth }: { auth: AuthSession }) {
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
        toast(apiErrorMessage(e, "操作失败"), "error");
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
        toast(apiErrorMessage(e, "删除失败"), "error");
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
                {job.resume === "origin-session" && <span>续跑本对话</span>}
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

/**
 * 新建 / 编辑共用表单。编辑态（传入 job）：预填全部字段；schedule 能还原成
 * 每天/每周 预设就还原，否则落高级 cron（并给出解释与「改用友好模式」出口）。
 * 送达方式与一次性属性同样可改；把一次性改回重复时若任务已因触发被自动停用，
 * 会随保存一并重新启用。
 *
 * 失败一律**内联**报在本表单底部（发起它的容器内）：改造前错误被扔到面板顶部的
 * 顶层 Alert 里，列表一长就在视口之外，用户只会觉得「点了没反应」。
 */
export interface CronProjectOption {
  id: string;
  name?: string | null;
  key?: string | null;
  archivedAt?: number | null;
}

export function CronForm({
  auth,
  job,
  seed,
  deliverSelect,
  onCancel,
  onSaved,
  onDelete,
  deleteDisabled,
  simplified = false,
  projects,
  defaultBoardProjectId,
  formId,
  hideActions = false,
  onSubmitStateChange,
  submitRef,
}: {
  auth: AuthSession;
  job?: CronJob;
  seed?: FormSeed | null;
  deliverSelect: Array<{ value: string; label: string }>;
  onCancel: () => void;
  /** 创建时后端可能不回显 job（此时给 null，由调用方走后台对账补齐）。 */
  onSaved: (saved: CronJob | null) => void;
  /** 编辑态的删除入口(OCV5-360:删除从行内挪进编辑表单底部,危险操作在左、保存在右)。 */
  onDelete?: () => void;
  deleteDisabled?: boolean;
  /** 精简友好模式：用清晰胶囊切换周期并收纳次要项，适合「我的任务」新建/编辑弹窗。 */
  simplified?: boolean;
  /** 可选的工作项目列表（用于选择「固定项目」时显式指定归属项目）。 */
  projects?: ReadonlyArray<CronProjectOption>;
  /** 默认选中的工作项目 ID（例如任务看板当前活跃项目，优先于聊天侧全局工作项目）。 */
  defaultBoardProjectId?: string | null;
  /** 外部 Modal footer 绑定表单标识（与 hideActions 配合固定底栏提交按钮）。 */
  formId?: string;
  /** 当外部 Modal 使用固定 footer 渲染操作按钮时隐藏表单内联操作行。 */
  hideActions?: boolean;
  /** 向外同步提交态与可提交状态，供 Modal 固定底栏驱动 loading / disabled。 */
  onSubmitStateChange?: (state: { busy: boolean; canSubmit: boolean }) => void;
  /** 向外暴露显式提交触发器，供 Modal 固定底栏按钮直接触发表单提交。 */
  submitRef?: React.MutableRefObject<(() => void) | null>;
}) {
  const editing = !!job;
  const scheduleModeGroupName = useId();
  const preset = editing ? scheduleToPreset(job?.schedule) : null;
  /** 编辑态且还原不出友好预设（一次性/复杂 cron）：要给解释，不能把人直接扔进裸表达式。 */
  const unrestorable = editing && !preset;

  const initialMode: ScheduleMode =
    seed?.mode ?? (editing ? (preset?.mode ?? "advanced") : "daily");
  const [mode, setMode] = useState<ScheduleMode>(initialMode);
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(initialMode === "advanced");
  const [time, setTime] = useState(
    seed?.time ?? (preset && "time" in preset ? preset.time : "09:00"),
  );
  const [weekday, setWeekday] = useState(
    seed?.weekday ?? (preset?.mode === "weekly" ? preset.weekday : 1),
  );
  const [monthday, setMonthday] = useState(
    seed?.monthday ?? (preset?.mode === "monthly" ? preset.monthday : 1),
  );
  const [everyHours, setEveryHours] = useState(
    seed?.everyHours ?? (preset?.mode === "hourly" ? preset.everyHours : 2),
  );
  const [hourlyMinute, setHourlyMinute] = useState(
    seed?.minute ?? (preset?.mode === "hourly" ? preset.minute : 0),
  );
  const [minutes, setMinutes] = useState(seed?.minutes ?? 10);
  const [at, setAt] = useState(seed?.at ?? "");
  const [cron, setCron] = useState(seed?.cron ?? job?.schedule ?? "0 9 * * *");
  const [advOneshot, setAdvOneshot] = useState(editing ? !!job?.oneshot : false);
  const [label, setLabel] = useState(seed?.label ?? job?.label ?? "");
  const [prompt, setPrompt] = useState(seed?.prompt ?? job?.prompt ?? "");
  const [deliver, setDeliver] = useState(seed?.deliver ?? job?.deliver ?? "webchat");
  const [projectMode, setProjectMode] = useState<"follow_session" | "fixed">(
    job?.projectMode === "fixed" ? "fixed" : "follow_session",
  );
  const { scope, workProjects } = useProjectScope();
  const availableProjects = useMemo(
    () => (projects ?? workProjects).filter((p) => !p.archivedAt),
    [projects, workProjects],
  );
  const [fixedProjectId, setFixedProjectId] = useState<string>(() => {
    const candidates = [
      job?.boardProjectId,
      defaultBoardProjectId,
      scope.workProject?.id,
      availableProjects[0]?.id,
    ];
    for (const id of candidates) {
      if (typeof id === "string" && id.trim()) return id;
    }
    return "";
  });

  useEffect(() => {
    if (fixedProjectId && availableProjects.some((p) => p.id === fixedProjectId)) return;
    if (job?.boardProjectId && fixedProjectId === job.boardProjectId) return;
    const nextId =
      (defaultBoardProjectId && availableProjects.some((p) => p.id === defaultBoardProjectId)
        ? defaultBoardProjectId
        : null) ??
      (scope.workProject?.id && availableProjects.some((p) => p.id === scope.workProject?.id)
        ? scope.workProject.id
        : null) ??
      availableProjects[0]?.id ??
      "";
    if (nextId !== fixedProjectId) setFixedProjectId(nextId);
  }, [availableProjects, defaultBoardProjectId, fixedProjectId, job?.boardProjectId, scope.workProject?.id]);

  const fixedProjectOptions = useMemo(() => {
    const opts = availableProjects.map((p) => {
      const base = p.name || p.key || p.id;
      const duplicated =
        Boolean(p.name) &&
        availableProjects.some((other) => other.id !== p.id && other.name === p.name);
      return {
        value: p.id,
        label: duplicated && p.key ? `${base} (${p.key})` : base,
      };
    });
    if (fixedProjectId && !opts.some((o) => o.value === fixedProjectId)) {
      opts.push({ value: fixedProjectId, label: `${fixedProjectId}（已归档或不存在）` });
    }
    return opts;
  }, [availableProjects, fixedProjectId]);

  const hasFixableProject = availableProjects.length > 0 || Boolean(fixedProjectId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 还没填 ≠ 填错：这两种状态以前共用同一个灰色文本槽，切到「某时一次」还没输入
  // 就先弹「请选择日期时间」，把引导写成了报错。
  const incomplete = (mode === "once" && !at.trim()) || (mode === "advanced" && !cron.trim());

  // 实时把当前表单解析成 { 人类可读, cron, 是否一次性 }；非法时给出原因。
  const preview = useMemo(() => {
    try {
      const built = buildSchedule(mode, {
        time,
        weekday,
        monthday,
        everyHours,
        minute: hourlyMinute,
        minutes,
        at,
        cron,
        oneshot: advOneshot,
      });
      const human = cronHuman(built.schedule);
      return {
        ok: true as const,
        schedule: built.schedule,
        human,
        oneshot: built.oneshot,
        // cronHuman 解析不了就原样回退 —— 这时预览与用户刚敲的一字不差，看起来像「已确认」，
        // 实际是解析失败，必须换成 warning 语气点破。
        unparsed: human.trim() === built.schedule.trim(),
      };
    } catch (e) {
      return { ok: false as const, msg: (e as Error).message };
    }
  }, [mode, time, weekday, monthday, everyHours, hourlyMinute, minutes, at, cron, advOneshot]);

  const usesBeijingClock =
    mode === "daily" || mode === "weekdays" || mode === "weekly" || mode === "monthly";
  const localTimePreview = useMemo(
    () => (usesBeijingClock ? formatShanghaiTimeInLocal(time) : null),
    [time, usesBeijingClock],
  );

  /** 排程非法时错误贴在**出错的那个控件**下（Field.error 自动接 aria-invalid/describedby）。 */
  const scheduleError = !incomplete && !preview.ok ? preview.msg : undefined;
  const resolvedBoardProjectId = projectMode === "fixed" ? fixedProjectId || null : null;
  const canSubmit =
    prompt.trim().length > 0 && preview.ok && (projectMode !== "fixed" || Boolean(resolvedBoardProjectId));

  const submitForm = async () => {
    if (busy) return;
    const text = prompt.trim();
    if (!text) return setError("请填写内容 / 指令");
    if (!preview.ok) return setError(preview.msg);
    if (projectMode === "fixed" && !resolvedBoardProjectId) {
      return setError("请选择一个未归档的工作项目");
    }
    setBusy(true);
    setError(null);
    try {
      if (editing && job) {
        const nextLabel = label.trim();
        const patch: Record<string, unknown> = {
          schedule: preview.schedule,
          prompt: text,
          label: nextLabel,
          deliver,
          oneshot: preview.oneshot,
          projectMode,
          boardProjectId: resolvedBoardProjectId,
        };
        // 停用中的一次性任务两种重新启用场景：
        //  ① 改回重复 —— 它多半是触发后被后端自动停用的（既有行为）；
        //  ② 已跑完（有 lastRunAt）又改了时间 —— 用户就是要它再跑一次，
        //     不重新启用的话保存完仍是停用态，新时间永远不会到达，界面上却看不出异常。
        const reEnable =
          job.enabled === false && !!job.oneshot && (!preview.oneshot || !!job.lastRunAt);
        if (reEnable) patch.enabled = true;
        await api.updateCron(auth, job.id, patch);
        onSaved({
          ...job,
          schedule: preview.schedule,
          prompt: text,
          label: nextLabel,
          deliver,
          oneshot: preview.oneshot,
          projectMode,
          boardProjectId: resolvedBoardProjectId,
          enabled: reEnable ? true : job.enabled,
          // 排程变了，旧的 nextRunAt 一定是错的；由调用方的后台对账回填。
          nextRunAt: undefined,
        });
      } else {
        const res = await api.createCron(auth, {
          schedule: preview.schedule,
          prompt: text,
          label: label.trim() || undefined,
          deliver,
          oneshot: preview.oneshot,
          projectMode,
          boardProjectId: resolvedBoardProjectId,
        });
        onSaved(res.job ?? null);
      }
    } catch (e) {
      setError(apiErrorMessage(e, editing ? "保存失败" : "创建失败"));
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void submitForm();
  };

  if (submitRef) {
    submitRef.current = () => {
      void submitForm();
    };
  }

  useEffect(() => {
    onSubmitStateChange?.({ busy, canSubmit });
  }, [busy, canSubmit, onSubmitStateChange]);

  const deliverHint = deliverCopy(deliver).hint;
  const deliverOptions = deliverSelect.some((o) => o.value === deliver)
    ? deliverSelect
    : [...deliverSelect, { value: deliver, label: deliverCopy(deliver).label }];

  return (
    <form id={formId} onSubmit={submit} className="flex flex-col gap-3 px-4 py-3.5">
      {/* 飞行中锁住输入：否则用户在请求途中改了字段，不知道存进去的是哪一版。 */}
      <fieldset disabled={busy} className="flex min-w-0 flex-col gap-3">
        {simplified && (
          <div className="flex flex-col gap-1.5">
            <span className="text-caption font-medium text-muted">执行周期</span>
            <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="执行周期">
              {FRIENDLY_SCHEDULE_MODE_LABELS.map((opt) => {
                const selected = mode === opt.value;
                return (
                  <label
                    key={opt.value}
                    className={cn(
                      "inline-flex cursor-pointer items-center rounded-lg border px-2.5 py-1.5 text-caption font-medium transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring [@media(hover:none)]:min-h-11",
                      selected
                        ? "border-accent/40 bg-accent-soft text-accent"
                        : "border-border bg-surface text-muted hover:border-border-strong hover:text-fg",
                    )}
                  >
                    <input
                      type="radio"
                      name={scheduleModeGroupName}
                      value={opt.value}
                      checked={selected}
                      onChange={() => {
                        setMode(opt.value);
                        setAdvancedOpen(false);
                      }}
                      className="sr-only"
                    />
                    {opt.label}
                  </label>
                );
              })}
            </div>
          </div>
        )}
        {/* 窄屏两列网格(360px 下不横向溢出、控件等宽对齐);≥sm 回到按内容取宽的一行。 */}
        <div data-cron-schedule-fields="" className="grid grid-cols-2 items-start gap-3 sm:flex sm:flex-wrap">
          {!simplified && (
            <Field label="时间" className="min-w-0 sm:w-44">
              <Select
                value={mode}
                onValueChange={(v) => {
                  const next = v as ScheduleMode;
                  setMode(next);
                  setAdvancedOpen(next === "advanced");
                }}
                options={
                  mode === "advanced"
                    ? [
                        ...FRIENDLY_SCHEDULE_MODE_LABELS,
                        { value: "advanced", label: "高级 Cron（下方已展开）" },
                      ]
                    : FRIENDLY_SCHEDULE_MODE_LABELS
                }
                inputSize="sm"
              />
            </Field>
          )}
          {(mode === "daily" || mode === "weekdays" || mode === "weekly" || mode === "monthly") && (
            <Field label="几点" className="min-w-0 sm:w-32" error={scheduleError}>
              <Input
                type="time"
                inputSize="sm"
                value={time}
                onChange={(e) => setTime(e.target.value)}
              />
            </Field>
          )}
          {mode === "weekly" && (
            <Field label="星期" className="min-w-0 sm:w-32">
              <Select
                value={String(weekday)}
                onValueChange={(v) => setWeekday(Number(v))}
                options={WEEKDAY_SELECT}
                inputSize="sm"
              />
            </Field>
          )}
          {mode === "monthly" && (
            <Field label="每月几号" className="min-w-0 sm:w-32">
              <Select
                aria-label="每月几号"
                data-testid="cron-monthday-select"
                value={String(monthday)}
                onValueChange={(v) => setMonthday(Number(v))}
                options={MONTHDAY_SELECT}
                inputSize="sm"
              />
            </Field>
          )}
          {mode === "hourly" && (
            <>
              <Field label="每隔几小时" className="min-w-0 sm:w-28" error={scheduleError}>
                <Input
                  type="number"
                  aria-label="每隔几小时"
                  data-testid="cron-every-hours-input"
                  min={1}
                  max={23}
                  inputSize="sm"
                  value={everyHours}
                  onChange={(e) => setEveryHours(Number(e.target.value))}
                />
              </Field>
              <Field label="第几分" className="min-w-0 sm:w-24">
                <Input
                  type="number"
                  aria-label="第几分"
                  data-testid="cron-hourly-minute-input"
                  min={0}
                  max={59}
                  inputSize="sm"
                  value={hourlyMinute}
                  onChange={(e) => setHourlyMinute(Number(e.target.value))}
                />
              </Field>
            </>
          )}
          {mode === "after" && (
            <Field label="分钟后" className="min-w-0 sm:w-28" error={scheduleError}>
              <Input
                type="number"
                min={1}
                inputSize="sm"
                value={minutes}
                onChange={(e) => setMinutes(Number(e.target.value))}
              />
            </Field>
          )}
          {mode === "once" && (
            <Field label="日期时间" className="col-span-2 min-w-0 sm:w-52" error={scheduleError}>
              <Input
                type="datetime-local"
                inputSize="sm"
                value={at}
                // 原生选择器直接把过去的时刻灰掉，而不是选完再被「该时间已过去」打回。
                min={localDateTimeMin()}
                onChange={(e) => setAt(e.target.value)}
              />
            </Field>
          )}
        </div>

        <p className="text-caption text-faint">{MODE_HINT[mode]}</p>

        {/* 高级 Cron 折叠项：覆盖 95% 常见场景的友好预设在前，自定义 5 段 Cron 收进折叠区 */}
        <details
          data-testid="cron-advanced-details"
          open={advancedOpen}
          onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}
          className="rounded-xl border border-border/65 bg-bg/45 px-3 py-2"
        >
          <summary className="flex cursor-pointer select-none items-center justify-between gap-2 text-caption font-medium text-muted">
            <span>高级 Cron（自定义 5 段表达式）</span>
            {mode === "advanced" && (
              <span className="rounded bg-accent-soft px-1.5 py-0.5 text-caption font-medium text-accent">
                当前生效
              </span>
            )}
          </summary>
          <div className="mt-2.5 flex flex-col gap-2.5 border-t border-border/60 pt-2.5">
            <div className="grid grid-cols-2 items-start gap-3 sm:flex sm:flex-wrap">
              <Field
                label="Cron 表达式"
                className="min-w-0 sm:w-44"
                hint="分 时 日 月 周"
                error={mode === "advanced" ? scheduleError : undefined}
              >
                <Input
                  inputSize="sm"
                  data-testid="cron-advanced-input"
                  value={cron}
                  onChange={(e) => {
                    setCron(e.target.value);
                    if (mode !== "advanced") setMode("advanced");
                  }}
                  placeholder="0 9 * * 1"
                  className="font-mono"
                />
              </Field>
              {/* 不用 <label> 包 Switch:Radix Switch 是 <button>,label 的点击转发对它无效
                  (点文字不会切换,是假的可点区),名字由 aria-label 承载即可。 */}
              <span className="flex select-none items-center gap-2 self-end pb-2 text-body text-fg">
                <Switch
                  checked={advOneshot}
                  onCheckedChange={(checked) => {
                    setAdvOneshot(checked);
                    if (mode !== "advanced") setMode("advanced");
                  }}
                  aria-label="一次性"
                />
                一次性
              </span>
              {mode !== "advanced" ? (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  data-testid="cron-use-advanced"
                  className="self-end"
                  onClick={() => setMode("advanced")}
                >
                  使用此表达式
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="cron-back-friendly"
                  className="self-end text-muted"
                  onClick={() => {
                    setMode(job?.oneshot ? "once" : "daily");
                    setAdvancedOpen(false);
                  }}
                >
                  切回友好模式
                </Button>
              )}
            </div>

            <div className="oc-surface-recessed flex flex-wrap items-center gap-1.5 rounded-xl px-3 py-2">
              <span className="mr-0.5 text-caption font-medium text-muted">常用表达式</span>
              {CRON_EXAMPLES.map((ex) => (
                <Button
                  key={ex.cron}
                  type="button"
                  variant="secondary"
                  size="sm"
                  shape="pill"
                  className="font-normal"
                  onClick={() => {
                    setCron(ex.cron);
                    setMode("advanced");
                  }}
                >
                  {ex.label}
                </Button>
              ))}
            </div>
          </div>
        </details>

        {unrestorable && mode === "advanced" && (
          <Alert
            tone="info"
            density="compact"
            action={
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  if (job?.oneshot) {
                    setMode("once");
                    setAt("");
                  } else {
                    setMode("daily");
                  }
                }}
              >
                改用友好模式
              </Button>
            }
          >
            这个任务按具体日期或复杂规则创建，只能用 Cron 表达式展示。
          </Alert>
        )}

        <Field label="标题（可选）">
          <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="周报提醒" />
        </Field>
        <Field label="内容 / 指令" required>
          <Textarea
            rows={3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="到点要专家做什么，例如：汇总本周进展并推送给我"
            className="resize-y"
          />
        </Field>
        <Field label="送达方式" hint={deliverHint}>
          <Select
            value={deliver}
            onValueChange={setDeliver}
            options={deliverOptions}
            inputSize="sm"
            className="sm:w-52"
          />
        </Field>
        {simplified ? (
          <details className="rounded-xl border border-border/65 bg-bg/45 px-3 py-2">
            <summary className="cursor-pointer select-none text-caption font-medium text-muted">
              更多设置（归属项目）
            </summary>
            <div className="flex flex-col gap-3 pt-2.5">
              <Field
                label="项目归属"
                hint={
                  !hasFixableProject
                    ? "当前暂无可用的工作项目，请先在任务看板创建项目后才可固定归属。"
                    : projectMode === "fixed"
                      ? "固定到选定工作项目；项目被归档或删除后，任务会暂停并记录原因。"
                      : "随会话移动：由触发时的当前项目决定。"
                }
              >
                <Select
                  aria-label="项目归属"
                  data-testid="cron-project-mode-select"
                  value={projectMode}
                  onValueChange={(v) => setProjectMode(v as "follow_session" | "fixed")}
                  options={[
                    { value: "follow_session", label: "随会话移动" },
                    {
                      value: "fixed",
                      label: hasFixableProject ? "固定工作项目" : "固定工作项目（暂无可用项目）",
                      disabled: !hasFixableProject,
                    },
                  ]}
                  inputSize="sm"
                  className="sm:w-56"
                />
              </Field>
              {projectMode === "fixed" && (
                <Field
                  label="归属工作项目"
                  hint={
                    fixedProjectOptions.length === 0
                      ? "暂无未归档的工作项目，请先创建项目或改用「随会话移动」。"
                      : undefined
                  }
                >
                  <Select
                    aria-label="归属工作项目"
                    data-testid="cron-fixed-project-select"
                    value={fixedProjectId}
                    onValueChange={setFixedProjectId}
                    disabled={fixedProjectOptions.length === 0}
                    options={
                      fixedProjectOptions.length > 0
                        ? fixedProjectOptions
                        : [{ value: "", label: "暂无可用项目" }]
                    }
                    inputSize="sm"
                    className="sm:w-56"
                  />
                </Field>
              )}
            </div>
          </details>
        ) : (
          <div className="flex flex-col gap-3">
            <Field
              label="项目"
              hint={
                !hasFixableProject
                  ? "当前暂无可用的工作项目，请先创建工作项目后才可固定归属。"
                  : projectMode === "fixed"
                    ? "固定到选定工作项目；项目被归档或删除后，任务会失败并记录原因，不会悄悄改到别的项目上。"
                    : "随会话移动：由触发它的那个会话当时所属的项目决定。"
              }
            >
              <Select
                aria-label="项目归属"
                data-testid="cron-project-mode-select"
                value={projectMode}
                onValueChange={(v) => setProjectMode(v as "follow_session" | "fixed")}
                options={[
                  { value: "follow_session", label: "随会话移动" },
                  {
                    value: "fixed",
                    label: hasFixableProject ? "固定工作项目" : "固定工作项目（暂无可用项目）",
                    disabled: !hasFixableProject,
                  },
                ]}
                inputSize="sm"
                className="sm:w-56"
              />
            </Field>
            {projectMode === "fixed" && (
              <Field
                label="归属工作项目"
                hint={
                  fixedProjectOptions.length === 0
                    ? "暂无未归档的工作项目，请先创建项目或改用「随会话移动」。"
                    : undefined
                }
              >
                <Select
                  aria-label="归属工作项目"
                  data-testid="cron-fixed-project-select"
                  value={fixedProjectId}
                  onValueChange={setFixedProjectId}
                  disabled={fixedProjectOptions.length === 0}
                  options={
                    fixedProjectOptions.length > 0
                      ? fixedProjectOptions
                      : [{ value: "", label: "暂无可用项目" }]
                  }
                  inputSize="sm"
                  className="sm:w-56"
                />
              </Field>
            )}
          </div>
        )}
      </fieldset>

      {/* <output>(隐含 role=status)+ aria-live:改排程时读屏用户能听到预览变化。
          用 <output> 而非 p[role=status] 是跟随仓内既有写法(ListSkeleton / AuthGate)。 */}
      <output
        aria-live="polite"
        className={cn(
          "flex items-start gap-2 rounded-xl px-3 py-2 text-caption tabular-nums",
          !incomplete && preview.ok && preview.unparsed
            ? "oc-callout oc-callout-warning"
            : "oc-surface-recessed",
        )}
      >
        {incomplete ? (
          <span className="text-faint">{INCOMPLETE_HINT[mode]}</span>
        ) : preview.ok ? (
          <>
            <CalendarCheck
              size={13}
              strokeWidth={1.85}
              aria-hidden="true"
              className={cn("mt-0.5 shrink-0", preview.unparsed ? "text-warning" : "text-accent")}
            />
            <span className={preview.unparsed ? "text-warning" : "text-muted"}>
              {preview.unparsed ? (
                <>
                  无法解析成自然语言，请确认这是你要的表达式：
                  <span className="font-mono font-medium text-fg">{preview.human}</span>
                </>
              ) : (
                <>
                  {editing ? "将改为：" : "将创建："}
                  <span className="font-medium text-fg">{preview.human}</span>
                  {localTimePreview && (
                    <span
                      data-testid="cron-local-time-preview"
                      className="ml-1.5 text-muted"
                    >
                      · {localTimePreview.label}
                    </span>
                  )}{" "}
                  · {preview.oneshot ? "只跑一次" : "重复执行"}
                </>
              )}
            </span>
          </>
        ) : null}
      </output>

      {error && (
        <Alert tone="danger" density="compact" onDismiss={() => setError(null)}>
          {error}
        </Alert>
      )}

      {/* 操作条：内联模式窄屏吸底；外部 Modal 传 hideActions 时由 Modal.footer 承载固定底栏。 */}
      {!hideActions && (
        <div
          data-cron-form-actions=""
          className="flex items-center gap-2 max-md:sticky max-md:bottom-0 max-md:z-[1] max-md:-mx-4 max-md:-mb-3.5 max-md:border-t max-md:border-border max-md:bg-surface/95 max-md:px-4 max-md:py-2 max-md:backdrop-blur-md"
        >
          {editing && onDelete && (
            <Button
              variant="ghost"
              size="sm"
              onClick={onDelete}
              disabled={busy || deleteDisabled}
              className="oc-btn-tactile -ml-2 gap-1.5 rounded-lg px-2.5 font-normal text-danger hover:bg-danger-soft"
            >
              <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
              删除任务
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={onCancel} disabled={busy} className="ml-auto">
            取消
          </Button>
          <Button type="submit" variant="primary" size="sm" loading={busy} disabled={!canSubmit}>
            {editing ? "保存修改" : "创建任务"}
          </Button>
        </div>
      )}
    </form>
  );
}

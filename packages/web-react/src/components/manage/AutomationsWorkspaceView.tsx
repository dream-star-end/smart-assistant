import {
  Activity,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  Bell,
  CalendarCheck,
  CalendarClock,
  ChevronsDown,
  CircleHelp,
  Clock,
  FileText,
  GitBranch,
  LogIn,
  MessageSquarePlus,
  Pencil,
  Plus,
  Radar,
  RotateCcw,
  Search,
  SearchX,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useProjectScope } from "../../hooks/useProjectScope";
import { api, apiErrorMessage } from "../../lib/api";
import { cronHuman } from "../../lib/cron";
import { PRODUCT_CAPABILITIES, type ProductFeatureId } from "../../lib/productCapabilities";
import type { AuthSession, CronJob } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Button,
  EmptyState,
  IconButton,
  Modal,
  ProjectScopeSelect,
  StatusDot,
  Switch,
  TimeAgo,
  Tooltip,
  useConfirm,
  useToast,
} from "../ui";
import { WorkspaceShellHeader } from "../ui/WorkspaceShellHeader";
import {
  CronForm,
  FALLBACK_DELIVER_SELECT,
  NextRunMeta,
  STATUS_META,
  deliverCopy,
  deliverLabel,
  jobStatus,
  jobTitle,
  shortTitle,
  type FormSeed,
} from "./CronPanel";

export interface AutomationsWorkspaceViewProps {
  auth: AuthSession | null;
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
  onAskInChat?: (text: string) => void;
  onOpenHelp?: (featureId: ProductFeatureId) => void;
  onRequireLogin?: () => void;
}

type AutomationFilter = "all" | "active" | "paused" | "templates";

const FILTER_TABS: ReadonlyArray<{ id: AutomationFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "active", label: "启用中" },
  { id: "paused", label: "已停用" },
  { id: "templates", label: "场景模板" },
];

const SMART_FLOW_PROMPT = `我想创建一个自然语言自动化任务，请你用工具（如 create_reminder）帮我一步编排并确认：

1. 先问我 2~3 个关键问题：要监测或定期处理的对象、触发频率/条件、以及我希望收到的简报格式与推送方式。
2. 信息确认后，帮我总结「自动化确认单」（触发周期、判断条件、输出内容与送达方式），等我回复确认后立即创建。

我想要自动化的事情：【例如：每天早上 9 点检查关注的行业动态与竞品更新，有实质变化时整理成 3 条要点推给我】`;

interface QuickTemplateItem {
  id: string;
  title: string;
  scheduleTag: string;
  description: string;
  icon: typeof Clock;
  seed: FormSeed;
}

const SCENARIO_TEMPLATES: ReadonlyArray<QuickTemplateItem> = [
  {
    id: "daily-brief",
    title: "每日早报 09:00",
    scheduleTag: "每天 09:00",
    description: "晨间自动整理昨日进展、今日待办与重点提醒。",
    icon: CalendarClock,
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
    title: "每周进展汇总",
    scheduleTag: "每周一 10:00",
    description: "定期盘点本周核心产出、风险阻塞与下周计划。",
    icon: FileText,
    seed: {
      mode: "weekly",
      weekday: 1,
      time: "10:00",
      label: "每周进展汇总",
      prompt: "汇总本周核心进展、待解决风险与下周重点计划，输出结构化周报推送给我。",
      deliver: "webchat",
    },
  },
  {
    id: "monitor-30m",
    title: "每 30 分钟变更监测",
    scheduleTag: "每 30 分钟",
    description: "周期巡检关注目标，仅在发现实质变化时主动提醒。",
    icon: Radar,
    seed: {
      mode: "advanced",
      cron: "*/30 * * * *",
      label: "周期变更监测",
      prompt: "检查我关注的目标与动态更新，对比上次状态；仅当出现重要变化时分析差异并提醒我。",
      deliver: "webchat",
    },
  },
  {
    id: "once-reminder",
    title: "一次性定时提醒",
    scheduleTag: "30 分钟后",
    description: "设定单个时间点提醒或跟进事项，执行完自动归档。",
    icon: Bell,
    seed: {
      mode: "after",
      minutes: 30,
      label: "定时提醒",
      prompt: "提醒我跟进当前待办事项，并简短列出需要确认的关键点。",
      deliver: "webchat",
    },
  },
];

/** 构建当前一周的日历条（一~日），用于 Manus 风格定时日程插图，真实标注今天。 */
function buildCurrentWeekDays() {
  const now = new Date();
  const dayOfWeek = now.getDay(); // 0 = Sun ... 6 = Sat
  const mondayOffset = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  const monday = new Date(now);
  monday.setDate(now.getDate() + mondayOffset);
  const labels = ["一", "二", "三", "四", "五", "六", "日"];
  const days = labels.map((weekday, idx) => {
    const d = new Date(monday);
    d.setDate(monday.getDate() + idx);
    return {
      weekday,
      date: d.getDate(),
      isToday:
        d.getFullYear() === now.getFullYear() &&
        d.getMonth() === now.getMonth() &&
        d.getDate() === now.getDate(),
    };
  });
  return {
    monthLabel: `${now.getMonth() + 1}月`,
    days,
  };
}

/**
 * Manus 2.0 风格 3 柱可视化自动化引导画廊（对标 `05a-automations.png`）：
 * 空态作为主视觉，有任务时可通过顶栏「场景模板」随时唤起。
 */
function AutomationOnboardingGallery({
  showStartCta,
  onPickSeed,
  onSmartFlow,
  onCreateBlank,
}: {
  showStartCta: boolean;
  onPickSeed: (seed: FormSeed) => void;
  onSmartFlow: () => void;
  onCreateBlank: () => void;
}) {
  const week = useMemo(() => buildCurrentWeekDays(), []);

  return (
    <div data-testid="automations-onboarding-gallery" className="flex flex-col items-center gap-7 py-2 sm:py-4">
      <div className="max-w-xl text-center">
        <h2 className="font-serif text-2xl font-normal tracking-tight text-fg sm:text-[28px] sm:leading-tight">
          创建你的第一个自动化
        </h2>
        <p className="mt-2 text-body leading-relaxed text-muted">
          用定时日程处理周期性工作、用周期监测追踪关键变化，或直接用自然语言描述条件，让智能体为你自动执行。
        </p>
      </div>

      {/* 3 柱带手工微 UI 流程插图的互动引导卡 */}
      <div className="grid w-full grid-cols-1 gap-4 lg:grid-cols-3">
        {/* 1. 定时日程（Schedule） */}
        <button
          type="button"
          data-testid="automation-pillar-schedule"
          onClick={() => onPickSeed(SCENARIO_TEMPLATES[1].seed)}
          className="oc-manus-skill-card group flex flex-col overflow-hidden text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5 border-b border-border/60 bg-bg/85 p-5 dark:bg-bg/60">
            {/* 顶部一周日历微卡 */}
            <div className="w-full max-w-[260px] rounded-xl border border-border bg-surface p-3 shadow-xs transition-transform duration-200 group-hover:-translate-y-0.5">
              <div className="flex items-center justify-between text-caption font-medium text-fg">
                <span>{week.monthLabel}</span>
                <span className="text-faint">周期日程</span>
              </div>
              <div className="mt-2 grid grid-cols-7 gap-1 text-center">
                {week.days.map((d) => (
                  <div key={d.weekday} className="flex flex-col items-center gap-1">
                    <span className="text-[10px] text-faint">{d.weekday}</span>
                    <span
                      className={cn(
                        "flex size-6 items-center justify-center rounded-full text-caption tabular-nums",
                        d.isToday
                          ? "bg-primary font-semibold text-primary-fg"
                          : "font-medium text-fg/85",
                      )}
                    >
                      {d.date}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <ChevronsDown size={15} strokeWidth={1.75} className="text-faint" aria-hidden="true" />

            {/* 底部微通知卡 */}
            <div className="w-full max-w-[260px] rounded-xl border border-border bg-surface p-3 shadow-xs">
              <div className="flex items-center gap-1.5 text-caption font-semibold text-fg">
                <Sparkles size={12} className="shrink-0 text-fg" aria-hidden="true" />
                <span className="truncate">到达设定时间 — 智能体开始整理汇总</span>
              </div>
              <div className="mt-2 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-border bg-bg/70 px-2 py-1 text-caption text-muted">
                <FileText size={11} className="shrink-0 text-accent" aria-hidden="true" />
                <span className="truncate font-mono text-[11px]">每周进展汇总.md</span>
              </div>
            </div>
          </div>

          <div className="bg-surface px-5 py-4">
            <h3 className="text-section font-semibold text-fg">定时日程</h3>
            <p className="mt-1 text-meta leading-relaxed text-muted">
              选定每天、每周或固定时刻，让智能体准时完成例行汇总与汇报。
            </p>
          </div>
        </button>

        {/* 2. 周期监测与巡检（Monitor） */}
        <button
          type="button"
          data-testid="automation-pillar-monitor"
          onClick={() => onPickSeed(SCENARIO_TEMPLATES[2].seed)}
          className="oc-manus-skill-card group flex flex-col overflow-hidden text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5 border-b border-border/60 bg-bg/85 p-5 dark:bg-bg/60">
            {/* 顶部状态监测微卡 */}
            <div className="w-full max-w-[260px] rounded-xl border border-border bg-surface p-3 shadow-xs transition-transform duration-200 group-hover:-translate-y-0.5">
              <div className="flex items-center gap-1.5">
                <span className="flex size-5 items-center justify-center rounded-md bg-success-soft text-success">
                  <Activity size={12} strokeWidth={2} aria-hidden="true" />
                </span>
                <span className="text-caption font-semibold text-fg">发现目标更新</span>
                <span className="size-1.5 rounded-full bg-danger" aria-hidden="true" />
              </div>
              <div className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg/70 px-2 py-1 text-caption text-muted">
                <Radar size={11} className="shrink-0 text-muted" aria-hidden="true" />
                <span>3 项变更摘要 · 有变化再提醒</span>
              </div>
            </div>

            <ChevronsDown size={15} strokeWidth={1.75} className="text-faint" aria-hidden="true" />

            {/* 底部微执行卡 */}
            <div className="w-full max-w-[260px] rounded-xl border border-border bg-surface p-3 shadow-xs">
              <div className="flex items-center gap-1.5 text-caption font-semibold text-fg">
                <Sparkles size={12} className="shrink-0 text-fg" aria-hidden="true" />
                <span className="truncate">自动分析差异并发送提醒</span>
              </div>
              <div className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg/70 px-2 py-1 text-caption text-muted">
                <Bell size={11} className="shrink-0 text-warning" aria-hidden="true" />
                <span>推送至网页对话</span>
              </div>
            </div>
          </div>

          <div className="bg-surface px-5 py-4">
            <h3 className="text-section font-semibold text-fg">周期监测与巡检</h3>
            <p className="mt-1 text-meta leading-relaxed text-muted">
              按设定的时间间隔自动巡检关注内容，发现关键更新时主动通知你。
            </p>
          </div>
        </button>

        {/* 3. 自然语言自动化（Smart Flow） */}
        <button
          type="button"
          data-testid="automation-pillar-smart-flow"
          onClick={onSmartFlow}
          className="oc-manus-skill-card group flex flex-col overflow-hidden text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5 border-b border-border/60 bg-bg/85 p-5 dark:bg-bg/60">
            {/* 顶部自定义条件白话规则卡 */}
            <div className="w-full max-w-[260px] rounded-xl border border-border bg-surface p-3 shadow-xs transition-transform duration-200 group-hover:-translate-y-0.5">
              <span className="inline-flex items-center gap-1 rounded-md bg-hover px-2 py-0.5 text-[10.5px] font-medium text-muted">
                <GitBranch size={10} aria-hidden="true" />
                自定义条件
              </span>
              <p className="mt-1.5 line-clamp-2 text-caption leading-relaxed text-fg/90">
                当关注动态或价格发生变化时，自动对比差异并推送更新简报。
              </p>
            </div>

            <ChevronsDown size={15} strokeWidth={1.75} className="text-faint" aria-hidden="true" />

            {/* 底部 4 节点微型流程图（监测更新 → 识别变化 ↓ 对比分析 → 推送简报） */}
            <div className="w-full max-w-[260px] rounded-xl border border-border bg-surface p-3 shadow-xs">
              <div className="flex flex-col gap-1.5 text-[10.5px] font-medium">
                <div className="flex items-center justify-between gap-1">
                  <span className="flex-1 rounded-md border border-border bg-bg/80 px-2 py-1 text-center text-fg">
                    监测更新
                  </span>
                  <ArrowRight size={11} className="shrink-0 text-faint" aria-hidden="true" />
                  <span className="flex-1 rounded-md border border-warning/30 bg-warning-soft/75 px-2 py-1 text-center text-warning">
                    识别变化
                  </span>
                </div>
                <div className="flex justify-end pr-8">
                  <ArrowDown size={11} className="text-faint" aria-hidden="true" />
                </div>
                <div className="flex items-center justify-between gap-1">
                  <span className="flex-1 rounded-md border border-success/30 bg-success-soft/75 px-2 py-1 text-center text-success">
                    推送简报
                  </span>
                  <ArrowLeft size={11} className="shrink-0 text-faint" aria-hidden="true" />
                  <span className="flex-1 rounded-md border border-border bg-bg/80 px-2 py-1 text-center text-fg">
                    对比分析
                  </span>
                </div>
              </div>
            </div>
          </div>

          <div className="bg-surface px-5 py-4">
            <div className="flex items-center gap-2">
              <h3 className="text-section font-semibold text-fg">自然语言自动化</h3>
              <span className="rounded-md bg-hover px-1.5 py-0.5 text-micro font-medium text-muted">
                对话编排
              </span>
            </div>
            <p className="mt-1 text-meta leading-relaxed text-muted">
              用日常白话说明何时触发、要做什么，智能体直接帮你配置完整任务。
            </p>
          </div>
        </button>
      </div>

      {/* 高频场景快捷模板卡 */}
      <div className="w-full">
        <div className="mb-2.5 flex items-center justify-between">
          <h3 className="text-meta font-semibold text-muted">常用场景快捷模板</h3>
          <span className="text-caption text-faint">点一下直接预填配置</span>
        </div>
        <div
          data-testid="automation-quick-templates"
          className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4"
        >
          {SCENARIO_TEMPLATES.map((tpl) => {
            const Icon = tpl.icon;
            return (
              <button
                key={tpl.id}
                type="button"
                onClick={() => onPickSeed(tpl.seed)}
                className="oc-manus-skill-card group flex flex-col gap-2 p-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex size-7 items-center justify-center rounded-lg bg-hover text-fg">
                    <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
                  </span>
                  <span className="rounded-md bg-hover px-1.5 py-0.5 text-caption font-medium tabular-nums text-muted">
                    {tpl.scheduleTag}
                  </span>
                </div>
                <div className="text-body font-semibold text-fg">{tpl.title}</div>
                <p className="line-clamp-2 text-caption leading-relaxed text-muted">
                  {tpl.description}
                </p>
              </button>
            );
          })}
        </div>
      </div>

      {showStartCta && (
        <Button
          variant="primary"
          onClick={onCreateBlank}
          className="oc-btn-tactile h-10 rounded-xl px-6 text-body font-medium"
        >
          <Plus size={15} strokeWidth={2} aria-hidden="true" />
          开始创建自动化
        </Button>
      )}
    </div>
  );
}

/**
 * 「自动化」全屏工作区（对标 Manus 2.0 `05a-automations.png`）：
 * - 顶栏：左侧「自动化」+ 轻计数；右侧分段筛选（全部/启用中/已停用/场景模板）+ 紧凑项目范围 + 搜索框 +「+ 新建自动化」+ 帮助钮；
 * - 空态 & 场景模板态：Manus 3 柱可视化微 UI 引导画廊 + 4 张高频场景模板卡；
 * - 任务管理态：宽屏卡片网格展示人类可读计划、下次执行倒计时、送达方式胶囊、三态徽章、一键开关、编辑/删除弹窗，100% 复用真实 `/api/cron*`。
 */
export function AutomationsWorkspaceView({
  auth,
  onOpenMobileNav,
  sidebarCollapsed,
  onExpandSidebar,
  sessionUnreadCount,
  onAskInChat,
  onOpenHelp,
  onRequireLogin,
}: AutomationsWorkspaceViewProps) {
  const { scope, setToken } = useProjectScope();
  const cronBlocked = scope.kind === "chat" && !scope.workProject;
  const boardProjectId = scope.kind === "ungrouped" ? "none" : scope.workProject?.id;

  const [jobs, setJobs] = useState<CronJob[] | null>(null);
  const [loading, setLoading] = useState(Boolean(auth));
  const [err, setErr] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [filter, setFilter] = useState<AutomationFilter>("all");
  const [query, setQuery] = useState("");
  const [deliverSelect, setDeliverSelect] = useState(FALLBACK_DELIVER_SELECT);
  const [pendingIds, setPendingIds] = useState<string[]>([]);

  // 新建 / 编辑弹窗状态
  const [modalState, setModalState] = useState<{
    open: boolean;
    job?: CronJob;
    seed?: FormSeed | null;
    nonce: number;
  }>({ open: false, nonce: 0 });

  const [confirmDialog, confirmDialogEl] = useConfirm();
  const toast = useToast();
  const mounted = useRef(true);
  const epoch = useRef(0);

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
    if (!auth) {
      setLoading(false);
      commitJobs(null);
      return;
    }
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
      .then((list) => {
        if (alive) commitJobs(list);
      })
      .catch((e) => {
        if (alive) setErr(apiErrorMessage(e, "加载自动化任务失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, boardProjectId, commitJobs, cronBlocked, reload]);

  useEffect(() => {
    if (!auth) return;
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

  const reconcile = useCallback(async () => {
    if (!auth || cronBlocked) return;
    const ticket = (epoch.current += 1);
    try {
      const fresh = await api.listCron(auth, boardProjectId ? { boardProjectId } : undefined);
      if (mounted.current && epoch.current === ticket) setJobs(fresh);
    } catch {
      // 静默对账，保留乐观态
    }
  }, [auth, boardProjectId, cronBlocked]);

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

  const handleToggle = useCallback(
    async (job: CronJob) => {
      if (!auth) return;
      const next = job.enabled === false;
      const name = shortTitle(jobTitle(job));
      markPending(job.id, true);
      patchJob(job.id, { enabled: next, nextRunAt: next ? undefined : null });
      try {
        await api.updateCron(auth, job.id, { enabled: next });
        toast(next ? `已启用「${name}」` : `已停用「${name}」`, "success");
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
      if (!auth) return;
      const name = shortTitle(jobTitle(job));
      const ok = await confirmDialog({
        title: `删除自动化「${name}」？`,
        body: "删除后该任务不再执行，且无法恢复。",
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

  const handleSmartFlow = useCallback(() => {
    if (onAskInChat) {
      onAskInChat(SMART_FLOW_PROMPT);
    } else {
      openCreateModal(SCENARIO_TEMPLATES[2].seed);
    }
  }, [onAskInChat, openCreateModal]);

  const handleSaved = useCallback(
    (saved: CronJob | null, isEdit: boolean) => {
      setModalState((cur) => ({ open: false, nonce: cur.nonce }));
      if (isEdit && saved) {
        patchJob(saved.id, saved);
        toast("已保存修改", "success");
      } else {
        if (saved) {
          commitJobs((cur) => (cur ? [...cur, saved] : [saved]));
        }
        toast("已创建自动化任务", "success");
        if (filter === "templates") setFilter("all");
      }
      void reconcile();
    },
    [commitJobs, filter, patchJob, reconcile, toast],
  );

  const total = jobs?.length ?? 0;
  const activeCount = useMemo(
    () => (jobs ?? []).filter((j) => jobStatus(j) === "active").length,
    [jobs],
  );

  const visibleJobs = useMemo(() => {
    if (!jobs || filter === "templates") return [];
    const needle = query.trim().toLowerCase();
    return jobs.filter((job) => {
      const st = jobStatus(job);
      if (filter === "active" && st !== "active") return false;
      if (filter === "paused" && st === "active") return false;
      if (needle) {
        const hay = `${job.label ?? ""} ${job.prompt ?? ""} ${cronHuman(job.schedule)} ${job.schedule ?? ""}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
  }, [jobs, filter, query]);

  const showGallery = filter === "templates" || (!loading && !err && !cronBlocked && total === 0);

  return (
    <div
      data-testid="automations-workspace"
      data-product-feature={PRODUCT_CAPABILITIES.schedules.id}
      className="flex min-h-0 flex-1 flex-col bg-bg"
    >
      {confirmDialogEl}

      <WorkspaceShellHeader
        onOpenMobileNav={onOpenMobileNav}
        sidebarCollapsed={sidebarCollapsed}
        onExpandSidebar={onExpandSidebar}
        sessionUnreadCount={sessionUnreadCount}
        contentClassName="gap-x-3"
      >
        {/* 左侧：自动化标题 + 轻计数 */}
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-title font-semibold tracking-tight text-fg">自动化</h1>
          {auth && !loading && total > 0 && (
            <span
              data-testid="automations-count-badge"
              className="hidden shrink-0 items-center rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted sm:inline-flex"
            >
              {activeCount > 0 ? `${activeCount} 个启用中` : `共 ${total} 个`}
            </span>
          )}
        </div>

        {/* 右侧：分段筛选（lg+）+ 搜索（md+）+ 对话创建 + 深色「+ 新建自动化」+ 帮助 */}
        <div className="ml-auto flex min-w-0 items-center gap-2">
          {auth && !cronBlocked && (
            <div
              role="tablist"
              aria-label="自动化视图筛选"
              className="hidden items-center gap-0.5 rounded-lg border border-border/80 bg-surface p-0.5 lg:flex"
            >
              {FILTER_TABS.map((t) => {
                const selected = filter === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => setFilter(t.id)}
                    className={cn(
                      "rounded-md px-2.5 py-1 text-caption font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                      selected
                        ? "bg-sidebar-active text-fg"
                        : "text-muted hover:text-fg",
                    )}
                  >
                    {t.label}
                  </button>
                );
              })}
            </div>
          )}

          {auth && !cronBlocked && (
            <div className="relative hidden w-44 md:block xl:w-52">
              <Search
                size={14}
                strokeWidth={1.75}
                aria-hidden="true"
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint"
              />
              <input
                type="search"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  if (filter === "templates" && e.target.value.trim()) setFilter("all");
                }}
                placeholder="搜索自动化"
                aria-label="搜索自动化"
                className="h-8 w-full rounded-lg border border-border bg-surface pl-8 pr-7 text-body text-fg outline-none transition-colors placeholder:text-faint hover:border-border-strong focus:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
              />
              {query && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setQuery("")}
                  className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-faint hover:bg-hover hover:text-fg"
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {auth && !cronBlocked && onAskInChat && (
            <button
              type="button"
              onClick={handleSmartFlow}
              className="oc-btn-tactile hidden h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 text-body font-medium text-fg outline-none transition-colors hover:border-border-strong hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring sm:inline-flex"
            >
              <MessageSquarePlus size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>用对话创建</span>
            </button>
          )}

          {auth && !cronBlocked && (
            <button
              type="button"
              data-testid="automations-create-btn"
              onClick={() => openCreateModal()}
              className="oc-btn-tactile inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-primary px-3 text-body font-medium text-primary-fg shadow-xs outline-none transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
            >
              <Plus size={14} strokeWidth={2} aria-hidden="true" />
              <span>新建自动化</span>
            </button>
          )}

          {onOpenHelp && (
            <Tooltip content="怎么用" side="bottom">
              <IconButton
                size="sm"
                shape="square"
                aria-label="怎么用"
                onClick={() => onOpenHelp(PRODUCT_CAPABILITIES.schedules.id)}
                className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg"
              >
                <CircleHelp size={16} strokeWidth={1.65} aria-hidden="true" />
              </IconButton>
            </Tooltip>
          )}
        </div>
      </WorkspaceShellHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[1080px] flex-col gap-5 px-4 py-5 sm:px-6 sm:py-6">
          {!auth ? (
            <div className="mx-auto mt-6 w-full max-w-md rounded-2xl border border-border bg-surface p-2">
              <EmptyState
                icon={LogIn}
                title="登录后即可创建与管理自动化"
                hint="定时日程、周期巡检与自动提醒都需要登录后才能配置与执行。"
                action={
                  onRequireLogin ? (
                    <Button variant="primary" onClick={onRequireLogin}>
                      去登录
                    </Button>
                  ) : undefined
                }
              />
            </div>
          ) : (
            <>
              {/* 紧凑工具条：项目作用范围 + 中小屏分段筛选 & 搜索（确保 375px 零横向溢出） */}
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div
                  role="tablist"
                  aria-label="移动端自动化视图筛选"
                  className="flex flex-wrap items-center gap-1 lg:hidden"
                >
                  {FILTER_TABS.map((t) => {
                    const selected = filter === t.id;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        onClick={() => setFilter(t.id)}
                        className={cn(
                          "oc-btn-tactile min-h-8 rounded-lg px-2.5 py-1 text-body outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                          selected
                            ? "bg-sidebar-active font-medium text-fg"
                            : "text-muted hover:bg-hover hover:text-fg",
                        )}
                      >
                        {t.label}
                      </button>
                    );
                  })}
                </div>

                <div className="flex flex-1 flex-wrap items-center justify-end gap-2">
                  <div className="flex h-8 items-center gap-1.5 rounded-lg border border-border/80 bg-surface px-2.5 text-caption text-muted">
                    <span className="shrink-0 text-faint">项目范围</span>
                    <ProjectScopeSelect
                      id="automations-scope-select"
                      className="w-auto min-w-0 max-w-[150px]"
                    />
                  </div>
                  {!cronBlocked && onAskInChat && (
                    <button
                      type="button"
                      onClick={handleSmartFlow}
                      className="oc-btn-tactile inline-flex min-h-8 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 text-caption font-medium text-fg sm:hidden [@media(hover:none)]:min-h-11"
                    >
                      <MessageSquarePlus size={13} aria-hidden="true" />
                      <span>对话创建</span>
                    </button>
                  )}
                </div>

                {/* 移动端/平板 <md 全宽搜索框 */}
                {!cronBlocked && (
                  <div className="relative w-full md:hidden">
                    <Search
                      size={15}
                      strokeWidth={1.75}
                      aria-hidden="true"
                      className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint"
                    />
                    <input
                      type="search"
                      value={query}
                      onChange={(e) => {
                        setQuery(e.target.value);
                        if (filter === "templates" && e.target.value.trim()) setFilter("all");
                      }}
                      placeholder="搜索自动化标题或指令"
                      aria-label="移动端搜索自动化"
                      className="h-11 w-full rounded-xl border border-border bg-surface pl-9 pr-9 text-base text-fg outline-none transition-colors placeholder:text-faint focus:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
                    />
                    {query && (
                      <button
                        type="button"
                        aria-label="清空移动端搜索"
                        onClick={() => setQuery("")}
                        className="absolute right-2 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-lg text-faint hover:bg-hover hover:text-fg"
                      >
                        <X size={14} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                )}
              </div>

              {cronBlocked ? (
                <div className="rounded-2xl border border-border bg-surface py-6">
                  <EmptyState
                    icon={Clock}
                    title="这个会话组没有绑定工作项目"
                    hint="自动化任务按工作项目归属。切到「全部项目」或某个工作项目，就能查看和创建自动化任务。"
                    action={
                      <Button variant="secondary" size="sm" onClick={() => setToken("all")}>
                        查看全部项目的自动化
                      </Button>
                    }
                  />
                </div>
              ) : err && jobs === null ? (
                <Alert
                  tone="danger"
                  density="compact"
                  action={
                    <Button size="sm" variant="secondary" onClick={() => setReload((n) => n + 1)}>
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
                      className="h-[144px] animate-pulse rounded-2xl border border-border bg-surface/80"
                    />
                  ))}
                </div>
              ) : showGallery ? (
                <AutomationOnboardingGallery
                  showStartCta={total === 0}
                  onPickSeed={(seed) => openCreateModal(seed)}
                  onSmartFlow={handleSmartFlow}
                  onCreateBlank={() => openCreateModal()}
                />
              ) : visibleJobs.length === 0 ? (
                <div className="rounded-2xl border border-border bg-surface py-6">
                  <EmptyState
                    icon={SearchX}
                    title="没有匹配的自动化任务"
                    hint={
                      query.trim()
                        ? `没有标题或指令包含「${query.trim()}」的任务。`
                        : filter === "active"
                          ? "当前没有启用中的自动化任务。"
                          : "当前没有已停用或已完成的任务。"
                    }
                    action={
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          setQuery("");
                          setFilter("all");
                        }}
                      >
                        查看全部任务
                      </Button>
                    }
                  />
                </div>
              ) : (
                <ul
                  data-testid="automations-job-grid"
                  className="grid grid-cols-1 gap-3.5 lg:grid-cols-2"
                >
                  {visibleJobs.map((job) => {
                    const status = jobStatus(job);
                    const meta = STATUS_META[status];
                    const title = jobTitle(job);
                    const name = shortTitle(title);
                    const human = job.schedule ? cronHuman(job.schedule) : "";
                    const busy = pendingIds.includes(job.id);

                    return (
                      <li
                        key={job.id}
                        data-automation-card={job.id}
                        className="oc-manus-skill-card flex flex-col justify-between gap-3.5 p-4"
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="flex min-w-0 flex-1 items-start gap-3">
                            <span
                              aria-hidden="true"
                              className={cn(
                                "mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl border border-border/70",
                                status === "active"
                                  ? "bg-hover text-fg"
                                  : status === "done"
                                    ? "bg-success-soft/70 text-success"
                                    : "bg-bg text-faint",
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
                                  data-automation-status={status}
                                  className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-hover px-2 py-0.5 text-caption font-medium text-muted"
                                >
                                  <StatusDot tone={meta.tone} />
                                  <span>{meta.label}</span>
                                </span>
                              </div>

                              {/* 人类可读执行计划 + 下次执行倒计时 */}
                              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-body tabular-nums">
                                {human && <span className="font-medium text-fg">{human}</span>}
                                {status === "active" && (
                                  <span className="text-meta">
                                    <NextRunMeta nextRunAt={job.nextRunAt} />
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>

                          {/* 右上角一键开关 / 再跑一次 */}
                          <div className="flex shrink-0 items-center">
                            {status === "done" ? (
                              <Button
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

                        {/* 指令摘要 */}
                        {job.label && job.prompt && job.prompt !== job.label && (
                          <p className="line-clamp-2 text-meta leading-relaxed text-muted">
                            {job.prompt}
                          </p>
                        )}

                        {/* 底部元信息胶囊与操作按钮 */}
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
                            {job.heartbeat && (
                              <span className="inline-flex items-center rounded-md bg-hover px-2 py-0.5 font-medium text-muted">
                                心跳探针
                              </span>
                            )}
                            {job.resume === "origin-session" && (
                              <span className="inline-flex items-center rounded-md bg-hover px-2 py-0.5 font-medium text-muted">
                                续跑本对话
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
                          </div>

                          <div className="flex shrink-0 items-center gap-1">
                            <Button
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
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}
        </div>
      </div>

      {/* 新建 / 编辑自动化弹窗（100% 复用 CronForm 校验与提交逻辑） */}
      {auth && modalState.open && (
        <Modal
          open={modalState.open}
          onOpenChange={(next) => {
            if (!next) setModalState((cur) => ({ open: false, nonce: cur.nonce }));
          }}
          title={modalState.job ? "编辑自动化任务" : "新建自动化任务"}
          description="配置执行时间、指令与送达方式，智能体将按计划自动运行。"
          size="lg"
          bodyClassName="p-0"
        >
          <CronForm
            key={`${modalState.job?.id ?? "new"}-${modalState.nonce}`}
            auth={auth}
            job={modalState.job}
            seed={modalState.seed}
            deliverSelect={deliverSelect}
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

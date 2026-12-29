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
  History,
  LogIn,
  MessageSquarePlus,
  Pencil,
  Play,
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
  type MutableRefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, apiErrorMessage } from "../../lib/api";
import { cronHuman } from "../../lib/cron";
import { PRODUCT_CAPABILITIES, type ProductFeatureId } from "../../lib/productCapabilities";
import { userFacingError } from "../../lib/userErrorView";
import { useUnsavedChangesGuard } from "../../hooks/useUnsavedChangesGuard";
import type { AuthSession, CronJob } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Button,
  EmptyState,
  IconButton,
  Modal,
  StatusDot,
  Switch,
  type TabItem,
  Tabs,
  TimeAgo,
  Tooltip,
  WorkspacePageShell,
  useConfirm,
  useToast,
} from "../ui";
import {
  CRON_RUN_STATUS_META,
  CronForm,
  CronRunHistoryPanel,
  type CronRunHistoryState,
  FALLBACK_DELIVER_SELECT,
  NextRunMeta,
  STATUS_META,
  deliverCopy,
  deliverLabel,
  formatCronDuration,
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
  currentSessionKey?: string | null;
}

type AutomationFilter = "all" | "active" | "paused" | "templates";

const FILTER_TABS: TabItem[] = [
  { value: "all", label: "全部" },
  { value: "active", label: "启用中" },
  { value: "paused", label: "已停用" },
  { value: "templates", label: "场景模板" },
];

const SMART_FLOW_PROMPT = `我想创建一个自然语言自动化任务，请你帮我一步编排并确认：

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
    title: "每小时变更监测",
    scheduleTag: "每小时",
    description: "周期巡检关注目标，仅在发现实质变化时主动提醒。",
    icon: Radar,
    seed: {
      mode: "hourly",
      everyHours: 1,
      minute: 0,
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
        <h2 className="font-serif text-2xl font-normal tracking-tight text-fg sm:text-3xl sm:leading-tight">
          创建你的第一个自动化
        </h2>
        <p className="mt-2 text-body leading-relaxed text-muted">
          用定时日程处理周期性工作、用周期监测追踪关键变化，或直接用自然语言描述条件，让专家为你自动执行。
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
                    <span className="text-caption text-faint">{d.weekday}</span>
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
                <span className="truncate">到达设定时间 — 专家开始整理汇总</span>
              </div>
              <div className="mt-2 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-border bg-bg/70 px-2 py-1 text-caption text-muted">
                <FileText size={11} className="shrink-0 text-accent" aria-hidden="true" />
                <span className="truncate font-mono text-caption">每周进展汇总.md</span>
              </div>
            </div>
          </div>

          <div className="bg-surface px-5 py-4">
            <h3 className="text-section font-semibold text-fg">定时日程</h3>
            <p className="mt-1 text-meta leading-relaxed text-muted">
              选定每天、每周或固定时刻，让专家准时完成例行汇总与汇报。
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
                <StatusDot tone="danger" />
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
              <span className="inline-flex items-center gap-1 rounded-md bg-hover px-2 py-0.5 text-caption font-medium text-muted">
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
              <div className="flex flex-col gap-1.5 text-caption font-medium">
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
              用日常白话说明何时触发、要做什么，专家直接帮你配置完整任务。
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
        <Button variant="primary" size="md" onClick={onCreateBlank}>
          <Plus size={15} strokeWidth={2} aria-hidden="true" />
          开始创建自动化
        </Button>
      )}
    </div>
  );
}

function AutomationJobCardHeader({
  job,
  status,
  title,
  name,
  human,
  busy,
  onToggle,
  onReRunOnce,
}: {
  job: CronJob;
  status: ReturnType<typeof jobStatus>;
  title: string;
  name: string;
  human: string;
  busy: boolean;
  onToggle: () => void;
  onReRunOnce: () => void;
}) {
  const meta = STATUS_META[status];
  return (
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

      <div className="flex shrink-0 items-center">
        {status === "done" ? (
          <Button
            variant="secondary"
            size="sm"
            onClick={onReRunOnce}
            className="gap-1.5 [@media(hover:none)]:min-h-11"
          >
            <RotateCcw size={13} strokeWidth={1.75} aria-hidden="true" />
            再跑一次
          </Button>
        ) : (
          <Switch
            checked={status === "active"}
            disabled={busy}
            onCheckedChange={onToggle}
            aria-label={`启用「${name}」`}
          />
        )}
      </div>
    </div>
  );
}

function AutomationJobMetaBadges({
  job,
  status,
}: {
  job: CronJob;
  status: ReturnType<typeof jobStatus>;
}) {
  const latestRunMeta = job.lastRunStatus ? CRON_RUN_STATUS_META[job.lastRunStatus] : null;
  return (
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
          静默巡检（有变化再提醒）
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
      {latestRunMeta && (
        <span
          data-automation-last-run-status={job.lastRunStatus}
          className="inline-flex items-center gap-1 font-medium text-muted"
        >
          <StatusDot tone={latestRunMeta.tone} />
          <span>{latestRunMeta.shortLabel}</span>
          {job.lastRunDurationMs != null && (
            <span className="tabular-nums text-faint">
              ({formatCronDuration(job.lastRunDurationMs)})
            </span>
          )}
        </span>
      )}
    </div>
  );
}

function AutomationJobCardFooter({
  job,
  status,
  name,
  busy,
  rowRunning,
  historyOpen,
  onRunNow,
  onToggleHistory,
  onEdit,
  onDelete,
}: {
  job: CronJob;
  status: ReturnType<typeof jobStatus>;
  name: string;
  busy: boolean;
  rowRunning: boolean;
  historyOpen: boolean;
  onRunNow: () => void;
  onToggleHistory: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
      <AutomationJobMetaBadges job={job} status={status} />

      <div className="flex shrink-0 flex-wrap items-center gap-1">
        <Button
          variant="ghost"
          size="sm"
          loading={rowRunning}
          disabled={busy || rowRunning}
          aria-label={`立即试跑「${name}」`}
          data-automation-run-now={job.id}
          onClick={onRunNow}
          className="h-7 gap-1 rounded-lg px-2 text-caption text-muted hover:text-fg [@media(hover:none)]:min-h-11"
        >
          {!rowRunning && <Play size={12} strokeWidth={1.75} aria-hidden="true" />}
          {rowRunning ? "试跑中…" : "立即试跑"}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={historyOpen}
          aria-label={`查看「${name}」执行记录`}
          data-automation-history-toggle={job.id}
          onClick={onToggleHistory}
          className="h-7 gap-1 rounded-lg px-2 text-caption text-muted hover:text-fg [@media(hover:none)]:min-h-11"
        >
          <History size={12} strokeWidth={1.75} aria-hidden="true" />
          记录
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          aria-label={`编辑「${name}」`}
          onClick={onEdit}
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
          onClick={onDelete}
          className="h-7 gap-1 rounded-lg px-2 text-caption text-faint hover:bg-danger-soft hover:text-danger [@media(hover:none)]:min-h-11"
        >
          <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
          删除
        </Button>
      </div>
    </div>
  );
}

function AutomationJobCard({
  job,
  busy,
  rowRunning,
  historyOpen,
  historyState,
  onToggle,
  onReRunOnce,
  onRunNow,
  onToggleHistory,
  onLoadHistory,
  onEdit,
  onDelete,
}: {
  job: CronJob;
  busy: boolean;
  rowRunning: boolean;
  historyOpen: boolean;
  historyState: CronRunHistoryState;
  onToggle: () => void;
  onReRunOnce: () => void;
  onRunNow: () => void;
  onToggleHistory: () => void;
  onLoadHistory: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const status = jobStatus(job);
  const title = jobTitle(job);
  const name = shortTitle(title);
  const human = job.schedule ? cronHuman(job.schedule) : "";
  return (
    <li
      data-automation-card={job.id}
      className="oc-manus-skill-card flex flex-col justify-between gap-3.5 p-4"
    >
      <AutomationJobCardHeader
        job={job}
        status={status}
        title={title}
        name={name}
        human={human}
        busy={busy}
        onToggle={onToggle}
        onReRunOnce={onReRunOnce}
      />

      {job.label && job.prompt && job.prompt !== job.label && (
        <p className="line-clamp-2 text-meta leading-relaxed text-muted">{job.prompt}</p>
      )}

      {job.lastRunStatus === "failed" && (
        <div
          data-automation-last-error={job.id}
          className="rounded-lg border border-danger/25 bg-danger-soft/60 px-2.5 py-1.5 text-caption text-danger"
        >
          上次执行失败：{userFacingError(job.lastRunError, "请展开执行记录排查原因")}
        </div>
      )}

      <AutomationJobCardFooter
        job={job}
        status={status}
        name={name}
        busy={busy}
        rowRunning={rowRunning}
        historyOpen={historyOpen}
        onRunNow={onRunNow}
        onToggleHistory={onToggleHistory}
        onEdit={onEdit}
        onDelete={onDelete}
      />

      {historyOpen && (
        <div className="border-t border-border/60 pt-3">
          <CronRunHistoryPanel jobId={job.id} state={historyState} onRefresh={onLoadHistory} />
        </div>
      )}
    </li>
  );
}

function AutomationEditModal({
  auth,
  modalState,
  cronFormState,
  cronFormSubmitRef,
  pendingIds,
  deliverSelect,
  currentSessionKey,
  onClose,
  onDelete,
  onDirty,
  onSubmitStateChange,
  onSaved,
}: {
  auth: AuthSession;
  modalState: { open: boolean; job?: CronJob; seed?: FormSeed | null; nonce: number };
  cronFormState: { busy: boolean; canSubmit: boolean };
  cronFormSubmitRef: MutableRefObject<(() => void) | null>;
  pendingIds: string[];
  deliverSelect: { value: string; label: string }[];
  currentSessionKey?: string | null;
  onClose: () => void;
  onDelete: (job: CronJob) => void;
  onDirty: () => void;
  onSubmitStateChange: (next: { busy: boolean; canSubmit: boolean }) => void;
  onSaved: (saved: CronJob | null, isEdit: boolean) => void;
}) {
  return (
    <Modal
      open={modalState.open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={modalState.job ? "编辑自动化任务" : "新建自动化任务"}
      description="配置执行时间、指令与送达方式，专家将按计划自动运行。"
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
              onClick={() => onDelete(modalState.job!)}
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
            onClick={onClose}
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
      <div onInput={onDirty} onChange={onDirty}>
        <CronForm
          key={`${modalState.job?.id ?? "new"}-${modalState.nonce}`}
          auth={auth}
          job={modalState.job}
          seed={modalState.seed}
          deliverSelect={deliverSelect}
          currentSessionKey={currentSessionKey}
          hideActions
          onSubmitStateChange={onSubmitStateChange}
          submitRef={cronFormSubmitRef}
          onCancel={onClose}
          onSaved={(saved) => onSaved(saved, Boolean(modalState.job))}
          onDelete={modalState.job ? () => onDelete(modalState.job!) : undefined}
          deleteDisabled={modalState.job ? pendingIds.includes(modalState.job.id) : false}
        />
      </div>
    </Modal>
  );
}

/**
 * 「自动化」全屏工作区（对标 Manus 2.0 `05a-automations.png`）：
 * - 顶栏：左侧「自动化」+ 轻计数；右侧分段筛选（全部/启用中/已停用/场景模板）+ 搜索框 +「+ 新建自动化」+ 帮助钮；
 * - 空态 & 场景模板态：Manus 3 柱可视化微 UI 引导画廊 + 4 张高频场景模板卡；
 * - 任务管理态：宽屏卡片网格展示人类可读计划、下次执行倒计时、送达方式胶囊、三态徽章、一键开关、编辑/删除弹窗，100% 复用真实 `/api/cron*`。
 */
export function AutomationsWorkspaceView({
  auth, onOpenMobileNav, sidebarCollapsed, onExpandSidebar,
  sessionUnreadCount, onAskInChat, onOpenHelp, onRequireLogin, currentSessionKey,
}: AutomationsWorkspaceViewProps) {
  const [jobs, setJobs] = useState<CronJob[] | null>(null);
  const [loading, setLoading] = useState(Boolean(auth));
  const [err, setErr] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [filter, setFilter] = useState<AutomationFilter>("all");
  const [query, setQuery] = useState("");
  const [deliverSelect, setDeliverSelect] = useState(FALLBACK_DELIVER_SELECT);
  const [pendingIds, setPendingIds] = useState<string[]>([]);
  const [runningIds, setRunningIds] = useState<string[]>([]);
  const [openHistoryIds, setOpenHistoryIds] = useState<string[]>([]);
  const [historyByJob, setHistoryByJob] = useState<Record<string, CronRunHistoryState>>({});
  const [modalDirty, setModalDirty] = useState(false);

  // 新建 / 编辑弹窗状态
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
  const guardModalClose = useUnsavedChangesGuard(modalState.open && modalDirty, confirmDialog, {
    title: "放弃未保存的自动化配置？",
    body: "当前自动化任务配置尚未保存，关闭后将丢失本次修改。",
  });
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
    void reload;
    if (!auth) {
      setLoading(false);
      commitJobs(null);
      return;
    }
    let alive = true;
    setLoading(true);
    setErr(null);
    api
      .listCron(auth)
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
  }, [auth, commitJobs, reload]);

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
    if (!auth) return;
    const ticket = (epoch.current += 1);
    try {
      const fresh = await api.listCron(auth);
      if (mounted.current && epoch.current === ticket) setJobs(fresh);
    } catch {
      // 静默对账，保留乐观态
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
      if (!auth) return;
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
      if (!auth || runningIds.includes(job.id)) return;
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
          lastRunAt: new Date(run.startedAt).toISOString(),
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
        toast(apiErrorMessage(e, "操作失败", "toast"), "error");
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
        toast(apiErrorMessage(e, "删除失败", "toast"), "error");
      } finally {
        if (mounted.current) markPending(job.id, false);
      }
    },
    [auth, commitJobs, confirmDialog, markPending, toast],
  );

  const openCreateModal = useCallback((seed?: FormSeed) => {
    setModalDirty(false);
    setModalState((cur) => ({
      open: true,
      job: undefined,
      seed: seed ?? null,
      nonce: cur.nonce + 1,
    }));
  }, []);

  const openEditModal = useCallback((job: CronJob, seed?: FormSeed) => {
    setModalDirty(false);
    setModalState((cur) => ({
      open: true,
      job,
      seed: seed ?? null,
      nonce: cur.nonce + 1,
    }));
  }, []);

  const closeModal = useCallback(() => {
    if (cronFormState.busy) return;
    void guardModalClose(() => {
      setModalDirty(false);
      setModalState((cur) => ({ open: false, nonce: cur.nonce }));
    });
  }, [cronFormState.busy, guardModalClose]);

  const handleSmartFlow = useCallback(() => {
    if (onAskInChat) {
      onAskInChat(SMART_FLOW_PROMPT);
    } else {
      openCreateModal(SCENARIO_TEMPLATES[2].seed);
    }
  }, [onAskInChat, openCreateModal]);

  const handleSaved = useCallback(
    (saved: CronJob | null, isEdit: boolean) => {
      setModalDirty(false);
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

  const showGallery = filter === "templates" || (!loading && !err && total === 0);

  return (
    <WorkspacePageShell
      data-testid="automations-workspace"
      data-product-feature={PRODUCT_CAPABILITIES.schedules.id}
      title="自动化"
      count={
        auth && !loading && total > 0 ? (
          <span
            data-testid="automations-count-badge"
            className="hidden shrink-0 items-center rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted sm:inline-flex"
          >
            {activeCount > 0 ? `${activeCount} 个启用中` : `共 ${total} 个`}
          </span>
        ) : undefined
      }
      onOpenMobileNav={onOpenMobileNav}
      sidebarCollapsed={sidebarCollapsed}
      onExpandSidebar={onExpandSidebar}
      sessionUnreadCount={sessionUnreadCount}
      maxWidth="wide"
      headerRight={
        <>
          {auth && (
            <div className="relative hidden w-48 md:block xl:w-56">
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

          {auth && onAskInChat && (
            <Button
              variant="secondary"
              size="sm"
              onClick={handleSmartFlow}
              className="hidden shrink-0 gap-1.5 px-2.5 sm:inline-flex"
            >
              <MessageSquarePlus size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>用对话创建</span>
            </Button>
          )}

          {auth && (
            <Button
              variant="primary"
              size="sm"
              data-testid="automations-create-btn"
              onClick={() => openCreateModal()}
              className="shrink-0 gap-1.5"
            >
              <Plus size={14} strokeWidth={2} aria-hidden="true" />
              <span>新建自动化</span>
            </Button>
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
        </>
      }
    >
      {confirmDialogEl}

      {!auth ? (
        <div className="mx-auto mt-6 w-full max-w-md rounded-2xl border border-border bg-surface p-2">
          <EmptyState
            icon={LogIn}
            title="登录后即可创建与管理自动化"
            hint="定时日程、周期巡检与自动提醒都需要登录后才能配置与执行。"
            action={
              onRequireLogin ? (
                <Button variant="primary" size="sm" onClick={onRequireLogin}>
                  去登录
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : (
        <>
          {/* 统一一级底线页签（桌面与移动端共用同一套底线切换语言） */}
          <div className="flex flex-wrap items-end justify-between gap-3 border-b border-border/75">
            <Tabs
              variant="underline"
              size="md"
              bordered={false}
              aria-label="自动化视图筛选"
              value={filter}
              onValueChange={(next) => setFilter(next as AutomationFilter)}
              items={FILTER_TABS}
              className="-mb-px"
            />

            {onAskInChat && (
              <Button
                variant="secondary"
                size="sm"
                onClick={handleSmartFlow}
                className="mb-1.5 gap-1 px-2.5 text-caption sm:hidden"
              >
                <MessageSquarePlus size={13} aria-hidden="true" />
                <span>对话创建</span>
              </Button>
            )}
          </div>

          {/* 移动端/平板 <md 全宽搜索框 */}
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

              {err && jobs === null ? (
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
                  {visibleJobs.map((job) => (
                    <AutomationJobCard
                      key={job.id}
                      job={job}
                      busy={pendingIds.includes(job.id)}
                      rowRunning={runningIds.includes(job.id)}
                      historyOpen={openHistoryIds.includes(job.id)}
                      historyState={
                        historyByJob[job.id] ?? { loading: false, error: null, runs: null }
                      }
                      onToggle={() => void handleToggle(job)}
                      onReRunOnce={() => openEditModal(job, { mode: "once", at: "" })}
                      onRunNow={() => void handleRunNow(job)}
                      onToggleHistory={() => toggleHistory(job.id)}
                      onLoadHistory={() => void loadHistory(job.id)}
                      onEdit={() => openEditModal(job)}
                      onDelete={() => void handleDelete(job)}
                    />
                  ))}
                </ul>
              )}
            </>
          )}

      {/* 新建 / 编辑自动化弹窗（100% 复用 CronForm 校验与提交逻辑，固定底栏确保桌面端首屏直接可提交） */}
      {auth && modalState.open && (
        <AutomationEditModal
          auth={auth}
          modalState={modalState}
          cronFormState={cronFormState}
          cronFormSubmitRef={cronFormSubmitRef}
          pendingIds={pendingIds}
          deliverSelect={deliverSelect}
          currentSessionKey={currentSessionKey}
          onClose={closeModal}
          onDelete={(job) => void handleDelete(job)}
          onDirty={() => setModalDirty(true)}
          onSubmitStateChange={setCronFormState}
          onSaved={handleSaved}
        />
      )}
    </WorkspacePageShell>
  );
}

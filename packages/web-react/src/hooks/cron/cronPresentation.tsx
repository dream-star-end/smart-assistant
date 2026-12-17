import { describeNextRun, type ScheduleMode } from "../../lib/cron";
import type { CronJob } from "../../lib/types";
import { StatusDot, TimeAgo } from "../../components/ui";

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
    value: "wechat",
    label: "微信",
    hint: "结果推送到已绑定的微信会话。",
    fallback: false,
  },
  {
    value: "qq",
    label: "QQ",
    hint: "结果推送到已绑定的 QQ 会话。",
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

/** 空态预设：把「我该写什么」一并解决，点一下就是填好的表单。 */
export const QUICK_PRESETS: { chip: string; seed: FormSeed }[] = [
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
export const META_CLASS = "oc-meta flex min-w-0 items-center gap-x-1.5 gap-y-0.5 text-meta tabular-nums text-faint";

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
  resume?: "isolated" | "origin-session";
  model?: string;
  effort?: string;
};

export interface CronProjectOption {
  id: string;
  name?: string | null;
  key?: string | null;
  archivedAt?: number | null;
}


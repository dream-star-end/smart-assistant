import {
  ArrowLeftRight,
  ArrowUpRight,
  Compass,
  FileText,
  Globe,
  Layers,
  Sparkles,
  Target,
  type LucideIcon,
} from "lucide-react";
import type { Agent } from "../lib/agents";
import type { User } from "../lib/types";
import { AgentAvatar } from "./AgentAvatar";
import { Button } from "./ui";

const FALLBACK_STARTERS = [
  "帮我把下面这段内容整理成要点",
  "用一句话说明你能帮我做什么",
];

/** 起步卡轻量语义线框图标与色调序列（色调由 styles.css 的 .oc-starter-tone-0..4 统一提供，图标均 aria-hidden）。 */
const STARTER_ICONS: readonly LucideIcon[] = [Globe, FileText, Compass, Sparkles, Layers];
const STARTER_TONES = [
  "oc-starter-tone-0",
  "oc-starter-tone-1",
  "oc-starter-tone-2",
  "oc-starter-tone-3",
  "oc-starter-tone-4",
] as const;

function starterIconFor(text: string, index: number): LucideIcon {
  if (/网站|网页|站点|页面|应用|dashboard|web/i.test(text)) return Globe;
  if (/报告|研究|调研|总结|周报|要点|文档|写/.test(text)) return FileText;
  if (/幻灯片|演示|ppt|slides|方案/i.test(text)) return Layers;
  if (/视频|设计|创意|海报|生成/.test(text)) return Sparkles;
  if (/规划|旅行|探索|路线|对比/.test(text)) return Compass;
  return STARTER_ICONS[index % STARTER_ICONS.length];
}

/** 按本地时间问候;凌晨单独一档,不在 3 点说「早上好」。 */
export function greetingFor(date: Date): string {
  const h = date.getHours();
  if (h >= 5 && h < 11) return "上午好";
  if (h >= 11 && h < 13) return "中午好";
  if (h >= 13 && h < 18) return "下午好";
  if (h >= 18 && h < 23) return "晚上好";
  return "夜深了";
}

/**
 * 问候里用的名字:只取用户自己设的显示名。后端缺 display_name 时 displayName 会回落成邮箱或
 * 「用户」(api.ts toUser),这两种都不适合出现在「下午好，…」里,返回 undefined 让标题回落智能体名。
 */
export function greetingName(user: Pick<User, "displayName" | "email"> | null | undefined): string | undefined {
  const n = user?.displayName?.trim();
  if (!n || n === "用户" || n === user?.email || n.includes("@")) return undefined;
  return n;
}

export function EmptyState({
  agent,
  userName,
  onPrefill,
  onChangeAgent,
  onOpenGoal,
  now,
}: {
  agent: Agent;
  /** 登录用户的显示名;缺省(demo / 未取到)时标题回落为智能体名。 */
  userName?: string;
  onPrefill: (text: string) => void;
  onChangeAgent: () => void;
  onOpenGoal?: () => void;
  /** 测试注入用;默认取当前时间。 */
  now?: Date;
}) {
  const name = userName?.trim();
  const title = name ? `${greetingFor(now ?? new Date())}，${name}` : agent.name;
  const starters = agent.starters?.length ? agent.starters : FALLBACK_STARTERS;
  const gridColsClass =
    starters.length >= 5
      ? "max-w-4xl sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5"
      : starters.length === 4
        ? "max-w-3xl sm:grid-cols-2 md:grid-cols-4"
        : starters.length === 3
          ? "max-w-3xl sm:grid-cols-2 md:grid-cols-3"
          : "max-w-xl sm:grid-cols-2";
  const containerWidthClass = starters.length >= 5 ? "max-w-4xl" : "max-w-3xl";
  return (
    <div className="relative flex min-h-full flex-col items-center justify-center overflow-hidden px-4 py-5 text-center animate-fade sm:py-16">
      <div className={`relative flex w-full ${containerWidthClass} flex-col items-center`}>
        {/* 当前智能体身份 + 切换入口：轻柔纯白细边胶囊，零沉重感与光晕噪音。 */}
        <div className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface py-1 pl-1.5 pr-1">
          <AgentAvatar agent={agent} className="size-6 rounded-full" iconSize={13} />
          <span className="max-w-[40vw] truncate pl-1 text-body font-medium tracking-tight text-fg">
            {agent.name}
          </span>
          <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-border" />
          <Button
            variant="ghost"
            size="sm"
            shape="pill"
            onClick={onChangeAgent}
            className="oc-btn-tactile h-7 gap-1 px-2.5 text-caption font-medium text-muted hover:bg-hover hover:text-fg [@media(hover:none)]:h-11 [@media(hover:none)]:min-h-11"
          >
            <ArrowLeftRight size={12} strokeWidth={1.65} aria-hidden="true" />
            换一个智能体
          </Button>
        </div>
        {/* h2 而非 h1:文档唯一的 h1 是 App 里给读屏定位的 sr-only 会话标题,欢迎页标题在
            语义上从属于当前会话;两个并列 h1 会稀释"我在哪个会话"的定位(shell 审计 S-10)。 */}
        <h2 className="oc-home-title mt-4 max-w-2xl text-balance text-2xl font-normal leading-8 tracking-tight text-fg sm:mt-7 sm:text-4xl sm:leading-[44px]">
          {title}
        </h2>
        {/* text-balance:两行均分,不再留一个孤零零的「行。」挂在第二行。 */}
        <p className="mt-1.5 max-w-lg text-balance text-body font-normal leading-relaxed text-muted sm:mt-2.5 sm:text-section">
          {name ? `今天想让${agent.name}帮你完成什么？` : agent.description}
        </p>

        {/* Manus 2.0 通透纯白轻浮圆角方卡网格：桌面 min-h-[112px] rounded-xl p-4，移动端收紧间距与内边距确保 390×844 首屏 3 张起步卡全显。 */}
        <div
          data-testid="empty-state-starter-grid"
          className={`mt-5 grid w-full grid-cols-1 gap-2 sm:mt-8 sm:gap-3 ${gridColsClass}`}
        >
          {starters.map((s, i) => {
            const Icon = starterIconFor(s, i);
            const toneClass = STARTER_TONES[i % STARTER_TONES.length];
            return (
              <button
                key={s}
                type="button"
                onClick={() => onPrefill(s)}
                // 手机竖屏首屏完整展示前 3 张起步卡，4~5 张卡从 md 起恢复。
                // 图标与箭头均 aria-hidden，保证按钮可访问名精确等于 starter 文本。
                className={`oc-manus-starter-card group flex min-h-[112px] flex-col justify-between gap-3 rounded-xl p-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg max-sm:min-h-[72px] max-sm:gap-2 max-sm:p-3${
                  i >= 3 ? " hidden md:flex" : ""
                }`}
              >
                <span className="flex w-full items-center justify-between" aria-hidden="true">
                  <span className={`flex size-6 shrink-0 items-center justify-center ${toneClass}`}>
                    <Icon size={22} strokeWidth={1.65} aria-hidden="true" />
                  </span>
                  <ArrowUpRight
                    size={14}
                    strokeWidth={1.65}
                    aria-hidden="true"
                    className="shrink-0 text-faint opacity-0 transition-[opacity,transform,color] duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-fg group-hover:opacity-75 group-focus-visible:opacity-75 [@media(hover:none)]:opacity-50"
                  />
                </span>
                <span className="line-clamp-3 text-body font-medium leading-snug text-fg/90 transition-colors group-hover:text-fg max-sm:line-clamp-2">
                  {s}
                </span>
              </button>
            );
          })}
        </div>
        {onOpenGoal && (
          // 走 Button 原语而不是裸 <button>:11px 纯文字链接的命中区远低于 44px,原语在触屏下
          // 自带 min-h-11 兜底(shell 审计 S-09);视觉保持克制的微胶囊链接。
          <Button
            variant="link"
            size="sm"
            className="oc-btn-tactile mt-3.5 gap-1.5 rounded-full px-3 text-caption font-medium text-muted no-underline hover:bg-hover hover:text-fg hover:no-underline sm:mt-6"
            onClick={onOpenGoal}
          >
            <Target size={13} strokeWidth={1.65} aria-hidden="true" />
            为这次会话设定目标
          </Button>
        )}
      </div>
    </div>
  );
}

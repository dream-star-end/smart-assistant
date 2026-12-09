import {
  Code2,
  Compass,
  FileText,
  Globe,
  Layers,
  Search,
  Sparkles,
  Target,
  X,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";
import type { Agent } from "../lib/agents";
import {
  findStarterPlaceholderRange,
  resolveNewSessionStarters,
  type StarterCategory,
  type StarterCategoryIcon,
  type StarterTemplate,
} from "../lib/newSessionStarters";
import type { User } from "../lib/types";
import { cn } from "../lib/utils";
import { AgentAvatar } from "./AgentAvatar";
import { Button } from "./ui";

const CATEGORY_ICON_MAP: Record<StarterCategoryIcon, LucideIcon> = {
  code: Code2,
  search: Search,
  file: FileText,
  globe: Globe,
  layers: Layers,
  sparkles: Sparkles,
  compass: Compass,
  target: Target,
};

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

function renderTemplatePrompt(prompt: string) {
  const range = findStarterPlaceholderRange(prompt);
  if (!range) return prompt;
  const [start, end] = range;
  return (
    <>
      {prompt.slice(0, start)}
      <span className="rounded-xs bg-accent-soft px-1 font-medium text-accent">
        {prompt.slice(start, end)}
      </span>
      {prompt.slice(end)}
    </>
  );
}

function TemplateRows({
  templates,
  lastFilledId,
  onSelect,
  mobile = false,
}: {
  templates: readonly StarterTemplate[];
  lastFilledId: string | null;
  onSelect: (tpl: StarterTemplate) => void;
  mobile?: boolean;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      {templates.map((tpl) => {
        const filled = lastFilledId === tpl.id;
        return (
          <button
            key={tpl.id}
            type="button"
            data-filled={filled ? "true" : undefined}
            onClick={() => onSelect(tpl)}
            className={cn(
              "group flex w-full items-center justify-between gap-3 rounded-lg text-left text-meta leading-snug outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
              mobile
                ? "min-h-11 px-2.5 py-2"
                : "min-h-10 px-3 py-2 [@media(hover:none)]:min-h-11",
              filled
                ? "bg-hover font-medium text-fg"
                : "text-muted hover:bg-hover hover:text-fg",
            )}
          >
            <span className="min-w-0 flex-1">{renderTemplatePrompt(tpl.prompt)}</span>
            <span
              aria-hidden="true"
              className={cn(
                "shrink-0 text-caption tabular-nums transition-colors",
                filled ? "font-medium text-accent" : "text-faint group-hover:text-muted",
              )}
            >
              {filled ? "已填入 ↵" : tpl.tag}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export type NewSessionStartersProps = {
  agent: Agent;
  onPrefill: (text: string) => void;
  onOpenGoal?: () => void;
  /** desktop: 居中输入框下方单排单色意图胶囊 + 智能模板抽屉；mobile: 输入舱上方 2×2 发丝轻卡 + 原地模板面板。 */
  layout: "desktop" | "mobile";
  className?: string;
};

export function NewSessionStarters({
  agent,
  onPrefill,
  onOpenGoal,
  layout,
  className,
}: NewSessionStartersProps) {
  const model = resolveNewSessionStarters(agent);
  const [selection, setSelection] = useState<{
    agentId: string;
    categoryId: string | null;
    lastFilledId: string | null;
  }>({ agentId: agent.id, categoryId: null, lastFilledId: null });

  const activeCategoryId = selection.agentId === agent.id ? selection.categoryId : null;
  const lastFilledId = selection.agentId === agent.id ? selection.lastFilledId : null;

  const setActiveCategoryId = (next: string | null) => {
    setSelection((prev) => ({
      agentId: agent.id,
      categoryId: next,
      lastFilledId: prev.agentId === agent.id ? prev.lastFilledId : null,
    }));
  };

  const activeCategory: StarterCategory | null =
    model.mode === "categories" && activeCategoryId
      ? (model.categories.find((c) => c.id === activeCategoryId) ?? null)
      : null;

  const handleSelectTemplate = (tpl: StarterTemplate) => {
    setSelection({
      agentId: agent.id,
      categoryId: activeCategoryId,
      lastFilledId: tpl.id,
    });
    onPrefill(tpl.prompt);
  };

  if (layout === "mobile") {
    if (model.mode === "custom") {
      return (
        <div className={cn("w-full", className)} data-testid="mobile-custom-starters">
          <div className="flex flex-wrap items-center justify-center gap-2">
            {model.starters.map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => onPrefill(s)}
                className="oc-starter-chip inline-flex min-h-11 max-w-full items-center rounded-full px-3.5 py-2 text-left text-meta font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg"
              >
                <span className="line-clamp-1">{s}</span>
              </button>
            ))}
            {onOpenGoal && (
              <Button
                variant="ghost"
                size="sm"
                shape="pill"
                onClick={onOpenGoal}
                className="gap-1.5 px-3 text-meta font-medium text-faint hover:text-fg"
              >
                <Target size={13} strokeWidth={1.65} aria-hidden="true" />
                设定长目标
              </Button>
            )}
          </div>
        </div>
      );
    }

    if (activeCategory) {
      const ActiveIcon = CATEGORY_ICON_MAP[activeCategory.icon];
      return (
        <section
          aria-label={`${activeCategory.label}起手模板`}
          data-testid="mobile-starter-drawer"
          className={cn("oc-starter-drawer animate-pop w-full rounded-xl p-2 text-left", className)}
        >
          <div className="mb-1 flex items-center justify-between gap-2 px-1.5 py-0.5">
            <span className="inline-flex min-w-0 items-center gap-1.5 text-meta font-medium text-fg">
              <ActiveIcon size={14} strokeWidth={1.7} aria-hidden="true" className="shrink-0 text-muted" />
              <span className="truncate">{activeCategory.label}</span>
            </span>
            <button
              type="button"
              aria-label={`收起${activeCategory.label}模板`}
              onClick={() => setActiveCategoryId(null)}
              className="oc-icon-btn-tactile inline-flex min-h-9 min-w-9 shrink-0 items-center justify-center rounded-lg text-faint outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
            >
              <X size={15} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
          <TemplateRows
            templates={activeCategory.templates}
            lastFilledId={lastFilledId}
            onSelect={handleSelectTemplate}
            mobile
          />
        </section>
      );
    }

    const mobileCategories = onOpenGoal ? model.categories.slice(0, 3) : model.categories.slice(0, 4);
    return (
      <div className={cn("grid w-full grid-cols-2 gap-2", className)} data-testid="mobile-starter-grid">
        {mobileCategories.map((category) => {
          const Icon = CATEGORY_ICON_MAP[category.icon];
          return (
            <button
              key={category.id}
              type="button"
              aria-expanded={false}
              onClick={() => setActiveCategoryId(category.id)}
              className="oc-starter-mobile-card flex min-h-[58px] items-center gap-2.5 rounded-xl px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg"
            >
              <span
                aria-hidden="true"
                className="flex size-7 shrink-0 items-center justify-center rounded-md bg-hover text-muted"
              >
                <Icon size={14} strokeWidth={1.7} />
              </span>
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="truncate text-body font-medium leading-tight text-fg">
                  {category.label}
                </span>
                <span className="truncate text-caption leading-tight text-faint">
                  {category.mobileHint}
                </span>
              </span>
            </button>
          );
        })}
        {onOpenGoal && (
          <button
            type="button"
            onClick={onOpenGoal}
            className="oc-starter-mobile-card flex min-h-[58px] items-center gap-2.5 rounded-xl px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg"
          >
            <span
              aria-hidden="true"
              className="flex size-7 shrink-0 items-center justify-center rounded-md bg-hover text-muted"
            >
              <Target size={14} strokeWidth={1.7} />
            </span>
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate text-body font-medium leading-tight text-fg">
                设定长目标
              </span>
              <span className="truncate text-caption leading-tight text-faint">
                拆解里程碑 · 异步推进
              </span>
            </span>
          </button>
        )}
      </div>
    );
  }

  // Desktop layout (centered single-row intent pills + expandable smart template drawer)
  return (
    <div className={cn("mx-auto w-full max-w-3xl px-4", className)}>
      {model.mode === "custom" ? (
        <div
          className="flex flex-wrap items-center justify-center gap-1.5 lg:gap-2"
          data-testid="new-session-starter-chips"
        >
          {model.starters.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => onPrefill(s)}
              className="oc-starter-chip inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-full px-3 py-1.5 text-left text-meta font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg lg:px-3.5 [@media(hover:none)]:min-h-11"
            >
              <span className="line-clamp-1">{s}</span>
            </button>
          ))}
          {onOpenGoal && (
            <>
              <span aria-hidden="true" className="mx-0.5 hidden h-3.5 w-px bg-border-strong/70 lg:inline-block" />
              <Button
                variant="ghost"
                size="sm"
                shape="pill"
                onClick={onOpenGoal}
                className="gap-1.5 border border-border/60 px-2.5 text-meta font-medium text-faint hover:border-border-strong hover:text-fg lg:border-transparent lg:hover:border-transparent"
              >
                <Target size={13} strokeWidth={1.65} aria-hidden="true" />
                设定长目标
              </Button>
            </>
          )}
        </div>
      ) : (
        <>
          <div
            className="flex flex-wrap items-center justify-center gap-1.5 lg:gap-2"
            data-testid="new-session-starter-chips"
          >
            {model.categories.map((category) => {
              const Icon = CATEGORY_ICON_MAP[category.icon];
              const isExpanded = activeCategory?.id === category.id;
              return (
                <button
                  key={category.id}
                  type="button"
                  aria-expanded={isExpanded}
                  data-active={isExpanded ? "true" : undefined}
                  onClick={() => setActiveCategoryId(activeCategoryId === category.id ? null : category.id)}
                  className="oc-starter-chip inline-flex h-8 items-center gap-1.5 rounded-full px-2.5 text-meta font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg lg:px-3 [@media(hover:none)]:min-h-11"
                >
                  <Icon size={14} strokeWidth={1.65} aria-hidden="true" className="shrink-0 opacity-80" />
                  <span>{category.label}</span>
                  {isExpanded && (
                    <X size={12} strokeWidth={1.8} aria-hidden="true" className="ml-0.5 shrink-0 opacity-75" />
                  )}
                </button>
              );
            })}
            {onOpenGoal && (
              <>
                <span aria-hidden="true" className="mx-0.5 hidden h-3.5 w-px bg-border-strong/70 lg:inline-block" />
                <Button
                  variant="ghost"
                  size="sm"
                  shape="pill"
                  onClick={onOpenGoal}
                  className="gap-1.5 border border-border/60 px-2.5 text-meta font-medium text-faint hover:border-border-strong hover:text-fg lg:border-transparent lg:hover:border-transparent"
                >
                  <Target size={13} strokeWidth={1.65} aria-hidden="true" />
                  设定长目标
                </Button>
              </>
            )}
          </div>

          {activeCategory && (
            <section
              aria-label={`${activeCategory.label}起手模板`}
              data-testid="starter-template-drawer"
              className="oc-starter-drawer animate-pop mx-auto mt-2.5 w-full rounded-xl p-1.5 text-left"
            >
              <TemplateRows
                templates={activeCategory.templates}
                lastFilledId={lastFilledId}
                onSelect={handleSelectTemplate}
              />
            </section>
          )}
        </>
      )}
    </div>
  );
}

export function EmptyState({
  agent,
  user,
  userName,
  onPrefill,
  onChangeAgent,
  onOpenGoal,
  desktopHideStarters = false,
  now,
}: {
  agent: Agent;
  /** 可选登录用户对象；未传 userName 时自动走 greetingName(user) 推导显示名。 */
  user?: Pick<User, "displayName" | "email"> | null;
  /** 登录用户的显示名;缺省(demo / 未取到)时按智能体身份回落为克制问候或智能体名。 */
  userName?: string;
  onPrefill: (text: string) => void;
  /** 可选兼容 prop（切换智能体统一走顶栏 ChatHeader，正文不再重复渲染切换胶囊）。 */
  onChangeAgent?: () => void;
  onOpenGoal?: () => void;
  /** 桌面居中模式由 AppChatViewport 在输入框下方渲染 NewSessionStarters 时传 true，避免桌面端重复渲染。 */
  desktopHideStarters?: boolean;
  /** 测试注入用;默认取当前时间。 */
  now?: Date;
}) {
  void onChangeAgent;
  const isMain = agent.id === "main";
  const starterModel = resolveNewSessionStarters(agent);
  const name = (userName ?? greetingName(user))?.trim();
  const greeting = greetingFor(now ?? new Date());
  const title = name
    ? `${greeting}，${name}`
    : isMain
      ? greeting === "夜深了"
        ? "夜深了，继续哪项工作？"
        : `${greeting}，今天推进什么？`
      : agent.name;
  const subtitle = isMain
    ? starterModel.subtitle
    : agent.description?.trim() || starterModel.subtitle;

  return (
    <div
      className={cn(
        "relative flex min-h-full flex-col items-center animate-fade",
        desktopHideStarters
          ? "justify-between sm:min-h-0 sm:justify-end"
          : "justify-between sm:justify-center",
      )}
    >
      <div
        className={cn(
          "flex w-full max-w-3xl flex-1 flex-col items-center justify-center px-5 py-6 text-center",
          desktopHideStarters
            ? "sm:flex-none sm:px-4 sm:pb-5 sm:pt-2"
            : "sm:flex-none sm:px-4 sm:pb-2 sm:pt-8",
        )}
      >
        <div className="flex flex-col items-center sm:flex-row sm:items-center sm:justify-center sm:gap-3">
          {isMain ? (
            <span
              aria-hidden="true"
              className="oc-starter-mark mb-4 inline-flex size-[34px] shrink-0 items-center justify-center rounded-lg sm:mb-0 sm:size-7"
            >
              <Sparkles size={15} strokeWidth={1.9} />
            </span>
          ) : (
            <AgentAvatar
              agent={agent}
              tone="subtle"
              className="mb-4 size-[34px] shrink-0 rounded-lg sm:mb-0 sm:size-7"
              iconSize={15}
            />
          )}
          {/* h2 而非 h1:文档唯一的 h1 是 App 里给读屏定位的 sr-only 会话标题,欢迎页标题在
              语义上从属于当前会话;两个并列 h1 会稀释"我在哪个会话"的定位(shell 审计 S-10)。 */}
          <h2 className="oc-home-title max-w-2xl text-balance text-2xl font-normal leading-8 tracking-tight text-fg sm:text-3xl sm:leading-10">
            {title}
          </h2>
        </div>
        {subtitle && (
          <p
            className={cn(
              "mt-2 max-w-md text-balance text-meta font-normal leading-relaxed text-faint",
              isMain && "sm:hidden",
            )}
          >
            {subtitle}
          </p>
        )}
      </div>

      {desktopHideStarters ? (
        <div className="w-full shrink-0 px-4 pb-2 sm:hidden">
          <NewSessionStarters
            layout="mobile"
            agent={agent}
            onPrefill={onPrefill}
            onOpenGoal={onOpenGoal}
          />
        </div>
      ) : starterModel.mode === "custom" ? (
        <div className="w-full shrink-0 pb-2 sm:mt-4 sm:pb-6">
          <NewSessionStarters
            layout="desktop"
            agent={agent}
            onPrefill={onPrefill}
            onOpenGoal={onOpenGoal}
          />
        </div>
      ) : (
        <>
          <div className="hidden w-full shrink-0 sm:mt-4 sm:block sm:pb-6">
            <NewSessionStarters
              layout="desktop"
              agent={agent}
              onPrefill={onPrefill}
              onOpenGoal={onOpenGoal}
            />
          </div>
          <div className="w-full shrink-0 px-4 pb-2 sm:hidden">
            <NewSessionStarters
              layout="mobile"
              agent={agent}
              onPrefill={onPrefill}
              onOpenGoal={onOpenGoal}
            />
          </div>
        </>
      )}
    </div>
  );
}

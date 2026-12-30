/** Shared only by the two conversation cards, never the dock or full board. */
import { ChevronUp, Maximize2 } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import { SolarIcon } from "./SolarIcons";
import "./swarmInlineStudio.css";

export const inlineBoard = "@container oc-swarm-studio-card oc-inline-board oc-surface-card min-w-0 rounded-2xl px-3 py-1 sm:px-5";
export const inlineSeat = "oc-inline-seat flex w-full min-w-0 items-start gap-3 border-t border-border py-3 text-left enabled:hover:bg-hover! focus-visible:ring-2 focus-visible:ring-ring";
export const timelineRow = "relative grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-0.5 py-2 pl-5 before:absolute before:top-4 before:-bottom-4 before:left-1 before:border-l before:border-border-strong last:before:hidden @[520px]:grid-cols-[minmax(0,8rem)_minmax(0,1fr)_auto]";
export const timelineMarker = "absolute left-0 top-3 size-2 rounded-full ring-2 ring-bg";

type HeaderProps = {
  mode: "swarm" | "roundtable";
  tone: "accent" | "success" | "warning" | "danger";
  title: string;
  collapsed: boolean;
  onToggle: () => void;
  onOpen?: () => void;
  tools?: ReactNode;
  extra?: ReactNode;
  children: ReactNode;
};

const badgeTone = {
  accent: "oc-icon-badge-accent",
  success: "oc-icon-badge-success",
  warning: "oc-icon-badge-warning",
  danger: "oc-icon-badge-danger",
};

const iconAction = "inline-flex size-11 items-center justify-center rounded-xl text-faint hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring";

export function InlineBoardHeader({ mode, tone, title, collapsed, onToggle, onOpen, tools, extra, children }: HeaderProps) {
  const roundtable = mode === "roundtable";
  const label = roundtable ? "圆桌" : "蜂群协作";
  const openLabel = roundtable ? "打开圆桌" : "沉浸看板";
  const ticket = /^([A-Z][A-Z0-9]*-\d+)\s+(.+)$/.exec(title);
  return (
    <div className={cn("relative", roundtable || collapsed ? "py-2.5" : "pt-2.5 pb-1.5")}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={!collapsed}
        className="block w-full min-w-0 rounded-lg text-left focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className={cn("flex min-h-7 items-center gap-1.5 text-meta font-medium text-faint", tools ? "pr-36 @[352px]:pr-40" : "pr-24")}>
          <span
            data-testid="swarm-header-icon"
            className={cn(
              "oc-icon-badge size-5 shrink-0 rounded-full", badgeTone[tone],
              !roundtable && "bg-transparent! text-faint! shadow-none!",
              ticket && tools && "hidden @[244px]:inline-flex",
            )}
          >
            <SolarIcon name={roundtable ? "team" : "swarm"} size={roundtable ? 13 : 19} tone="inherit" />
          </span>
          {ticket && !roundtable ? (
            <span className="truncate">
              <span className={tools ? "sr-only @[300px]:not-sr-only" : "sr-only @[252px]:not-sr-only"}>{label} · </span>
              {ticket[1]}
            </span>
          ) : (
            <span className="truncate">{label}{ticket && ` · ${ticket[1]}`}</span>
          )}
        </span>
        <span className="contents">
          <span className="mt-1 line-clamp-2 text-title font-semibold tracking-tight text-fg [overflow-wrap:anywhere]" title={title}>
            {ticket?.[2] ?? title}
          </span>
          {children}
        </span>
      </button>
      <div className="absolute right-0 top-0.5 flex items-center">
        {tools}
        {onOpen && (
          <button type="button" data-testid="swarm-open-board-btn" onClick={onOpen}
            className={cn("oc-swarm-studio-cta", iconAction)} title={openLabel}>
            <Maximize2 size={16} aria-hidden />
            <span className="sr-only">{openLabel}</span>
          </button>
        )}
        <button type="button" data-testid="swarm-collapse-toggle" onClick={onToggle}
          aria-expanded={!collapsed} aria-label={`${collapsed ? "展开" : "收起"}${roundtable ? "圆桌" : "协作"}详情`}
          className={iconAction}>
          <ChevronUp size={18} className={cn("transition-transform", collapsed && "rotate-180")} aria-hidden />
        </button>
      </div>
      {extra}
    </div>
  );
}

export function InlineActivityWave({ label, testId }: { label: string; testId?: string }) {
  return (
    <span data-testid={testId} title={label} className="inline-flex shrink-0 items-center text-accent">
      <span className="oc-swarm-wave inline-flex h-4 items-center gap-0.5" aria-hidden>
        <span /><span /><span /><span /><span />
      </span>
      <span className="sr-only">{label}</span>
    </span>
  );
}

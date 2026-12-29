import { userFacingError } from "../../lib/userErrorView";
import { Check, ChevronRight, Sparkles, X } from "lucide-react";
import { useState } from "react";
import { contextRebuiltDividerLabel } from "../../lib/chat/contextRebuilt";
import type { ChatMessage } from "../../lib/chat/model";
import { useDeveloperMode } from "../../lib/developerMode";
import { cn } from "../../lib/utils";

const DELEGATE_PHASE_LABEL: Record<string, string> = {
  progress: "进展",
  status: "状态",
  tool: "执行",
  thinking: "思考",
  result: "结果",
  warning: "提示",
  error: "异常",
  step: "步骤",
};

function formatDelegatePhase(phase: string, developerMode: boolean): string {
  if (developerMode) return `[${phase}]`;
  const key = phase.trim().toLowerCase();
  const mapped = DELEGATE_PHASE_LABEL[key];
  return mapped ? `${mapped}：` : "";
}
import { Badge } from "../ui";
import { DelegateProcessListLazy } from "./lazyTimelineCards";
import { delegateTokenUsage, TokenUsageBadge } from "./tokenUsage";

const DELEGATE_SUMMARY_STEP = 64 * 1024;

function DelegateSummaryPlainText({ text, className }: { text: string; className?: string }) {
  const [visibleChars, setVisibleChars] = useState(DELEGATE_SUMMARY_STEP);
  return (
    <div className={className}>
      <div className="whitespace-pre-wrap break-words">{text.slice(0, visibleChars)}</div>
      {visibleChars < text.length && (
        <button
          type="button"
          onClick={() => setVisibleChars((value) => value + DELEGATE_SUMMARY_STEP)}
          className="oc-btn-tactile mt-2 rounded-full bg-hover px-2.5 py-1 text-caption text-muted hover:text-fg [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3"
        >
          继续显示完整结果
        </button>
      )}
    </div>
  );
}

// ═══════════════ delegate-progress（委派进度兜底卡） ═══════════════
// 不外包 memo(同 PlanCard:就地 mutate + {msg} 会永不重渲)。可折叠:进行中默认展开(看实时进度)、
// 完成默认折叠(收成一行摘要),与 AgentGroupCard 同款头部 chevron 交互;用户点击后本地锁定。
export function DelegateProgressCard({ msg }: { msg: ChatMessage }) {
  const [devMode] = useDeveloperMode();
  const entries = (msg.entries ?? []).filter((e) => e.phase !== "start" && e.phase !== "done");
  const children = msg.childBlocks ?? [];
  const done = !!msg._completed;
  const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null);
  const [visibleEntries, setVisibleEntries] = useState(100);
  const collapsed = userCollapsed ?? done;
  const summary = msg.summary && (msg._isError || msg.cancelled)
    ? userFacingError(msg.summary, msg.cancelled ? "子任务已取消。" : "子任务执行未完成。")
    : msg.summary;
  const tokenUsage = delegateTokenUsage(msg);
  return (
    <div className="oc-surface-card overflow-hidden rounded-lg animate-in">
      <button
        type="button"
        onClick={() => setUserCollapsed(!collapsed)}
        aria-expanded={!collapsed}
        className="flex min-h-10 w-full items-center gap-2.5 px-3.5 py-2.5 text-left transition-colors hover:bg-hover/60 [@media(hover:none)]:min-h-11"
      >
        <span className="oc-icon-badge oc-icon-badge-accent flex size-6 shrink-0 items-center justify-center rounded-sm">
          <Sparkles size={13} strokeWidth={1.75} />
        </span>
        <span className="min-w-0 truncate text-body font-semibold text-fg">{msg.text || "委派子任务"}</span>
        <span className="ml-auto flex items-center gap-2">
          <TokenUsageBadge usage={tokenUsage} label="子 Agent 合计" />
          {done ? (
            <Badge tone={msg.cancelled ? "neutral" : msg._isError ? "danger" : "success"}>
              {msg.cancelled ? "已取消" : msg._isError ? "失败" : "完成"}
            </Badge>
          ) : (
            <Badge tone="accent">进行中</Badge>
          )}
          <ChevronRight
            size={15}
            strokeWidth={1.75}
            className={cn("text-faint transition-transform duration-200 ease-[var(--ease-spring)]", !collapsed && "rotate-90")}
          />
        </span>
      </button>
      {!collapsed && children.length > 0 && (
        <div className="border-t border-border/70">
          <DelegateProcessListLazy childBlocks={children} />
        </div>
      )}
      {!collapsed && entries.length > 0 && (
        <ul className="oc-surface-recessed border-t border-border/70 px-3.5 py-2 text-meta text-muted">
          {entries.slice(0, visibleEntries).map((e, i) => {
            const phaseLabel = formatDelegatePhase(e.phase, devMode);
            return (
              <li key={`${e.phase}:${i}:${e.text.slice(0, 24)}`} className="whitespace-pre-wrap break-words">
                {phaseLabel ? <span className="text-faint">{phaseLabel} </span> : null}
                {e.text}
              </li>
            );
          })}
          {visibleEntries < entries.length && (
            <li>
              <button
                type="button"
                onClick={() => setVisibleEntries((value) => value + 100)}
                className="oc-btn-tactile mx-auto mt-2 block rounded-full bg-hover px-3 py-1 text-caption font-medium text-muted hover:text-fg [@media(hover:none)]:min-h-11"
              >
                继续加载委派记录（还有 {entries.length - visibleEntries} 条）
              </button>
            </li>
          )}
        </ul>
      )}
      {!collapsed && done && summary && (
        <DelegateSummaryPlainText
          text={summary}
          className="border-t border-border/70 px-3.5 py-2 text-meta text-muted"
        />
      )}
      {/* 折叠态展示结果摘要（完成后）——与 AgentGroupCard 折叠页脚一致;图标跟终态语义
          (失败 → 红 X,不再对着「失败」徽记画绿勾)。 */}
      {collapsed && done && summary && (
        <div className="flex items-start gap-1.5 border-t border-border/70 bg-bg/35 px-3.5 py-2 text-meta text-muted">
          {msg.cancelled ? (
            <X size={13} strokeWidth={2} className="mt-0.5 shrink-0 text-muted" data-testid="delegate-summary-icon" />
          ) : msg._isError ? (
            <X size={13} strokeWidth={2} className="mt-0.5 shrink-0 text-danger" data-testid="delegate-summary-icon" />
          ) : (
            <Check size={13} strokeWidth={2} className="mt-0.5 shrink-0 text-success" data-testid="delegate-summary-icon" />
          )}
          <span className="line-clamp-2">
            {summary.slice(0, 500)}
            {summary.length > 500 ? "…" : ""}
          </span>
        </div>
      )}
    </div>
  );
}

// ═══════════════ system ═══════════════
export function SystemCard({ msg }: { msg: ChatMessage }) {
  const [expanded, setExpanded] = useState(false);
  if (!msg.text) return null;
  const compact = msg._contextCompaction;
  if (compact) {
    // P2-3: 自动上下文压缩后台静默，仅保留用户手动触发的整理回执。
    const isManual =
      (typeof msg.id === "string" && msg.id.includes("-rcompact:")) ||
      !msg.text.includes("已自动整理");
    if (!isManual) return null;
    return (
      <div className="flex min-w-0 justify-center animate-in" data-testid="context-compacted-receipt">
        <div className="oc-surface-recessed min-w-0 max-w-full rounded-xl border border-border/65 px-3.5 py-1.5 text-caption leading-relaxed text-faint sm:max-w-[80%]">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            className="inline-flex max-w-full items-center gap-1.5 text-left outline-none transition-colors hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          >
            <span className="break-words [overflow-wrap:anywhere]">{msg.text}</span>
            <ChevronRight
              size={12}
              strokeWidth={1.75}
              aria-hidden
              className={cn("shrink-0 transition-transform duration-150", expanded && "rotate-90")}
            />
          </button>
          {expanded && (
            <div className="mt-1.5 space-y-1 border-t border-border/60 pt-1.5 text-left text-caption text-muted">
              <p>系统已自动保留近期对话与关键决策，完整聊天记录仍在上方可见。</p>
              {compact.summaryPreview && (
                <p className="line-clamp-3 whitespace-pre-wrap break-words text-faint">
                  {compact.summaryPreview}
                </p>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }
  const rebuiltLabel = contextRebuiltDividerLabel(msg);
  if (rebuiltLabel) {
    return (
      <div
        className="flex min-w-0 items-center gap-3 py-1.5 text-caption text-faint animate-in"
        data-testid="context-rebuilt-divider"
      >
        <hr aria-hidden className="h-px flex-1 border-0 bg-border/60" />
        <span className="shrink-0">{rebuiltLabel}</span>
        <hr aria-hidden className="h-px flex-1 border-0 bg-border/60" />
      </div>
    );
  }
  return (
    <div className="flex min-w-0 justify-center animate-in">
      <div className="oc-surface-recessed min-w-0 max-w-full whitespace-pre-wrap break-words rounded-xl border border-border/65 px-3.5 py-1.5 text-left text-caption leading-relaxed text-faint sm:max-w-[80%] sm:text-center [overflow-wrap:anywhere]">
        {msg.text}
      </div>
    </div>
  );
}

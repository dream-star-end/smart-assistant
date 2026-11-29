import { Check, ChevronRight, ListTodo, Sparkles, Target, X } from "lucide-react";
import { type ComponentType, useState } from "react";
import type { ChatMessage } from "../../lib/chat/model";
import { formatDurationSeconds } from "../../lib/chat/pure";
import { cn, groupDigits } from "../../lib/utils";
import { Badge, StatusPill } from "../ui";
import { StepMetaBadge } from "./stepDuration";
import { delegateTokenUsage, type DisplayTokenUsage, TokenUsageBadge } from "./tokenUsage";

const STEP_DOT: Record<string, string> = {
  completed: "bg-success",
  inProgress: "oc-alive-dot bg-accent",
  pending: "bg-faint",
};

// 不外包 memo:只收 {msg} + reducer 就地 mutate → 默认浅比较永不重渲(plan 步骤流式更新会丢)。
// 重渲由上层 MessageRenderer 的 messageSignature memo 把关。
export function PlanCard({
  msg,
  tokenUsage,
}: {
  msg: ChatMessage;
  tokenUsage?: DisplayTokenUsage;
}) {
  const steps = (msg.steps ?? []).filter(
    (s): s is { step: string; status: "pending" | "inProgress" | "completed" } =>
      !!s && typeof s === "object" && typeof s.step === "string" && typeof s.status === "string",
  );
  let stepOrdinal = 0;
  return (
    <div className="oc-surface-card overflow-hidden rounded-xl animate-in">
      <div className="flex items-center gap-2.5 border-b border-border/70 px-3.5 py-2.5">
        <span className="oc-icon-badge oc-icon-badge-accent flex size-6 shrink-0 items-center justify-center rounded-sm">
          <ListTodo size={13} strokeWidth={1.75} />
        </span>
        <span
          className="min-w-0 flex-1 truncate text-body font-semibold text-fg"
          title={msg.text || "执行计划"}
        >
          {msg.text || "执行计划"}
        </span>
        <StepMetaBadge ids={[msg.id]} tokenUsage={tokenUsage} />
        {msg._partial && <Badge tone="accent">编制中</Badge>}
      </div>
      <div className="px-3.5 py-2.5">
        {msg.explanation && (
          <p className="mb-2 text-body leading-relaxed text-muted">{msg.explanation}</p>
        )}
        <ol className="space-y-1.5">
          {steps.map((s) => {
            stepOrdinal += 1;
            return (
              <li key={`${stepOrdinal}:${s.step}`} className="flex items-start gap-2.5 text-section text-fg">
                <span className={cn("mt-[7px] size-2 shrink-0 rounded-full", STEP_DOT[s.status] ?? "bg-faint")} />
                <span className={cn("leading-relaxed", s.status === "completed" && "text-muted line-through")}>
                  {s.step}
                </span>
              </li>
            );
          })}
        </ol>
      </div>
    </div>
  );
}

// Engine diagnostic record. Platform controls and authoritative budgets
// live in the goal dialog opened from the composer "+" menu; this row simply
// makes native goal updates visible and updates in place through its stable block id.
export function GoalCard({ msg }: { msg: ChatMessage }) {
  const status = msg.cleared ? "已清除" : msg.goalStatus || "已同步";
  return (
    <div className="oc-surface-card rounded-xl px-3.5 py-3 animate-in">
      <div className="flex items-center gap-2.5">
        <span className="oc-icon-badge oc-icon-badge-accent flex size-6 shrink-0 items-center justify-center rounded-sm">
          <Target size={13} strokeWidth={1.75} />
        </span>
        <span className="text-body font-semibold text-fg">{msg.text || "会话目标"}</span>
        <Badge tone={msg.cleared ? "neutral" : "accent"}>{status}</Badge>
      </div>
      {!msg.cleared && (
        <p className="mt-2 text-caption text-muted tabular-nums">
          Token {groupDigits(String(msg.tokensUsed ?? 0))}
          {msg.tokenBudget == null ? "" : ` / ${groupDigits(String(msg.tokenBudget))}`}
          {typeof msg.timeUsedSeconds === "number" && formatDurationSeconds(msg.timeUsedSeconds)
            ? ` · ${formatDurationSeconds(msg.timeUsedSeconds)}`
            : ""}
        </p>
      )}
    </div>
  );
}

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

function DelegateHeaderBadge({ done, msg }: { done: boolean; msg: ChatMessage }) {
  if (!done) return <Badge tone="accent">进行中</Badge>;
  const tone = msg.cancelled ? "neutral" : msg._isError ? "danger" : "success";
  const label = msg.cancelled ? "已取消" : msg._isError ? "失败" : "完成";
  return <Badge tone={tone}>{label}</Badge>;
}

function DelegateCollapsedSummary({ msg }: { msg: ChatMessage }) {
  const summary = msg.summary;
  if (!summary) return null;
  return (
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
  );
}

// 不外包 memo(同 PlanCard:就地 mutate + {msg} 会永不重渲)。可折叠:进行中默认展开(看实时进度)、
// 完成默认折叠(收成一行摘要),与 AgentGroupCard 同款头部 chevron 交互;用户点击后本地锁定。
export function DelegateProgressCard({
  msg,
  ProcessList,
}: {
  msg: ChatMessage;
  ProcessList?: ComponentType<{ childBlocks: NonNullable<ChatMessage["childBlocks"]> }>;
}) {
  const entries = (msg.entries ?? []).filter((e) => e.phase !== "start" && e.phase !== "done");
  const children = msg.childBlocks ?? [];
  const done = !!msg._completed;
  const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null);
  const [visibleEntries, setVisibleEntries] = useState(100);
  const collapsed = userCollapsed ?? done;
  let entryOrdinal = 0;
  return (
    <div className="oc-surface-card overflow-hidden rounded-xl animate-in">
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
          <TokenUsageBadge usage={delegateTokenUsage(msg)} label="子 Agent 合计" />
          <DelegateHeaderBadge done={done} msg={msg} />
          <ChevronRight
            size={15}
            strokeWidth={1.75}
            className={cn(
              "text-faint transition-transform duration-200 ease-[var(--ease-spring)]",
              !collapsed && "rotate-90",
            )}
          />
        </span>
      </button>
      {!collapsed && children.length > 0 && ProcessList && (
        <div className="border-t border-border/70">
          <ProcessList childBlocks={children} />
        </div>
      )}
      {!collapsed && entries.length > 0 && (
        <ul className="oc-surface-recessed border-t border-border/70 px-3.5 py-2 text-meta text-muted">
          {entries.slice(0, visibleEntries).map((e) => {
            entryOrdinal += 1;
            return (
              <li key={`${entryOrdinal}:${e.phase}`} className="whitespace-pre-wrap break-words">
                <span className="text-faint">[{e.phase}]</span> {e.text}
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
      {!collapsed && done && msg.summary && (
        <DelegateSummaryPlainText
          text={msg.summary}
          className="border-t border-border/70 px-3.5 py-2 text-meta text-muted"
        />
      )}
      {collapsed && done && <DelegateCollapsedSummary msg={msg} />}
    </div>
  );
}

const RUNTIME_TEXT_STEP = 32 * 1024;

export function ExactTapeRecordDisclosure({
  messages,
  label,
}: {
  messages: ChatMessage[];
  label: string;
}) {
  const exactMessages = messages.filter((message) => !!message._turnTapeId);
  const [open, setOpen] = useState(false);
  const [visibleChars, setVisibleChars] = useState(RUNTIME_TEXT_STEP);
  if (exactMessages.length === 0) return null;

  const raw =
    exactMessages.length === 1
      ? (exactMessages[0]!._eventHistory ?? exactMessages[0])
      : exactMessages.map((message) => message._eventHistory ?? message);
  const serialized = open ? (JSON.stringify(raw, null, 2) ?? String(raw)) : "";

  return (
    <div className="px-1">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="text-caption text-faint hover:text-muted [@media(hover:none)]:inline-flex [@media(hover:none)]:min-h-11 [@media(hover:none)]:items-center"
      >
        {open ? `收起原始${label}记录` : `查看原始${label}记录`}
      </button>
      {open && (
        <div className="oc-surface-recessed mt-1 rounded-lg border border-border/70 px-3 py-2">
          <pre className="max-h-[32rem] overflow-auto whitespace-pre-wrap break-words font-mono text-caption leading-relaxed text-muted">
            {serialized.slice(0, visibleChars)}
          </pre>
          {visibleChars < serialized.length && (
            <button
              type="button"
              onClick={() => setVisibleChars((value) => value + RUNTIME_TEXT_STEP)}
              className="oc-btn-tactile mt-2 rounded-full bg-hover px-2.5 py-1 text-caption text-muted hover:text-fg [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3"
            >
              继续显示原始记录
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function RuntimeEventCard({ message }: { message: ChatMessage }) {
  const raw = message._runtimeEvent ?? message;
  const event =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const eventLabel = [event.type, event.subtype]
    .filter((part) => typeof part === "string")
    .join(" · ");
  const label =
    eventLabel ||
    (message.role === "runtime-event"
      ? "运行事件"
      : `原始 Agent 记录 · ${message.role || "unknown"}`);
  const [open, setOpen] = useState(false);
  const [visibleChars, setVisibleChars] = useState(RUNTIME_TEXT_STEP);
  const serialized = open ? JSON.stringify(raw, null, 2) : "";
  return (
    <div className="oc-surface-card overflow-hidden rounded-xl animate-in">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3.5 py-2 text-left text-meta transition-colors hover:bg-hover/70 [@media(hover:none)]:min-h-11"
      >
        <StatusPill tone="idle" size="sm" decorative />
        <span className="min-w-0 flex-1 truncate text-muted">{label}</span>
        {message._runtimeSource && (
          <span className="shrink-0 text-caption text-faint">{message._runtimeSource}</span>
        )}
        <span className="text-caption text-faint">{open ? "收起" : "查看原始记录"}</span>
      </button>
      {open && (
        <div className="oc-surface-recessed border-t border-border/70 px-3.5 py-2.5">
          <pre className="max-h-[32rem] overflow-auto whitespace-pre-wrap break-words font-mono text-caption leading-relaxed text-muted">
            {serialized.slice(0, visibleChars)}
          </pre>
          {visibleChars < serialized.length && (
            <button
              type="button"
              onClick={() => setVisibleChars((value) => value + RUNTIME_TEXT_STEP)}
              className="oc-btn-tactile mt-2 rounded-full bg-hover px-2.5 py-1 text-caption text-muted hover:text-fg [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3"
            >
              继续显示原始记录
            </button>
          )}
        </div>
      )}
    </div>
  );
}

import { userFacingError } from "../../lib/userErrorView";
import type { TurnTokenUsageSnapshot } from "@openclaude/protocol/frames";
import { memo, useState } from "react";
import type { ChildBlock } from "../../lib/chat/model";
import { cn } from "../../lib/utils";
import { Markdown, ToolCardSlot } from "../../hooks/sharedRenderers";

const RAW_CHILD_STEP = 64 * 1024;

export function ProgressivePlainText({ text, className }: { text: string; className?: string }) {
  const [visibleChars, setVisibleChars] = useState(RAW_CHILD_STEP);
  return (
    <div className={className}>
      <div className="whitespace-pre-wrap break-words">{text.slice(0, visibleChars)}</div>
      {visibleChars < text.length && (
        <button
          type="button"
          onClick={() => setVisibleChars((value) => value + RAW_CHILD_STEP)}
          className="mt-2 rounded-full bg-hover px-2.5 py-1 text-caption text-muted hover:text-fg"
        >
          继续显示完整结果
        </button>
      )}
    </div>
  );
}

function ChildPlanView({ steps }: { steps: unknown }) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  const valid = steps.filter(
    (s): s is { status?: string; step?: string } => Boolean(s) && typeof s === "object",
  );
  if (valid.length === 0) return null;
  return (
    <ul className="oc-surface-recessed space-y-1 rounded-lg border border-border/60 px-3 py-2 text-meta text-muted">
      {valid.map((s, idx) => (
        <li key={`${idx}-${s.step ?? ""}`} className="flex items-start gap-2">
          <span className="mt-0.5 shrink-0 text-caption text-faint">
            {s.status === "completed" ? "✓" : s.status === "in_progress" ? "●" : "○"}
          </span>
          <span className="min-w-0 break-words">{s.step ?? ""}</span>
        </li>
      ))}
    </ul>
  );
}

export const ChildBlockView = memo(
  function ChildBlockView({
    child,
  }: {
    child: ChildBlock;
    sig: string;
    /** 子卡不再展示父组用量；保留参数以免旧调用方类型立刻裂开。 */
    tokenUsage?: TurnTokenUsageSnapshot;
  }) {
    const [visibleChars, setVisibleChars] = useState(64 * 1024);
    if (child.kind === "text") {
      if (!child.text) return null;
      const hasMore = visibleChars < child.text.length;
      return (
        <div>
          <Markdown signMedia>{child.text.slice(0, visibleChars)}</Markdown>
          {hasMore && (
            <button
              type="button"
              onClick={() => setVisibleChars((value) => value + 64 * 1024)}
              className="mt-1 rounded-full bg-hover px-2.5 py-1 text-caption text-muted hover:text-fg"
            >
              继续显示正文
            </button>
          )}
        </div>
      );
    }
    if (child.kind === "thinking") {
      if (!child.text) return null;
      return (
        <div className="oc-surface-recessed whitespace-pre-wrap break-words rounded-lg border border-border/60 px-3 py-2 text-meta leading-relaxed text-muted">
          {child.text.slice(0, visibleChars)}
          {visibleChars < child.text.length && (
            <button
              type="button"
              onClick={() => setVisibleChars((value) => value + 64 * 1024)}
              className="oc-btn-tactile mt-2 block rounded-full bg-hover px-2.5 py-1 text-caption text-muted hover:text-fg"
            >
              继续显示思考内容
            </button>
          )}
        </div>
      );
    }
    if (child.kind === "tool_use") {
      const nested = /^Agent$/i.test(child.toolName || "");
      return (
        <div className={cn(nested && "border-l-2 border-accent/30 pl-2")}>
          <ToolCardSlot message={child} />
        </div>
      );
    }
    if (child.kind === "tool_result") {
      return (
        <ToolCardSlot
          message={{
            ...child,
            kind: "tool_use",
            toolName: child.toolName || "工具",
            _completed: true,
            error: child.isError,
            output: child.output ?? child.preview,
          }}
        />
      );
    }
    if (child.kind === "plan") {
      return <ChildPlanView steps={child.steps} />;
    }
    if (child.kind === "error") {
      const msgText = (child.text || child.preview || "").trim();
      if (!msgText) return null;
      return (
        <div className="oc-callout oc-callout-danger rounded-lg px-3 py-2 text-meta text-danger">
          {userFacingError(msgText, "子任务执行未完成。")}
        </div>
      );
    }
    if (child.kind === "goal") {
      const goalText = (child.text || child.explanation || "").trim();
      if (!goalText) return null;
      return <div className="text-meta text-muted">{goalText}</div>;
    }
    return null;
  },
  (a, b) => a.sig === b.sig,
);

/** 仅净化失败态的执行诊断。成功结果（包括代码和外文）与原始任务记录保持原样。 */
export function delegateResultText(raw: string | undefined, tone: "success" | "danger" | "warning" | "neutral"): string | undefined {
  if (!raw || tone === "success") return raw;
  const fallback = tone === "warning" ? "子任务执行超时。" : tone === "neutral" ? "子任务已取消。" : "子任务执行未完成。";
  return userFacingError(raw, fallback);
}

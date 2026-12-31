import type {
  ClusterNode,
  ClusterNodeRunDetail,
  ClusterNodeRunSummary,
  ClusterRunStatus,
  ClusterRunStep,
  ClusterRunStepKind,
  ClusterRunTriggerKind,
} from "@openclaude/protocol/browser";
import {
  AlertCircle,
  Brain,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  FileText,
  GitBranch,
  Info,
  MessageSquare,
  RefreshCw,
  Sparkles,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { resolveToolMeta } from "../../lib/chat/tool/meta";
import type { SemanticTone } from "../../lib/ui/statusTone";
import { StatusPill } from "../ui/StatusPill";
import { formatClusterTime } from "./ClusterInspectorChrome";
import { ClusterIconGlyph } from "./ClusterNodeCard";

export const RUN_STATUS_META: Record<
  ClusterRunStatus,
  { label: string; tone: SemanticTone; breathe?: boolean; textClass: string }
> = {
  running: { label: "运行中", tone: "running", breathe: true, textClass: "text-accent" },
  completed: { label: "已完成", tone: "done", textClass: "text-fg" },
  silent: { label: "静默结束", tone: "idle", textClass: "text-muted" },
  error: { label: "执行失败", tone: "failed", textClass: "text-danger" },
  approval: { label: "等待审批", tone: "attention", breathe: true, textClass: "text-warning" },
};

export const TRIGGER_KIND_LABEL: Record<ClusterRunTriggerKind, string> = {
  manual: "手动",
  interval: "定时",
  edge: "上游交接",
  webhook: "Webhook",
  approval: "审批",
};

const STEP_STATUS_TONE: Record<NonNullable<ClusterRunStep["status"]>, SemanticTone> = {
  running: "running",
  done: "done",
  error: "failed",
};

const STEP_KIND_DEFAULTS: Record<
  Exclude<ClusterRunStepKind, "tool" | "edge_out">,
  { icon: LucideIcon; fallbackTitle: string; fixedTone?: SemanticTone }
> = {
  thinking: { icon: Brain, fallbackTitle: "分析推理" },
  plan: { icon: Sparkles, fallbackTitle: "执行计划" },
  steer: { icon: MessageSquare, fallbackTitle: "人工纠偏", fixedTone: "running" },
  error: { icon: AlertCircle, fallbackTitle: "执行异常", fixedTone: "failed" },
  text: { icon: FileText, fallbackTitle: "生成回复" },
  system: { icon: Info, fallbackTitle: "系统记录", fixedTone: "idle" },
};

export function formatRunDuration(
  durationMs?: number | null,
  startedAt?: number,
  finishedAt?: number | null,
): string | null {
  let raw: number | null = null;
  if (typeof durationMs === "number" && Number.isFinite(durationMs)) {
    raw = durationMs;
  } else if (startedAt && finishedAt && finishedAt >= startedAt) {
    raw = finishedAt - startedAt;
  }
  if (raw === null || raw < 0) return null;
  if (raw < 1000) return `${Math.round(raw)}ms`;
  if (raw < 60_000) return `${(raw / 1000).toFixed(1)}s`;
  const mins = Math.floor(raw / 60_000);
  const secs = Math.round((raw % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

function formatCompactNumber(n: number): string {
  if (n >= 10_000) return `${(n / 1000).toFixed(0)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatTokenUsage(inputTokens?: number, outputTokens?: number): string | null {
  const validIn = typeof inputTokens === "number" && Number.isFinite(inputTokens) && inputTokens > 0;
  const validOut =
    typeof outputTokens === "number" && Number.isFinite(outputTokens) && outputTokens > 0;
  if (!validIn && !validOut) return null;
  if (validIn && validOut) {
    return `${formatCompactNumber(inputTokens)} / ${formatCompactNumber(outputTokens)} tok`;
  }
  const total = (validIn ? inputTokens : 0) + (validOut ? outputTokens : 0);
  return `${formatCompactNumber(total)} tok`;
}

interface StepPresentation {
  icon: LucideIcon;
  title: string;
  subtitle?: string;
  tone: SemanticTone;
}

function resolveToolStepPresentation(step: ClusterRunStep, tone: SemanticTone): StepPresentation {
  const rawName = step.toolName || step.label;
  const meta = rawName ? resolveToolMeta(rawName) : { icon: Wrench, label: "工具调用" };
  let subtitle: string | undefined;
  if (step.label && step.label !== meta.label && step.label !== step.toolName) {
    subtitle = step.label;
  } else if (step.toolName && step.toolName !== meta.label) {
    subtitle = step.toolName;
  }
  return { icon: meta.icon || Wrench, title: meta.label, subtitle, tone };
}

function resolveStepPresentation(step: ClusterRunStep): StepPresentation {
  const statusTone: SemanticTone = step.status ? STEP_STATUS_TONE[step.status] : "done";
  if (step.kind === "tool") return resolveToolStepPresentation(step, statusTone);
  if (step.kind === "edge_out") {
    const blocked = step.status === "error" || /拦截|护栏|冷却|熔断/.test(step.label);
    return {
      icon: GitBranch,
      title: step.label || "触发下游节点",
      tone: blocked ? "attention" : statusTone,
    };
  }
  const def = STEP_KIND_DEFAULTS[step.kind];
  return {
    icon: def.icon,
    title: step.label || def.fallbackTitle,
    tone: def.fixedTone ?? statusTone,
  };
}

function StepExpandedDetails({
  step,
  hasDetailText,
}: {
  step: ClusterRunStep;
  hasDetailText: boolean;
}) {
  return (
    <div className="space-y-2 border-t border-border/70 bg-bg/50 px-2.5 py-2 text-micro">
      {hasDetailText && step.text && (
        <p className="whitespace-pre-wrap leading-relaxed text-fg select-text [overflow-wrap:anywhere]">
          {step.text}
        </p>
      )}
      {step.inputSummary?.trim() && (
        <div className="space-y-0.5">
          <div className="font-medium text-faint">输入参数</div>
          <pre className="max-h-36 overflow-auto whitespace-pre-wrap rounded-md border border-border/70 bg-surface px-2 py-1.5 font-mono text-micro text-fg select-text [overflow-wrap:anywhere]">
            {step.inputSummary}
          </pre>
        </div>
      )}
      {step.outputPreview?.trim() && (
        <div className="space-y-0.5">
          <div className="font-medium text-faint">返回结果</div>
          <pre className="max-h-44 overflow-auto whitespace-pre-wrap rounded-md border border-border/70 bg-surface px-2 py-1.5 font-mono text-micro text-fg select-text [overflow-wrap:anywhere]">
            {step.outputPreview}
          </pre>
        </div>
      )}
    </div>
  );
}

export function ExecutionStepItem({
  step,
  compact = false,
}: {
  step: ClusterRunStep;
  compact?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const pres = resolveStepPresentation(step);
  const Icon = pres.icon;
  const stepDuration = formatRunDuration(null, step.at, step.finishedAt);
  const hasDetailText = Boolean(step.text?.trim() && step.text.trim() !== step.label.trim());
  const hasDetails = Boolean(
    step.inputSummary?.trim() || step.outputPreview?.trim() || hasDetailText,
  );

  return (
    <li
      data-testid={`cluster-run-step-${step.id}`}
      className="rounded-lg border border-border/80 bg-surface/85 text-caption"
    >
      <button
        type="button"
        disabled={!hasDetails}
        aria-expanded={hasDetails ? expanded : undefined}
        onClick={() => {
          if (hasDetails) setExpanded((prev) => !prev);
        }}
        className={`flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left ${
          hasDetails ? "cursor-pointer hover:bg-hover/60" : "cursor-default"
        }`}
      >
        <StatusPill
          tone={pres.tone}
          size="sm"
          decorative
          className={step.status === "running" ? "oc-status-breathe" : undefined}
        />
        <Icon className="h-3.5 w-3.5 shrink-0 text-muted" />
        <span className="min-w-0 flex-1 truncate font-medium text-fg">
          {pres.title}
          {pres.subtitle && <span className="ml-1 font-normal text-faint">{pres.subtitle}</span>}
        </span>
        {stepDuration && (
          <span className="shrink-0 text-micro tabular-nums text-faint">{stepDuration}</span>
        )}
        {!compact && (
          <span className="shrink-0 text-micro tabular-nums text-faint">
            {formatClusterTime(step.at)}
          </span>
        )}
        {hasDetails && (
          <span className="shrink-0 text-faint">
            {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          </span>
        )}
      </button>

      {expanded && hasDetails && <StepExpandedDetails step={step} hasDetailText={hasDetailText} />}
    </li>
  );
}

function ModalHeader({
  node,
  isRunning,
  refreshing,
  onRefresh,
  onClose,
}: {
  node: ClusterNode;
  isRunning: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  onClose: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-3.5">
      <div className="flex min-w-0 items-center gap-2.5">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
          <ClusterIconGlyph icon={node.icon} className="h-4 w-4" />
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-title font-semibold text-fg">{node.name} · 执行过程</h2>
            {isRunning && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 text-micro font-medium text-accent">
                <StatusPill tone="running" size="sm" decorative className="oc-status-breathe" />
                <span>运行中</span>
              </span>
            )}
          </div>
          <p className="truncate text-caption text-faint">{node.role}</p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          aria-label="刷新执行过程"
          title="刷新执行过程"
          onClick={onRefresh}
          className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-caption font-medium text-muted hover:bg-hover hover:text-fg sm:min-h-8"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
          <span>刷新</span>
        </button>
        <button
          type="button"
          aria-label="关闭执行详情"
          onClick={onClose}
          className="inline-flex h-11 w-11 items-center justify-center rounded-lg text-faint hover:bg-hover hover:text-fg sm:h-8 sm:w-8"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

function RunSwitcherBar({
  runs,
  selectedRunId,
  onSelectRun,
}: {
  runs: readonly ClusterNodeRunSummary[];
  selectedRunId: string | null;
  onSelectRun: (runId: string) => void;
}) {
  if (runs.length === 0) return null;
  return (
    <div
      data-testid="cluster-execution-run-switcher"
      className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border bg-bg/50 px-5 py-2 [scrollbar-width:thin]"
    >
      {runs.map((run) => {
        const active = run.runId === selectedRunId;
        const status = RUN_STATUS_META[run.status];
        return (
          <button
            key={run.runId}
            type="button"
            data-testid={`cluster-run-tab-${run.runId}`}
            aria-pressed={active}
            onClick={() => onSelectRun(run.runId)}
            className={`inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-caption transition-colors sm:min-h-8 ${
              active
                ? "border-accent/50 bg-accent-soft font-medium text-accent"
                : "border-border bg-surface text-muted hover:bg-hover hover:text-fg"
            }`}
          >
            <StatusPill
              tone={status.tone}
              size="sm"
              decorative
              className={status.breathe ? "oc-status-breathe" : undefined}
            />
            <span className="tabular-nums">{formatClusterTime(run.startedAt)}</span>
            <span className="text-micro opacity-80">{TRIGGER_KIND_LABEL[run.triggerKind]}</span>
          </button>
        );
      })}
    </div>
  );
}

function RunDetailMetaStrip({
  summary,
  fallbackModel,
}: {
  summary: ClusterNodeRunSummary | null;
  fallbackModel?: string | null;
}) {
  if (!summary) return null;
  const status = RUN_STATUS_META[summary.status];
  const duration = formatRunDuration(summary.durationMs, summary.startedAt, summary.finishedAt);
  const tokens = formatTokenUsage(summary.inputTokens, summary.outputTokens);
  const model = summary.model || fallbackModel;

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-bg/60 px-3 py-2 text-caption">
      <span className={`inline-flex items-center gap-1.5 font-medium ${status.textClass}`}>
        <StatusPill
          tone={status.tone}
          size="sm"
          decorative
          className={status.breathe ? "oc-status-breathe" : undefined}
        />
        <span>{status.label}</span>
      </span>
      <span className="rounded-full border border-border bg-surface px-2 py-0.5 text-micro text-muted">
        {TRIGGER_KIND_LABEL[summary.triggerKind]}
      </span>
      {model && (
        <span className="inline-flex items-center gap-1 rounded-full bg-hover px-2 py-0.5 font-mono text-micro text-fg">
          <Cpu className="h-3 w-3 text-faint" />
          <span>{model}</span>
        </span>
      )}
      {duration && (
        <span className="inline-flex items-center gap-1 text-micro tabular-nums text-faint">
          <Clock className="h-3 w-3" />
          <span>{duration}</span>
        </span>
      )}
      {tokens && <span className="text-micro tabular-nums text-faint">{tokens}</span>}
      <span className="ml-auto text-micro tabular-nums text-faint">
        {summary.stepCount} 步 · {summary.toolCount} 次工具
      </span>
    </div>
  );
}

function RunPromptBlock({
  triggerReason,
  promptPreview,
}: {
  triggerReason?: string;
  promptPreview?: string | null;
}) {
  if (!triggerReason && !promptPreview) return null;
  return (
    <section className="space-y-1.5 rounded-xl border border-border bg-bg/50 px-3.5 py-2.5">
      {triggerReason && (
        <div className="text-caption text-muted">
          <span className="font-medium text-fg">触发原因：</span>
          <span className="select-text [overflow-wrap:anywhere]">{triggerReason}</span>
        </div>
      )}
      {promptPreview && (
        <details className="pt-1">
          <summary className="cursor-pointer select-none text-caption font-medium text-accent hover:underline">
            查看本次任务指令（Prompt）
          </summary>
          <pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-surface p-2.5 font-mono text-micro leading-relaxed text-fg select-text [overflow-wrap:anywhere]">
            {promptPreview}
          </pre>
        </details>
      )}
    </section>
  );
}

function RunStepsTimeline({
  steps,
  loadingDetail,
}: {
  steps: readonly ClusterRunStep[];
  loadingDetail: boolean;
}) {
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between text-meta font-medium text-muted">
        <span>执行步骤时间线</span>
        <span className="text-micro tabular-nums text-faint">共 {steps.length} 步</span>
      </div>
      {loadingDetail && steps.length === 0 ? (
        <p className="rounded-xl border border-border bg-bg/40 px-3 py-3 text-caption text-faint">
          正在加载执行步骤…
        </p>
      ) : steps.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border px-3 py-3 text-caption text-faint">
          本次执行未记录细粒度工具或思考步骤。
        </p>
      ) : (
        <ol className="space-y-1.5">
          {steps.map((step) => (
            <ExecutionStepItem key={step.id} step={step} />
          ))}
        </ol>
      )}
    </section>
  );
}

function ModalBodyContent({
  node,
  activeSummary,
  detail,
  loadingDetail,
}: {
  node: ClusterNode;
  activeSummary: ClusterNodeRunSummary | null;
  detail: ClusterNodeRunDetail | null;
  loadingDetail: boolean;
}) {
  const triggerReason = detail?.triggerReason || activeSummary?.triggerReason;
  const hasRunRecord = Boolean(detail || activeSummary);
  const outputText = hasRunRecord
    ? detail?.outputText?.trim() || detail?.summary?.trim() || activeSummary?.summary?.trim() || ""
    : node.lastSummary?.trim() || "";
  const errorText = detail?.error?.trim() || activeSummary?.error?.trim();

  return (
    <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 [scrollbar-width:thin]">
      <RunDetailMetaStrip summary={detail ?? activeSummary} fallbackModel={node.lastModel} />
      <RunPromptBlock triggerReason={triggerReason} promptPreview={detail?.promptPreview} />
      <RunStepsTimeline steps={detail?.steps ?? []} loadingDetail={loadingDetail} />
      {outputText && (
        <section className="space-y-1.5">
          <div className="text-meta font-medium text-muted">完整输出内容</div>
          <div
            data-testid="cluster-execution-output-text"
            className="whitespace-pre-wrap rounded-xl border border-border bg-bg/60 px-3.5 py-3 text-body leading-relaxed text-fg select-text [overflow-wrap:anywhere]"
          >
            {outputText}
          </div>
        </section>
      )}
      {errorText && (
        <section className="oc-callout oc-callout-danger space-y-1 rounded-xl px-3.5 py-2.5">
          <div className="flex items-center gap-1.5 text-meta font-semibold text-danger">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>执行异常</span>
          </div>
          <p className="whitespace-pre-wrap font-mono text-caption text-danger select-text [overflow-wrap:anywhere]">
            {errorText}
          </p>
        </section>
      )}
    </div>
  );
}

export interface ClusterExecutionDetailModalProps {
  readonly open: boolean;
  readonly node: ClusterNode;
  readonly runs: readonly ClusterNodeRunSummary[];
  readonly selectedRunId: string | null;
  readonly detail: ClusterNodeRunDetail | null;
  readonly loadingDetail: boolean;
  readonly refreshing: boolean;
  readonly onSelectRun: (runId: string) => void;
  readonly onRefresh: () => void;
  readonly onClose: () => void;
}

export function ClusterExecutionDetailModal({
  open,
  node,
  runs,
  selectedRunId,
  detail,
  loadingDetail,
  refreshing,
  onSelectRun,
  onRefresh,
  onClose,
}: ClusterExecutionDetailModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialogRef.current;
    if (!open || !element) return;
    const opener = document.activeElement;
    if (element.showModal) element.showModal();
    else element.setAttribute("open", "");
    return () => {
      element.close?.();
      // React may already have removed the dialog. Don't steal focus from another view.
      if (document.activeElement === document.body && opener instanceof HTMLElement && opener.isConnected) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const activeSummary = runs.find((r) => r.runId === selectedRunId) ?? runs[0] ?? null;
  const isRunning =
    detail?.status === "running" || activeSummary?.status === "running" || node.status === "running";

  return (
    <dialog
      ref={dialogRef}
      aria-label="完整执行过程"
      data-testid="cluster-execution-detail-modal"
      onPointerDown={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 m-0 flex h-full max-h-none w-full max-w-none items-center justify-center border-0 bg-black/25 p-4 backdrop-blur-md"
    >
      <div className="oc-dialog-in flex max-h-[84vh] w-full max-w-[780px] flex-col overflow-hidden rounded-2xl border border-border-strong bg-surface shadow-float">
        <ModalHeader
          node={node}
          isRunning={isRunning}
          refreshing={refreshing}
          onRefresh={onRefresh}
          onClose={onClose}
        />
        <RunSwitcherBar runs={runs} selectedRunId={selectedRunId} onSelectRun={onSelectRun} />
        <ModalBodyContent
          node={node}
          activeSummary={activeSummary}
          detail={detail}
          loadingDetail={loadingDetail}
        />
      </div>
    </dialog>
  );
}

import type { CreateClusterNodeRequest } from "@openclaude/protocol/browser";
import {
  LayoutGrid,
  Link2,
  Maximize2,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useRef, useState, type FormEvent, type ReactNode } from "react";

export interface ClusterToastState {
  readonly id: number;
  readonly tone: "info" | "success" | "warning" | "error";
  readonly message: string;
  readonly undoBlueprint?: CreateClusterNodeRequest;
}

export interface ClusterSelectionChip {
  readonly kind: "node" | "edge";
  readonly label: string;
}

const EMPTY_CANVAS_PROMPT_EXAMPLES: readonly string[] = [
  "帮我搭一个线上告警值守小组",
  "每天早上汇总我关注领域的重点动态",
  "结合我的日常工作，规划一套常驻团队",
];

const TOAST_TONE_CLASSES: Record<ClusterToastState["tone"], string> = {
  error: "oc-callout oc-callout-danger bg-elevated text-danger",
  warning: "border-warning/35 bg-elevated text-warning",
  success: "border-success/35 bg-elevated text-success",
  info: "border-border-strong bg-elevated text-fg",
};

export function ClusterZoomControls({
  scale,
  busyAction,
  onZoomIn,
  onZoomOut,
  onFitView,
  onRelayout,
}: {
  scale: number;
  busyAction?: boolean;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFitView: () => void;
  onRelayout?: () => void;
}) {
  return (
    <div
      data-testid="cluster-zoom-controls"
      onPointerDown={(e) => e.stopPropagation()}
      className="absolute bottom-36 right-3 z-20 flex items-center gap-0.5 rounded-xl border border-border-strong bg-surface/92 p-1 shadow-soft backdrop-blur-md sm:bottom-4 sm:left-3 sm:right-auto"
    >
      <div className="hidden items-center gap-0.5 sm:flex">
        <button
          type="button"
          aria-label="缩小画布"
          onClick={onZoomOut}
          className="flex h-7 w-7 items-center justify-center rounded-lg text-muted hover:bg-hover hover:text-fg"
        >
          <ZoomOut className="h-3.5 w-3.5" />
        </button>
        <span className="min-w-[42px] text-center text-caption font-medium tabular-nums text-muted">
          {Math.round(scale * 100)}%
        </span>
        <button
          type="button"
          aria-label="放大画布"
          onClick={onZoomIn}
          className="flex h-7 w-7 items-center justify-center rounded-lg text-muted hover:bg-hover hover:text-fg"
        >
          <ZoomIn className="h-3.5 w-3.5" />
        </button>
        <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-border" />
      </div>
      {onRelayout && (
        <button
          type="button"
          data-testid="cluster-zoom-relayout-btn"
          disabled={busyAction}
          aria-label="整理排版"
          title="一键整理推荐排版"
          onClick={onRelayout}
          className="flex h-7 w-7 items-center justify-center rounded-lg text-muted hover:bg-hover hover:text-fg disabled:opacity-45"
        >
          <LayoutGrid className="h-3.5 w-3.5" />
        </button>
      )}
      <button
        type="button"
        data-testid="cluster-fit-view-btn"
        aria-label="居中适应画布"
        title="居中适应所有节点 (F / 0)"
        onClick={onFitView}
        className="flex h-7 w-7 items-center justify-center rounded-lg text-muted hover:bg-hover hover:text-fg"
      >
        <Maximize2 className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

function SelectionContextChipRow({
  chip,
  onClear,
}: {
  chip: ClusterSelectionChip;
  onClear?: () => void;
}) {
  return (
    <div className="pointer-events-auto flex w-[min(640px,calc(100vw-24px))] items-center">
      <span
        data-testid="cluster-selection-chip"
        className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-accent/30 bg-surface/94 py-0.5 pl-2.5 pr-1 text-caption font-medium text-fg shadow-soft backdrop-blur-md"
      >
        <Link2 className="h-3 w-3 shrink-0 text-accent" />
        <span className="truncate">已选中：{chip.label}</span>
        {onClear && (
          <button
            type="button"
            data-testid="cluster-selection-chip-clear"
            aria-label="取消选中"
            onClick={onClear}
            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-faint transition-colors hover:bg-hover hover:text-fg"
          >
            <X className="h-3 w-3" />
          </button>
        )}
      </span>
    </div>
  );
}

function EmptyCanvasPromptChips({ onPick }: { onPick: (prompt: string) => void }) {
  return (
    <div
      data-testid="cluster-empty-prompts"
      className="pointer-events-auto flex max-w-[min(640px,calc(100vw-24px))] flex-wrap items-center justify-center gap-1.5"
    >
      {EMPTY_CANVAS_PROMPT_EXAMPLES.map((prompt) => (
        <button
          key={prompt}
          type="button"
          onClick={() => onPick(prompt)}
          className="rounded-full border border-border-strong bg-surface/90 px-2.5 py-1 text-caption font-medium text-muted shadow-soft backdrop-blur-md transition-colors hover:border-accent/40 hover:text-accent"
        >
          {prompt}
        </button>
      ))}
    </div>
  );
}

export interface ClusterCommandDockProps {
  readonly busy: boolean;
  readonly streaming?: boolean;
  readonly hubOnly: boolean;
  readonly assistantPanelOpen: boolean;
  readonly selectionChip?: ClusterSelectionChip | null;
  readonly onClearSelection?: () => void;
  readonly onSubmitCommand: (text: string) => Promise<boolean>;
  readonly onStopAssistant?: () => void;
  readonly topSlot?: ReactNode;
}

export function ClusterCommandDock({
  busy,
  streaming = false,
  hubOnly,
  assistantPanelOpen,
  selectionChip,
  onClearSelection,
  onSubmitCommand,
  onStopAssistant,
  topSlot,
}: ClusterCommandDockProps) {
  const [value, setValue] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  const handleFormSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (streaming || busy) return;
    const ok = await onSubmitCommand(value);
    if (ok) setValue("");
  };

  const handlePickExample = (prompt: string) => {
    setValue(prompt);
    inputRef.current?.focus();
  };

  return (
    <div
      onPointerDown={(e) => e.stopPropagation()}
      className="pointer-events-none absolute inset-x-3 bottom-3 z-20 flex flex-col items-center gap-1.5"
    >
      {topSlot}
      {selectionChip && (
        <SelectionContextChipRow chip={selectionChip} onClear={onClearSelection} />
      )}
      {hubOnly && !assistantPanelOpen && (
        <EmptyCanvasPromptChips onPick={handlePickExample} />
      )}

      <form
        onSubmit={(e) => void handleFormSubmit(e)}
        data-testid="cluster-command-form"
        className="pointer-events-auto flex w-[min(640px,calc(100vw-24px))] items-center gap-2 rounded-2xl border border-border-strong bg-surface/95 px-3 py-1.5 shadow-pop backdrop-blur-md focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/15"
      >
        <Sparkles className="h-4 w-4 shrink-0 text-accent" />
        <input
          ref={inputRef}
          type="text"
          data-testid="cluster-command-input"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="告诉个人助理你想怎么调整集群，例如：搭一个线上告警值守小组、改职责或查状态…"
          className="min-w-0 flex-1 bg-transparent py-1 text-body text-fg outline-none placeholder:text-faint"
        />
        {streaming && onStopAssistant ? (
          <button
            type="button"
            data-testid="cluster-command-stop-btn"
            aria-label="停止个人助理"
            onClick={onStopAssistant}
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-xl border border-accent/40 bg-accent-soft px-3 text-meta font-medium text-accent transition-colors hover:bg-accent hover:text-accent-fg"
          >
            <Square className="h-3 w-3 fill-current" />
            <span>停止</span>
          </button>
        ) : (
          <button
            type="submit"
            data-testid="cluster-command-send-btn"
            disabled={!value.trim() || busy}
            aria-label="发送给个人助理"
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-xl bg-accent px-3 text-meta font-medium text-accent-fg transition-colors hover:bg-accent-strong disabled:opacity-40"
          >
            <Send className="h-3.5 w-3.5" />
            <span>{busy ? "执行中…" : "发送"}</span>
          </button>
        )}
      </form>
    </div>
  );
}

export function ClusterToast({
  toast,
  onUndo,
  onDismiss,
}: {
  toast: ClusterToastState | null;
  onUndo: () => void;
  onDismiss: () => void;
}) {
  if (!toast) return null;

  return (
    <output
      data-testid="cluster-toast"
      onPointerDown={(e) => e.stopPropagation()}
      className={`animate-pop absolute left-1/2 top-32 z-40 flex max-w-[calc(100vw-24px)] -translate-x-1/2 items-center gap-2.5 rounded-xl border px-3.5 py-2 text-meta font-medium shadow-pop sm:top-16 ${TOAST_TONE_CLASSES[toast.tone]}`}
    >
      <span className="min-w-0 break-words">{toast.message}</span>
      {toast.undoBlueprint && (
        <button
          type="button"
          onClick={onUndo}
          className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-accent px-2 py-0.5 text-caption font-medium text-accent-fg hover:bg-accent-strong"
        >
          <RotateCcw className="h-3 w-3" />
          <span>撤销重建</span>
        </button>
      )}
      <button
        type="button"
        aria-label="关闭提示"
        onClick={onDismiss}
        className="shrink-0 rounded p-0.5 text-faint hover:bg-hover hover:text-fg"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </output>
  );
}

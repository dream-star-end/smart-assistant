import type { CreateClusterNodeRequest } from "@openclaude/protocol/browser";
import {
  LayoutGrid,
  Maximize2,
  PauseCircle,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  Sparkles,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useState, type FormEvent } from "react";

export interface ClusterToastState {
  readonly id: number;
  readonly tone: "info" | "success" | "warning" | "error";
  readonly message: string;
  readonly undoBlueprint?: CreateClusterNodeRequest;
}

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

export function ClusterCommandDock({
  busy,
  onSubmitCommand,
  onPlayDemoFlow,
  onRefresh,
}: {
  busy: boolean;
  onSubmitCommand: (text: string) => Promise<boolean>;
  onPlayDemoFlow: () => void;
  onRefresh: () => void;
}) {
  const [value, setValue] = useState("");

  const handleFormSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await onSubmitCommand(value);
    if (ok) setValue("");
  };

  return (
    <div
      onPointerDown={(e) => e.stopPropagation()}
      className="pointer-events-none absolute inset-x-3 bottom-3 z-20 flex flex-col items-center gap-1.5"
    >
      <div className="pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-1.5">
        <button
          type="button"
          disabled={busy}
          onClick={() => void onSubmitCommand("招一个「论文雷达」连给「深度研判员」")}
          className="rounded-full border border-border-strong bg-surface/90 px-2.5 py-1 text-caption font-medium text-muted shadow-soft backdrop-blur-md transition-colors hover:border-accent/40 hover:text-accent disabled:opacity-50"
        >
          招「论文雷达」连给研判员
        </button>
        <button
          type="button"
          onClick={onPlayDemoFlow}
          className="inline-flex items-center gap-1 rounded-full border border-border-strong bg-surface/90 px-2.5 py-1 text-caption font-medium text-muted shadow-soft backdrop-blur-md transition-colors hover:border-accent/40 hover:text-accent"
        >
          <Play className="h-2.5 w-2.5" />
          <span>演示流光</span>
        </button>
        <button
          type="button"
          onClick={onRefresh}
          className="inline-flex items-center gap-1 rounded-full border border-border-strong bg-surface/90 px-2.5 py-1 text-caption font-medium text-muted shadow-soft backdrop-blur-md transition-colors hover:border-accent/40 hover:text-accent"
        >
          <RefreshCw className="h-2.5 w-2.5" />
          <span>刷新状态</span>
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void onSubmitCommand("全部暂停")}
          className="inline-flex items-center gap-1 rounded-full border border-border-strong bg-surface/90 px-2.5 py-1 text-caption font-medium text-muted shadow-soft backdrop-blur-md transition-colors hover:border-warning/40 hover:text-warning disabled:opacity-50"
        >
          <PauseCircle className="h-2.5 w-2.5" />
          <span>全员暂停</span>
        </button>
      </div>

      <form
        onSubmit={(e) => void handleFormSubmit(e)}
        data-testid="cluster-command-form"
        className="pointer-events-auto flex w-full max-w-[560px] items-center gap-2 rounded-2xl border border-border-strong bg-surface/95 px-3 py-1.5 shadow-pop backdrop-blur-md focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/15"
      >
        <Sparkles className="h-4 w-4 shrink-0 text-accent" />
        <input
          type="text"
          data-testid="cluster-command-input"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="对个人助理说一句，例如：招一个「论文雷达」连给「深度研判员」…"
          className="min-w-0 flex-1 bg-transparent py-1 text-body text-fg outline-none placeholder:text-faint"
        />
        <button
          type="submit"
          disabled={!value.trim() || busy}
          aria-label="发送集群指令"
          className="inline-flex h-8 shrink-0 items-center gap-1 rounded-xl bg-accent px-3 text-meta font-medium text-accent-fg transition-colors hover:bg-accent-strong disabled:opacity-40"
        >
          <Send className="h-3.5 w-3.5" />
          <span>{busy ? "执行中…" : "发送"}</span>
        </button>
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

export function ClusterEmptyGuide({
  busy,
  onSeedStarter,
}: {
  busy: boolean;
  onSeedStarter: () => void;
}) {
  return (
    <div
      data-testid="cluster-empty-guide"
      onPointerDown={(e) => e.stopPropagation()}
      className="absolute bottom-36 left-1/2 z-20 flex max-w-[calc(100vw-24px)] -translate-x-1/2 flex-wrap items-center justify-center gap-2.5 rounded-2xl border border-border-strong bg-surface/95 px-4 py-2.5 text-meta shadow-pop backdrop-blur-md sm:bottom-28"
    >
      <span className="text-muted">
        个人助理已就位。导入推荐编队或自由招入常驻岗位，全部默认零消耗休眠：
      </span>
      <button
        type="button"
        disabled={busy}
        onClick={onSeedStarter}
        className="inline-flex items-center gap-1 rounded-xl bg-accent px-3 py-1.5 text-meta font-medium text-accent-fg hover:bg-accent-strong disabled:opacity-50"
      >
        <Sparkles className="h-3.5 w-3.5" />
        <span>一键导入推荐 5 节点</span>
      </button>
    </div>
  );
}

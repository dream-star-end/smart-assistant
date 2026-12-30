import type { AssistantClusterStats } from "@openclaude/protocol/browser";
import { ArrowLeft, LayoutGrid, Play, Plus, Sparkles } from "lucide-react";
import { StatusPill } from "../ui/StatusPill";

export interface ClusterTopBarProps {
  readonly stats?: AssistantClusterStats;
  readonly hubOnly: boolean;
  readonly busyAction: boolean;
  readonly onBack?: () => void;
  readonly onOpenCreateModal: () => void;
  readonly onPlayDemoFlow: () => void;
  readonly onSeedStarter: () => void;
  readonly onRelayout?: () => void;
}

function ClusterStatsPill({ stats }: { stats: AssistantClusterStats }) {
  const approvalTone = stats.approvalCount > 0 ? "font-medium text-warning" : "text-muted";
  const approvalValClass =
    stats.approvalCount > 0 ? "font-semibold text-warning" : "font-semibold text-fg";

  return (
    <div
      data-testid="cluster-stats-bar"
      className="pointer-events-auto flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-2xl border border-border-strong bg-surface/92 px-2.5 py-1.5 text-caption shadow-soft backdrop-blur-md tabular-nums sm:gap-3 sm:px-3.5 sm:py-2"
    >
      <span className="inline-flex items-center gap-1.5 text-muted">
        <StatusPill tone="running" size="sm" decorative />
        活跃 <strong className="font-semibold text-fg">{stats.activeCount}</strong>
      </span>
      <span className="inline-flex items-center gap-1.5 text-muted">
        <StatusPill tone="done" size="sm" decorative />
        休眠 <strong className="font-semibold text-fg">{stats.sleepingCount}</strong>
      </span>
      <span className={`inline-flex items-center gap-1.5 ${approvalTone}`}>
        <StatusPill tone="attention" size="sm" decorative />
        待拍板 <strong className={approvalValClass}>{stats.approvalCount}</strong>
      </span>
      <span aria-hidden="true" className="h-3.5 w-px bg-border" />
      <span className="text-faint">
        今日唤醒{" "}
        <strong className="font-semibold text-fg">
          {stats.wakesToday}/{stats.dailyBudgetCap}
        </strong>
      </span>
    </div>
  );
}

export function ClusterTopBar({
  stats,
  hubOnly,
  busyAction,
  onBack,
  onOpenCreateModal,
  onPlayDemoFlow,
  onSeedStarter,
  onRelayout,
}: ClusterTopBarProps) {
  const activeHeaderTone = (stats?.activeCount ?? 0) > 0 ? "running" : "done";

  return (
    <header className="pointer-events-none absolute inset-x-2 top-2 z-20 flex flex-wrap items-center justify-between gap-1.5 sm:inset-x-3 sm:top-3 sm:gap-2">
      <div className="pointer-events-auto flex flex-wrap items-center gap-1 rounded-2xl border border-border-strong bg-surface/92 px-1.5 py-1 shadow-soft backdrop-blur-md sm:gap-1.5 sm:px-2 sm:py-1.5">
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            aria-label="返回对话"
            className="inline-flex h-8 items-center gap-1 rounded-xl px-2 text-meta font-medium text-muted transition-colors hover:bg-hover hover:text-fg"
          >
            <ArrowLeft className="h-4 w-4" />
            <span className="hidden sm:inline">返回</span>
          </button>
        )}

        <div className="flex items-center gap-1.5 px-1 sm:gap-2 sm:px-1.5">
          <StatusPill tone={activeHeaderTone} size="md" decorative />
          <h1 className="text-body font-semibold tracking-tight text-fg sm:text-section">
            常驻 Agent 集群
          </h1>
        </div>

        <span aria-hidden="true" className="mx-0.5 hidden h-4 w-px bg-border sm:inline-block" />

        <button
          type="button"
          data-testid="cluster-create-node-btn"
          onClick={onOpenCreateModal}
          className="inline-flex h-8 items-center gap-1 rounded-xl bg-accent px-2.5 text-meta font-medium text-accent-fg transition-colors hover:bg-accent-strong"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>新建节点</span>
        </button>

        <button
          type="button"
          data-testid="cluster-demo-flow-btn"
          onClick={onPlayDemoFlow}
          className="inline-flex h-8 items-center gap-1 rounded-xl border border-border bg-surface px-2.5 text-meta font-medium text-fg transition-colors hover:bg-hover"
        >
          <Play className="h-3 w-3 text-accent" />
          <span>演示流光</span>
        </button>

        {!hubOnly && onRelayout && (
          <button
            type="button"
            data-testid="cluster-relayout-btn"
            disabled={busyAction}
            onClick={onRelayout}
            className="hidden h-8 items-center gap-1 rounded-xl border border-border bg-surface px-2.5 text-meta font-medium text-fg transition-colors hover:bg-hover disabled:opacity-50 sm:inline-flex"
          >
            <LayoutGrid className="h-3.5 w-3.5 text-muted" />
            <span>整理排版</span>
          </button>
        )}

        {hubOnly && (
          <button
            type="button"
            data-testid="cluster-seed-starter-btn"
            disabled={busyAction}
            onClick={onSeedStarter}
            className="inline-flex h-8 items-center gap-1.5 rounded-xl bg-accent-soft px-2.5 text-meta font-semibold text-accent ring-1 ring-accent/30 transition-colors hover:bg-accent hover:text-accent-fg disabled:opacity-50"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>导入推荐 5 节点集群</span>
          </button>
        )}
      </div>

      {stats && <ClusterStatsPill stats={stats} />}
    </header>
  );
}

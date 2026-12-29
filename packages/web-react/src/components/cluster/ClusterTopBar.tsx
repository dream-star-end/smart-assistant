import type { AssistantClusterStats } from "@openclaude/protocol/browser";
import { ArrowLeft, Play, Plus, Sparkles } from "lucide-react";

export interface ClusterTopBarProps {
  readonly stats?: AssistantClusterStats;
  readonly hubOnly: boolean;
  readonly busyAction: boolean;
  readonly onBack?: () => void;
  readonly onOpenCreateModal: () => void;
  readonly onPlayDemoFlow: () => void;
  readonly onSeedStarter: () => void;
}

function ClusterStatsPill({ stats }: { stats: AssistantClusterStats }) {
  const approvalTone = stats.approvalCount > 0 ? "font-medium text-warning" : "text-muted";
  const approvalValClass =
    stats.approvalCount > 0 ? "font-semibold text-warning" : "font-semibold text-fg";

  return (
    <div
      data-testid="cluster-stats-bar"
      className="pointer-events-auto flex items-center gap-3 rounded-2xl border border-border-strong bg-surface/92 px-3.5 py-2 text-[11.5px] shadow-soft backdrop-blur-md tabular-nums"
    >
      <span className="inline-flex items-center gap-1.5 text-muted">
        <span className="h-1.5 w-1.5 rounded-full bg-accent" />
        活跃 <strong className="font-semibold text-fg">{stats.activeCount}</strong>
      </span>
      <span className="inline-flex items-center gap-1.5 text-muted">
        <span className="h-1.5 w-1.5 rounded-full bg-success/80" />
        休眠 <strong className="font-semibold text-fg">{stats.sleepingCount}</strong>
      </span>
      <span className={`inline-flex items-center gap-1.5 ${approvalTone}`}>
        <span className="h-1.5 w-1.5 rounded-full bg-warning" />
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
}: ClusterTopBarProps) {
  const statusDotClass =
    (stats?.activeCount ?? 0) > 0 ? "bg-accent oc-status-breathe" : "bg-success/80";

  return (
    <header className="pointer-events-none absolute inset-x-3 top-3 z-20 flex flex-wrap items-center justify-between gap-2">
      <div className="pointer-events-auto flex flex-wrap items-center gap-1.5 rounded-2xl border border-border-strong bg-surface/92 px-2 py-1.5 shadow-soft backdrop-blur-md">
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            aria-label="返回对话"
            className="inline-flex h-8 items-center gap-1 rounded-xl px-2 text-[12.5px] font-medium text-muted transition-colors hover:bg-hover hover:text-fg"
          >
            <ArrowLeft className="h-4 w-4" />
            <span className="hidden sm:inline">返回</span>
          </button>
        )}

        <div className="flex items-center gap-2 px-1.5">
          <span className={`h-2 w-2 rounded-full ${statusDotClass}`} />
          <h1 className="text-[13.5px] font-semibold tracking-tight text-fg">常驻 Agent 集群</h1>
        </div>

        <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-border" />

        <button
          type="button"
          data-testid="cluster-create-node-btn"
          onClick={onOpenCreateModal}
          className="inline-flex h-8 items-center gap-1 rounded-xl bg-accent px-2.5 text-[12px] font-medium text-accent-fg transition-colors hover:bg-accent-strong"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>新建节点</span>
        </button>

        <button
          type="button"
          data-testid="cluster-demo-flow-btn"
          onClick={onPlayDemoFlow}
          className="inline-flex h-8 items-center gap-1 rounded-xl border border-border bg-surface px-2.5 text-[12px] font-medium text-fg transition-colors hover:bg-hover"
        >
          <Play className="h-3 w-3 text-accent" />
          <span>演示流光</span>
        </button>

        {hubOnly && (
          <button
            type="button"
            data-testid="cluster-seed-starter-btn"
            disabled={busyAction}
            onClick={onSeedStarter}
            className="inline-flex h-8 items-center gap-1.5 rounded-xl bg-accent-soft px-2.5 text-[12px] font-semibold text-accent ring-1 ring-accent/30 transition-colors hover:bg-accent hover:text-accent-fg disabled:opacity-50"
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

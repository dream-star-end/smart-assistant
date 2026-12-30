import type { AssistantClusterStats } from "@openclaude/protocol/browser";
import {
  ArrowLeft,
  LayoutGrid,
  MessageSquare,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
} from "lucide-react";
import { StatusPill } from "../ui/StatusPill";

export interface ClusterTopBarProps {
  readonly stats?: AssistantClusterStats;
  readonly hubOnly: boolean;
  readonly allPaused: boolean;
  readonly busyAction: boolean;
  readonly assistantOpen: boolean;
  readonly assistantStreaming: boolean;
  readonly onBack?: () => void;
  readonly onOpenCreateModal: () => void;
  readonly onRelayout?: () => void;
  readonly onTogglePauseAll?: () => void;
  readonly onRefresh?: () => void;
  readonly onToggleAssistant: () => void;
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

function TopBarPauseAllButton({
  allPaused,
  busyAction,
  onToggle,
}: {
  allPaused: boolean;
  busyAction: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      data-testid="cluster-toggle-pause-all-btn"
      disabled={busyAction}
      onClick={onToggle}
      className={
        allPaused
          ? "inline-flex h-8 items-center gap-1 rounded-xl border border-accent/35 bg-accent-soft px-2.5 text-meta font-medium text-accent transition-colors hover:bg-accent hover:text-accent-fg disabled:opacity-50"
          : "inline-flex h-8 items-center gap-1 rounded-xl border border-border bg-surface px-2.5 text-meta font-medium text-fg transition-colors hover:border-warning/40 hover:text-warning disabled:opacity-50"
      }
    >
      {allPaused ? (
        <PlayCircle className="h-3.5 w-3.5" />
      ) : (
        <PauseCircle className="h-3.5 w-3.5 text-muted" />
      )}
      <span>{allPaused ? "全员恢复" : "全员暂停"}</span>
    </button>
  );
}

function TopBarLeftControls(props: {
  activeHeaderTone: "running" | "done";
  hubOnly: boolean;
  allPaused: boolean;
  busyAction: boolean;
  onBack?: () => void;
  onOpenCreateModal: () => void;
  onRelayout?: () => void;
  onTogglePauseAll?: () => void;
  onRefresh?: () => void;
}) {
  const { activeHeaderTone, hubOnly, allPaused, busyAction } = props;
  return (
    <div className="pointer-events-auto flex flex-wrap items-center gap-1 rounded-2xl border border-border-strong bg-surface/92 px-1.5 py-1 shadow-soft backdrop-blur-md sm:gap-1.5 sm:px-2 sm:py-1.5">
      {props.onBack && (
        <button
          type="button"
          onClick={props.onBack}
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
        onClick={props.onOpenCreateModal}
        className="inline-flex h-8 items-center gap-1 rounded-xl bg-accent px-2.5 text-meta font-medium text-accent-fg transition-colors hover:bg-accent-strong"
      >
        <Plus className="h-3.5 w-3.5" />
        <span>新建节点</span>
      </button>
      {!hubOnly && props.onRelayout && (
        <button
          type="button"
          data-testid="cluster-relayout-btn"
          disabled={busyAction}
          onClick={props.onRelayout}
          className="hidden h-8 items-center gap-1 rounded-xl border border-border bg-surface px-2.5 text-meta font-medium text-fg transition-colors hover:bg-hover disabled:opacity-50 sm:inline-flex"
        >
          <LayoutGrid className="h-3.5 w-3.5 text-muted" />
          <span>整理排版</span>
        </button>
      )}
      {!hubOnly && props.onTogglePauseAll && (
        <TopBarPauseAllButton
          allPaused={allPaused}
          busyAction={busyAction}
          onToggle={props.onTogglePauseAll}
        />
      )}
      {props.onRefresh && (
        <button
          type="button"
          data-testid="cluster-refresh-btn"
          disabled={busyAction}
          aria-label="刷新状态"
          title="刷新集群状态"
          onClick={props.onRefresh}
          className="inline-flex h-8 w-8 items-center justify-center rounded-xl text-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

function TopBarAssistantToggle({
  open,
  streaming,
  onToggle,
}: {
  open: boolean;
  streaming: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      data-testid="cluster-assistant-toggle-btn"
      aria-expanded={open}
      aria-label={open ? "收起个人助理面板" : "展开个人助理面板"}
      onClick={onToggle}
      className={
        open || streaming
          ? "inline-flex h-9 items-center gap-1.5 rounded-2xl border border-accent/40 bg-accent-soft/92 px-3 text-caption font-semibold text-accent shadow-soft backdrop-blur-md transition-colors hover:bg-accent hover:text-accent-fg"
          : "inline-flex h-9 items-center gap-1.5 rounded-2xl border border-border-strong bg-surface/92 px-3 text-caption font-medium text-fg shadow-soft backdrop-blur-md transition-colors hover:border-accent/40 hover:text-accent"
      }
    >
      <StatusPill status={streaming ? "running" : "done"} size="sm" decorative />
      <MessageSquare className="h-3.5 w-3.5" />
      <span>个人助理</span>
    </button>
  );
}

export function ClusterTopBar({
  stats,
  hubOnly,
  allPaused,
  busyAction,
  assistantOpen,
  assistantStreaming,
  onBack,
  onOpenCreateModal,
  onRelayout,
  onTogglePauseAll,
  onRefresh,
  onToggleAssistant,
}: ClusterTopBarProps) {
  const activeHeaderTone = (stats?.activeCount ?? 0) > 0 ? "running" : "done";

  return (
    <header className="pointer-events-none absolute inset-x-2 top-2 z-20 flex flex-wrap items-center justify-between gap-1.5 sm:inset-x-3 sm:top-3 sm:gap-2">
      <TopBarLeftControls
        activeHeaderTone={activeHeaderTone}
        hubOnly={hubOnly}
        allPaused={allPaused}
        busyAction={busyAction}
        onBack={onBack}
        onOpenCreateModal={onOpenCreateModal}
        onRelayout={onRelayout}
        onTogglePauseAll={onTogglePauseAll}
        onRefresh={onRefresh}
      />

      <div className="pointer-events-auto flex flex-wrap items-center gap-1.5 sm:gap-2">
        {stats && <ClusterStatsPill stats={stats} />}
        <TopBarAssistantToggle
          open={assistantOpen}
          streaming={assistantStreaming}
          onToggle={onToggleAssistant}
        />
      </div>
    </header>
  );
}

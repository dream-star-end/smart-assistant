import type {
  ClusterModelTier,
  ClusterNode,
  ClusterNodeApproval,
  ClusterNodeIcon,
  ClusterNodeStatus,
} from "@openclaude/protocol/browser";
import {
  Bot,
  Brain,
  Code2,
  PenLine,
  Plus,
  Radar,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import type { PointerEvent as ReactPointerEvent } from "react";
import type { SemanticTone } from "../../lib/ui/statusTone";
import { StatusPill } from "../ui/StatusPill";
import { NODE_CARD_WIDTH } from "./clusterGeometry";
import { formatCompactModelBadge } from "./clusterModelFormat";

const STATUS_META: Record<
  ClusterNodeStatus,
  { label: string; tone: SemanticTone; breathe?: boolean; textClass: string }
> = {
  running: { label: "运行中…", tone: "running", breathe: true, textClass: "text-accent" },
  approval: { label: "待你拍板", tone: "attention", breathe: true, textClass: "text-warning" },
  paused: { label: "已暂停", tone: "idle", textClass: "text-faint" },
  error: { label: "异常", tone: "failed", textClass: "text-danger" },
  sleep: { label: "休眠 · 0 tok", tone: "done", textClass: "text-faint" },
};

const TIER_LABELS: Record<ClusterModelTier, string> = {
  fast: "快模",
  balanced: "均衡",
  heavy: "强推理",
};

const TIER_BADGE_CLASSES: Record<ClusterModelTier, string> = {
  fast: "bg-hover text-muted",
  balanced: "bg-info-soft text-info",
  heavy: "bg-accent-soft text-accent font-medium",
};

const ICON_TILE_BY_STATUS: Record<ClusterNodeStatus, string> = {
  running: "bg-accent-soft text-accent",
  approval: "bg-warning-soft text-warning",
  error: "oc-icon-badge-danger text-danger",
  sleep: "bg-hover text-muted",
  paused: "bg-hover text-muted",
};

export function ClusterIconGlyph({
  icon,
  className = "h-4 w-4",
}: {
  icon: ClusterNodeIcon;
  className?: string;
}) {
  if (icon === "hub") return <Bot className={className} />;
  if (icon === "radar") return <Radar className={className} />;
  if (icon === "brain") return <Brain className={className} />;
  if (icon === "pen") return <PenLine className={className} />;
  if (icon === "code") return <Code2 className={className} />;
  if (icon === "shield") return <ShieldCheck className={className} />;
  return <Sparkles className={className} />;
}

export function modelTierLabel(tier: ClusterModelTier, isHub: boolean): string {
  return isHub ? "总控" : TIER_LABELS[tier];
}

export function nodeStatusMeta(status: ClusterNodeStatus) {
  return STATUS_META[status];
}

function resolveCardBorderClass(
  node: ClusterNode,
  selected: boolean,
  isLinkTarget: boolean,
): string {
  if (isLinkTarget) return "border-accent ring-2 ring-accent/35";
  if (selected) return "border-accent ring-2 ring-accent/20";
  if (node.status === "approval") return "border-warning/60";
  if (node.status === "error") return "border-border-control ring-1 ring-danger/45";
  return node.isHub ? "border-border-strong" : "border-border hover:border-border-strong";
}

function resolveGlowClass(status: ClusterNodeStatus): string {
  if (status === "running") return "oc-cluster-node-running";
  if (status === "approval") return "oc-cluster-node-approval";
  return "";
}

function ClusterNodeHeader({
  node,
  onSelectNode,
}: {
  node: ClusterNode;
  onSelectNode: (nodeId: string) => void;
}) {
  const tileClass = node.isHub ? "bg-accent-soft text-accent" : ICON_TILE_BY_STATUS[node.status];
  const explicitModel = !node.isHub ? node.model?.trim() || "" : "";
  const badgeClass = node.isHub
    ? "bg-accent-soft text-accent font-semibold"
    : explicitModel
      ? "max-w-[112px] truncate bg-accent-soft text-accent font-medium"
      : TIER_BADGE_CLASSES[node.modelTier];
  const badgeText = explicitModel
    ? formatCompactModelBadge(explicitModel)
    : modelTierLabel(node.modelTier, node.isHub);

  return (
    <div className="flex items-center gap-2">
      <div className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${tileClass}`}>
        <ClusterIconGlyph icon={node.icon} className="h-3.5 w-3.5" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-1.5">
          <button
            type="button"
            onClick={(e) => {
              if (e.detail !== 0) return;
              onSelectNode(node.id);
            }}
            className="truncate text-left text-body font-semibold leading-tight text-fg outline-none focus-visible:underline"
          >
            {node.name}
          </button>
          <span
            data-testid={`cluster-node-model-badge-${node.id}`}
            title={explicitModel || undefined}
            className={`shrink-0 rounded-full px-1.5 py-0.5 text-micro leading-none ${badgeClass}`}
          >
            {badgeText}
          </span>
        </div>
        <p className="mt-0.5 truncate text-caption leading-tight text-faint">{node.role}</p>
      </div>
    </div>
  );
}

function formatNodeTriggerLabel(node: ClusterNode): string {
  const hasWebhook = Boolean(node.webhook?.enabled);
  const schedule = node.scheduleMode === "interval" ? `每 ${node.intervalHours}h` : null;
  if (hasWebhook && schedule) return `${schedule} · Webhook`;
  if (hasWebhook) return "Webhook";
  return schedule ?? "按需唤醒";
}

function ClusterNodeFooter({ node }: { node: ClusterNode }) {
  const statusInfo = nodeStatusMeta(node.status);
  const maxWakes = Math.max(1, node.maxWakesPerDay);
  const quotaPct = Math.min(100, Math.round((node.wakesToday / maxWakes) * 100));
  const quotaBarClass =
    quotaPct >= 100 ? "bg-danger" : quotaPct >= 80 ? "bg-warning" : "bg-accent/75";
  const triggerLabel = formatNodeTriggerLabel(node);

  return (
    <>
      <div className="mt-2.5 flex items-center justify-between gap-2 text-caption">
        <span className={`inline-flex items-center gap-1.5 font-medium ${statusInfo.textClass}`}>
          <StatusPill
            tone={statusInfo.tone}
            size="sm"
            decorative
            className={statusInfo.breathe ? "oc-status-breathe" : undefined}
          />
          <span>{statusInfo.label}</span>
        </span>
        <span
          data-testid={`cluster-node-trigger-${node.id}`}
          title={triggerLabel}
          className="truncate text-micro text-faint"
        >
          {triggerLabel}
        </span>
      </div>
      <div className="mt-2 flex items-center gap-2">
        <div
          className="h-1 flex-1 overflow-hidden rounded-full bg-hover"
          title={`今日唤醒 ${node.wakesToday} / ${maxWakes}`}
        >
          <div
            className={`h-full rounded-full transition-[width] duration-200 ${quotaBarClass}`}
            style={{ width: `${quotaPct}%` }}
          />
        </div>
        <span className="shrink-0 text-micro tabular-nums text-faint">
          {node.wakesToday}/{maxWakes}
        </span>
      </div>
    </>
  );
}

function ClusterNodeApprovalBar({
  nodeId,
  approval,
  busy,
  onResolveApproval,
}: {
  nodeId: string;
  approval: ClusterNodeApproval;
  busy: boolean;
  onResolveApproval: (confirmationId: string, action: "confirm" | "cancel") => void;
}) {
  return (
    <div
      data-testid={`cluster-node-approval-${nodeId}`}
      onPointerDown={(e) => e.stopPropagation()}
      className="mt-2.5 rounded-lg border border-warning/30 bg-warning-soft px-2 py-1.5"
    >
      <p className="truncate text-caption font-medium text-warning" title={approval.title}>
        {approval.title}
      </p>
      <div className="mt-1.5 flex items-center gap-1.5">
        <button
          type="button"
          disabled={busy}
          onClick={(e) => {
            e.stopPropagation();
            onResolveApproval(approval.confirmationId, "confirm");
          }}
          className="flex-1 rounded-md bg-warning px-2 py-1 text-caption font-medium text-warning-fg transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {busy ? "处理中…" : "批准放行"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={(e) => {
            e.stopPropagation();
            onResolveApproval(approval.confirmationId, "cancel");
          }}
          className="rounded-md border border-border bg-surface px-2 py-1 text-caption font-medium text-muted transition-colors hover:bg-hover disabled:opacity-50"
        >
          驳回
        </button>
      </div>
    </div>
  );
}

export interface ClusterNodeCardProps {
  readonly node: ClusterNode;
  readonly x: number;
  readonly y: number;
  readonly liveBubbleOverride?: string | null;
  readonly selected: boolean;
  readonly isDragging: boolean;
  readonly isLinkTarget: boolean;
  readonly isLinkingFromHere: boolean;
  readonly busyApprovalId: string | null;
  readonly onPointerDownNode: (nodeId: string, e: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerDownLinkHandle: (nodeId: string, e: ReactPointerEvent<HTMLButtonElement>) => void;
  readonly onSelectNode: (nodeId: string) => void;
  readonly onResolveApproval: (confirmationId: string, action: "confirm" | "cancel") => void;
}

export function ClusterNodeCard({
  node,
  x,
  y,
  liveBubbleOverride,
  selected,
  isDragging,
  isLinkTarget,
  isLinkingFromHere,
  busyApprovalId,
  onPointerDownNode,
  onPointerDownLinkHandle,
  onSelectNode,
  onResolveApproval,
}: ClusterNodeCardProps) {
  const bubbleText = liveBubbleOverride?.trim() || node.liveBubble?.trim() || "";
  const statusInfo = nodeStatusMeta(node.status);
  const borderClass = resolveCardBorderClass(node, selected, isLinkTarget);
  const glowClass = resolveGlowClass(node.status);
  const handleVisibleClass =
    selected || isLinkingFromHere
      ? "opacity-100"
      : "opacity-0 group-hover:opacity-100 [@media(hover:none)]:opacity-100";

  return (
    <article
      data-testid={`cluster-node-${node.id}`}
      data-cluster-node-id={node.id}
      aria-label={`${node.name}，${statusInfo.label}`}
      style={{ width: NODE_CARD_WIDTH, transform: `translate3d(${x}px, ${y}px, 0)` }}
      onPointerDown={(e) => onPointerDownNode(node.id, e)}
      className={`group absolute left-0 top-0 rounded-xl border bg-surface px-3 py-2.5 shadow-soft outline-none transition-[border-color,box-shadow,opacity] duration-150 focus-within:ring-2 focus-within:ring-ring ${borderClass} ${glowClass} ${
        isDragging ? "z-30 cursor-grabbing shadow-float" : "z-10 cursor-grab"
      } ${node.status === "paused" ? "opacity-75" : ""}`}
    >
      {bubbleText && (
        <div
          data-testid={`cluster-node-bubble-${node.id}`}
          title={bubbleText}
          className="pointer-events-none absolute -top-9 left-1/2 z-20 max-w-[236px] -translate-x-1/2 truncate rounded-full border border-border-strong bg-elevated px-2.5 py-1 text-caption font-medium text-fg shadow-pop animate-pop"
        >
          {bubbleText}
          <span
            aria-hidden="true"
            className="absolute -bottom-1 left-1/2 h-2 w-2 -translate-x-1/2 rotate-45 border-b border-r border-border-strong bg-elevated"
          />
        </div>
      )}

      <ClusterNodeHeader node={node} onSelectNode={onSelectNode} />
      <ClusterNodeFooter node={node} />

      {node.approval && (
        <ClusterNodeApprovalBar
          nodeId={node.id}
          approval={node.approval}
          busy={busyApprovalId === node.approval.confirmationId}
          onResolveApproval={onResolveApproval}
        />
      )}

      <button
        type="button"
        data-testid={`cluster-link-handle-${node.id}`}
        aria-label={`从 ${node.name} 拖出连线`}
        title="拖拽连接到下一个节点"
        onPointerDown={(e) => {
          e.stopPropagation();
          onPointerDownLinkHandle(node.id, e);
        }}
        onClick={(e) => e.stopPropagation()}
        className={`absolute -right-3 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full border border-border-strong bg-surface text-muted shadow-soft transition-all hover:scale-105 hover:border-accent hover:bg-accent hover:text-accent-fg ${handleVisibleClass}`}
      >
        <Plus className="h-3.5 w-3.5" />
      </button>
    </article>
  );
}

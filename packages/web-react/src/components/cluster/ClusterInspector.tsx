import type {
  AssistantClusterSnapshot,
  ClusterEdge,
  ClusterIntervalHours,
  ClusterModelTier,
  ClusterNode,
  ClusterNodeApproval,
  PatchClusterEdgeRequest,
  PatchClusterNodeRequest,
} from "@openclaude/protocol/browser";
import {
  AlertTriangle,
  Check,
  Clock,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { useState, type FormEvent } from "react";
import type { AuthSession, PublicModel } from "../../lib/types";
import { StatusPill } from "../ui/StatusPill";
import { ClusterEdgeInspector } from "./ClusterEdgeInspector";
import { InspectorHeader, InspectorShell, formatClusterTime } from "./ClusterInspectorChrome";
import { ClusterIconGlyph, nodeStatusMeta } from "./ClusterNodeCard";
import { ClusterNodeExecutionSection } from "./ClusterNodeExecutionSection";
import {
  NodeQuotaAndDutySection,
  NodeSteerAndLogsSection,
} from "./ClusterNodeInspectorSections";
import { ClusterNodeWebhookSection } from "./ClusterNodeWebhookSection";
import { formatModelOptionLabel, resolveSelectedModelLabel } from "./clusterModelFormat";

const MODEL_TIERS: readonly { value: ClusterModelTier; label: string; hint: string }[] = [
  { value: "fast", label: "快模", hint: "低消耗巡检" },
  { value: "balanced", label: "均衡", hint: "常规编排" },
  { value: "heavy", label: "强推理", hint: "深度研判" },
];

const INTERVAL_OPTIONS: readonly ClusterIntervalHours[] = [1, 6, 12, 24];

function NodeIdentityEditForm({
  node,
  busy,
  onPatchNode,
  onCancel,
}: {
  node: ClusterNode;
  busy: boolean;
  onPatchNode: (nodeId: string, patch: PatchClusterNodeRequest) => Promise<void>;
  onCancel: () => void;
}) {
  const [nameDraft, setNameDraft] = useState(node.name);
  const [roleDraft, setRoleDraft] = useState(node.role);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmedName = nameDraft.trim();
    const trimmedRole = roleDraft.trim();
    if (!trimmedName) return;
    if (trimmedName !== node.name || trimmedRole !== node.role) {
      await onPatchNode(node.id, { name: trimmedName, role: trimmedRole });
    }
    onCancel();
  };

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onCancel();
        }
      }}
      className="space-y-2 border-b border-border px-4 py-3"
    >
      <div className="flex items-center gap-1.5">
        <input
          type="text"
          aria-label="节点名称"
          required
          value={nameDraft}
          disabled={busy}
          onChange={(e) => setNameDraft(e.target.value)}
          placeholder="节点名称"
          className="oc-field-control min-w-0 flex-1 rounded-lg px-2.5 py-1 text-meta font-semibold text-fg outline-none"
        />
        <button
          type="submit"
          disabled={busy || !nameDraft.trim()}
          aria-label="保存名称与角色"
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-fg hover:bg-accent-strong disabled:opacity-45"
        >
          <Check className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          aria-label="取消编辑名称"
          onClick={onCancel}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-muted hover:bg-hover"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <input
        type="text"
        aria-label="角色副标题"
        value={roleDraft}
        disabled={busy}
        onChange={(e) => setRoleDraft(e.target.value)}
        placeholder="角色副标题"
        className="oc-field-control w-full rounded-lg px-2.5 py-1 text-caption text-fg outline-none"
      />
    </form>
  );
}

function NodeIdentityHeader({
  node,
  busy,
  onPatchNode,
  onClose,
}: {
  node: ClusterNode;
  busy: boolean;
  onPatchNode: (nodeId: string, patch: PatchClusterNodeRequest) => Promise<void>;
  onClose: () => void;
}) {
  const [editing, setEditing] = useState(false);

  if (editing) {
    return (
      <NodeIdentityEditForm
        key={`${node.id}-${node.name}-${node.role}`}
        node={node}
        busy={busy}
        onPatchNode={onPatchNode}
        onCancel={() => setEditing(false)}
      />
    );
  }

  return (
    <InspectorHeader
      icon={<ClusterIconGlyph icon={node.icon} className="h-4 w-4" />}
      iconClass={node.isHub ? "bg-accent-soft text-accent" : "bg-hover text-muted"}
      title={node.name}
      badge={node.isHub ? "总控" : undefined}
      subtitle={node.role}
      actions={
        <button
          type="button"
          disabled={busy}
          aria-label="编辑名称与角色"
          title="编辑节点名称与角色副标题"
          onClick={() => setEditing(true)}
          className="rounded-lg p-1 text-faint transition-colors hover:bg-hover hover:text-fg disabled:opacity-45"
        >
          <Pencil className="h-3.5 w-3.5" />
        </button>
      }
      onClose={onClose}
    />
  );
}

function NodeApprovalBanner({
  approval,
  pendingApprovalCount,
  busy,
  onResolveApproval,
}: {
  approval: ClusterNodeApproval;
  pendingApprovalCount?: number;
  busy: boolean;
  onResolveApproval: (confirmationId: string, action: "confirm" | "cancel") => Promise<void>;
}) {
  const extraCount = (pendingApprovalCount ?? 0) > 1 ? (pendingApprovalCount ?? 1) - 1 : 0;

  return (
    <div className="rounded-xl border border-warning/35 bg-warning-soft p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-meta font-semibold text-warning">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">待你拍板：{approval.title}</span>
        </div>
        {extraCount > 0 && (
          <span
            data-testid="cluster-pending-approval-count"
            className="shrink-0 rounded-full bg-surface px-2 py-0.5 text-micro font-semibold text-warning"
          >
            还有 {extraCount} 项待拍板
          </span>
        )}
      </div>
      <p className="mt-1 text-caption leading-relaxed text-muted">{approval.reason}</p>
      <div className="mt-2.5 flex gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void onResolveApproval(approval.confirmationId, "confirm")}
          className="flex-1 rounded-lg bg-warning px-2.5 py-1.5 text-meta font-medium text-warning-fg hover:opacity-90 disabled:opacity-50"
        >
          批准放行
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void onResolveApproval(approval.confirmationId, "cancel")}
          className="rounded-lg border border-border bg-surface px-3 py-1.5 text-meta font-medium text-muted hover:bg-hover disabled:opacity-50"
        >
          驳回
        </button>
      </div>
    </div>
  );
}

function NodeModelSection({
  node,
  models,
  busy,
  onPatchNode,
}: {
  node: ClusterNode;
  models?: readonly PublicModel[];
  busy: boolean;
  onPatchNode: (nodeId: string, patch: PatchClusterNodeRequest) => Promise<void>;
}) {
  const currentModel = node.model?.trim() || "";
  const catalog = models ?? [];
  const hasCurrentInCatalog = Boolean(currentModel && catalog.some((m) => m.id === currentModel));
  const pinnedLabel = currentModel ? resolveSelectedModelLabel(currentModel, catalog) : "";

  return (
    <section className="space-y-2">
      <div className="text-meta font-medium text-muted">模型快慢分层</div>
      <div className="grid grid-cols-3 gap-1 rounded-xl border border-border bg-bg/70 p-1">
        {MODEL_TIERS.map((tier) => {
          const active = node.modelTier === tier.value;
          return (
            <button
              key={tier.value}
              type="button"
              disabled={busy}
              aria-pressed={active}
              onClick={() => {
                if (!active) void onPatchNode(node.id, { modelTier: tier.value });
              }}
              className={`rounded-lg px-2 py-1.5 text-center transition-colors ${
                active
                  ? "bg-surface text-accent shadow-soft ring-1 ring-border-strong"
                  : "text-muted hover:bg-hover hover:text-fg"
              }`}
            >
              <div className="text-meta font-semibold leading-tight">{tier.label}</div>
              <div className="mt-0.5 text-micro text-faint">{tier.hint}</div>
            </button>
          );
        })}
      </div>

      <div className="space-y-1">
        <label htmlFor="cluster-node-model-select" className="text-caption font-medium text-muted">
          指定具体模型
        </label>
        <select
          id="cluster-node-model-select"
          aria-label="指定具体模型"
          data-testid="cluster-node-model-select"
          value={currentModel}
          disabled={busy}
          onChange={(e) => {
            const next = e.target.value.trim();
            void onPatchNode(node.id, { model: next || null });
          }}
          className="oc-field-control h-[34px] w-full rounded-xl px-2.5 text-meta text-fg outline-none disabled:opacity-50"
        >
          <option value="">自动按档位映射（推荐）</option>
          {currentModel && !hasCurrentInCatalog && (
            <option value={currentModel}>{currentModel}（当前已指定）</option>
          )}
          {catalog.map((m) => (
            <option key={m.id} value={m.id} disabled={Boolean(m.degraded)}>
              {formatModelOptionLabel(m)}
            </option>
          ))}
        </select>
        {currentModel && (
          <div
            data-testid="cluster-node-model-pinned"
            className="flex items-center justify-between gap-2 rounded-lg border border-border bg-bg/60 px-2.5 py-1.5 text-caption"
          >
            <span className="min-w-0 truncate text-muted" title={currentModel}>
              已固定模型：<span className="font-medium text-fg">{pinnedLabel}</span>
            </span>
            <button
              type="button"
              data-testid="cluster-node-model-reset-btn"
              disabled={busy}
              onClick={() => void onPatchNode(node.id, { model: null })}
              className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-micro font-medium text-accent transition-colors hover:bg-accent-soft disabled:opacity-45"
            >
              <RotateCcw className="h-3 w-3" />
              <span>恢复自动</span>
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

function NodeScheduleSection({
  node,
  busy,
  onPatchNode,
}: {
  node: ClusterNode;
  busy: boolean;
  onPatchNode: (nodeId: string, patch: PatchClusterNodeRequest) => Promise<void>;
}) {
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2 text-meta font-medium text-muted">
        <span className="inline-flex items-center gap-1.5">
          <Clock className="h-3.5 w-3.5 text-faint" />
          <span>触发方式</span>
        </span>
        {node.scheduleMode === "interval" && node.nextRunAt && (
          <span data-testid="cluster-node-next-run" className="text-micro tabular-nums text-faint">
            下次巡检：{formatClusterTime(node.nextRunAt)}
          </span>
        )}
      </div>
      <div className="grid grid-cols-2 gap-1.5">
        {(["manual", "interval"] as const).map((mode) => {
          const active = node.scheduleMode === mode;
          const patch: PatchClusterNodeRequest =
            mode === "interval"
              ? { scheduleMode: "interval", intervalHours: node.intervalHours }
              : { scheduleMode: "manual" };
          return (
            <button
              key={mode}
              type="button"
              disabled={busy}
              aria-pressed={active}
              onClick={() => void onPatchNode(node.id, patch)}
              className={`rounded-lg border px-2.5 py-1.5 text-meta font-medium transition-colors ${
                active
                  ? "border-accent/50 bg-accent-soft text-accent"
                  : "border-border bg-surface text-muted hover:bg-hover"
              }`}
            >
              {mode === "manual" ? "手动 / 上游唤醒" : "定时常驻巡检"}
            </button>
          );
        })}
      </div>
      {node.scheduleMode === "interval" && (
        <div className="flex items-center gap-1">
          {INTERVAL_OPTIONS.map((h) => (
            <button
              key={h}
              type="button"
              disabled={busy}
              onClick={() =>
                void onPatchNode(node.id, { scheduleMode: "interval", intervalHours: h })
              }
              className={`flex-1 rounded-lg border py-1 text-caption font-medium transition-colors ${
                node.intervalHours === h
                  ? "border-accent bg-accent-soft text-accent"
                  : "border-border bg-surface text-muted hover:bg-hover"
              }`}
            >
              每 {h}h
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

function NodeActionFooter({
  node,
  busy,
  onWakeNode,
  onPatchNode,
  onDeleteNode,
}: {
  node: ClusterNode;
  busy: boolean;
  onWakeNode: (nodeId: string) => Promise<void>;
  onPatchNode: (nodeId: string, patch: PatchClusterNodeRequest) => Promise<void>;
  onDeleteNode: (nodeId: string) => Promise<void>;
}) {
  const paused = node.status === "paused";
  return (
    <div className="flex items-center gap-2 border-t border-border bg-surface px-4 py-2.5">
      <button
        type="button"
        disabled={busy || paused || node.status === "running"}
        onClick={() => void onWakeNode(node.id)}
        className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-accent px-3 py-2 text-meta font-medium text-accent-fg transition-colors hover:bg-accent-strong disabled:opacity-45"
      >
        <Zap className="h-3.5 w-3.5" />
        <span>立即唤醒</span>
      </button>
      {!node.isHub && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void onPatchNode(node.id, { paused: !paused })}
          className="inline-flex items-center gap-1 rounded-xl border border-border-strong bg-surface px-3 py-2 text-meta font-medium text-fg transition-colors hover:bg-hover disabled:opacity-45"
        >
          {paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
          <span>{paused ? "恢复" : "暂停"}</span>
        </button>
      )}
      {!node.isHub && (
        <button
          type="button"
          disabled={busy}
          aria-label="删除节点"
          title="删除节点"
          onClick={() => void onDeleteNode(node.id)}
          className="inline-flex items-center justify-center rounded-xl border border-border bg-surface px-2.5 py-2 text-danger transition-colors hover:bg-danger hover:text-danger-fg disabled:opacity-45"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

function NodeStatusSummaryBar({ node }: { node: ClusterNode }) {
  const statusInfo = nodeStatusMeta(node.status);
  return (
    <div className="flex items-center justify-between rounded-xl border border-border bg-bg/60 px-3 py-2 text-meta">
      <span className={`inline-flex items-center gap-1.5 font-medium ${statusInfo.textClass}`}>
        <StatusPill
          tone={statusInfo.tone}
          size="sm"
          decorative
          className={statusInfo.breathe ? "oc-status-breathe" : undefined}
        />
        {statusInfo.label}
      </span>
      <span className="text-caption tabular-nums text-faint">
        今日 {node.wakesToday}/{node.maxWakesPerDay} 次
      </span>
    </div>
  );
}

function ClusterNodeInspector(props: {
  auth: AuthSession | null;
  node: ClusterNode;
  models?: readonly PublicModel[];
  snapshotRevision: number;
  busy: boolean;
  onClose: () => void;
  onPatchNode: (nodeId: string, patch: PatchClusterNodeRequest) => Promise<void>;
  onWakeNode: (nodeId: string) => Promise<void>;
  onSteerNode: (nodeId: string, message: string) => Promise<void>;
  onDeleteNode: (nodeId: string) => Promise<void>;
  onResolveApproval: (confirmationId: string, action: "confirm" | "cancel") => Promise<void>;
  onApplySnapshot: (snapshot: AssistantClusterSnapshot) => void;
  onShowToast: (
    message: string,
    tone?: "info" | "success" | "warning" | "error",
  ) => void;
}) {
  const { node, busy } = props;

  return (
    <InspectorShell ariaLabel="节点检查器" onClose={props.onClose}>
      <NodeIdentityHeader
        key={`header-${node.id}`}
        node={node}
        busy={busy}
        onPatchNode={props.onPatchNode}
        onClose={props.onClose}
      />

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3 [scrollbar-width:thin]">
        <NodeStatusSummaryBar node={node} />
        <ClusterNodeExecutionSection
          auth={props.auth}
          node={node}
          snapshotRevision={props.snapshotRevision}
        />
        {node.approval && (
          <NodeApprovalBanner
            approval={node.approval}
            pendingApprovalCount={node.pendingApprovalCount}
            busy={busy}
            onResolveApproval={props.onResolveApproval}
          />
        )}
        <NodeQuotaAndDutySection
          key={`quota-${node.id}`}
          node={node}
          busy={busy}
          onPatchNode={props.onPatchNode}
        />
        <NodeModelSection
          node={node}
          models={props.models}
          busy={busy}
          onPatchNode={props.onPatchNode}
        />
        <NodeScheduleSection node={node} busy={busy} onPatchNode={props.onPatchNode} />
        <ClusterNodeWebhookSection
          key={`webhook-${node.id}`}
          auth={props.auth}
          node={node}
          busy={busy}
          onApplySnapshot={props.onApplySnapshot}
          onShowToast={props.onShowToast}
        />
        <NodeSteerAndLogsSection
          key={`steer-${node.id}`}
          node={node}
          busy={busy}
          onSteerNode={props.onSteerNode}
          onPatchNode={props.onPatchNode}
        />
      </div>

      <NodeActionFooter
        node={node}
        busy={busy}
        onWakeNode={props.onWakeNode}
        onPatchNode={props.onPatchNode}
        onDeleteNode={props.onDeleteNode}
      />
    </InspectorShell>
  );
}

export interface ClusterInspectorProps {
  readonly auth: AuthSession | null;
  readonly node: ClusterNode | null;
  readonly edge: ClusterEdge | null;
  readonly nodesById: ReadonlyMap<string, ClusterNode>;
  readonly models?: readonly PublicModel[];
  readonly snapshotRevision: number;
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onPatchNode: (nodeId: string, patch: PatchClusterNodeRequest) => Promise<void>;
  readonly onWakeNode: (nodeId: string) => Promise<void>;
  readonly onSteerNode: (nodeId: string, message: string) => Promise<void>;
  readonly onDeleteNode: (nodeId: string) => Promise<void>;
  readonly onResolveApproval: (confirmationId: string, action: "confirm" | "cancel") => Promise<void>;
  readonly onPatchEdge: (edgeId: string, patch: PatchClusterEdgeRequest) => Promise<void>;
  readonly onTestEdge: (edgeId: string) => Promise<void>;
  readonly onDeleteEdge: (edgeId: string) => Promise<void>;
  readonly onApplySnapshot: (snapshot: AssistantClusterSnapshot) => void;
  readonly onShowToast: (
    message: string,
    tone?: "info" | "success" | "warning" | "error",
  ) => void;
}

export function ClusterInspector(props: ClusterInspectorProps) {
  if (props.node) {
    return (
      <ClusterNodeInspector
        auth={props.auth}
        node={props.node}
        models={props.models}
        snapshotRevision={props.snapshotRevision}
        busy={props.busy}
        onClose={props.onClose}
        onPatchNode={props.onPatchNode}
        onWakeNode={props.onWakeNode}
        onSteerNode={props.onSteerNode}
        onDeleteNode={props.onDeleteNode}
        onResolveApproval={props.onResolveApproval}
        onApplySnapshot={props.onApplySnapshot}
        onShowToast={props.onShowToast}
      />
    );
  }
  if (props.edge) {
    return (
      <ClusterEdgeInspector
        edge={props.edge}
        nodesById={props.nodesById}
        busy={props.busy}
        onClose={props.onClose}
        onPatchEdge={props.onPatchEdge}
        onTestEdge={props.onTestEdge}
        onDeleteEdge={props.onDeleteEdge}
      />
    );
  }
  return null;
}

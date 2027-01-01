import { ReportSettings, type WakeWorker } from "./ClusterReporting";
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
          <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">待你拍板：{approval.title}</span>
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
      <p className="mt-1 text-caption text-muted">有效至 {formatClusterTime(approval.expiresAt)}</p>
      <div className="mt-2.5 flex gap-2 [&_button]:min-h-11 [&_button]:min-w-11">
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
  const active = node.scheduleMode === "interval";
  const [hours, setHours] = useState(node.intervalHours);
  const [start, setStart] = useState("");
  const daily = 24 / hours;
  const shortfall = Math.max(0, daily - node.maxWakesPerDay);
  const apply = () => {
    const anchor = new Date();
    if (start) {
      const [hour, minute] = start.split(":").map(Number);
      anchor.setHours(hour!, minute!, 0, 0);
      if (anchor.getTime() <= Date.now()) anchor.setDate(anchor.getDate() + 1);
    }
    void onPatchNode(node.id, { scheduleMode: "interval", intervalHours: hours,
      ...(start ? { scheduleAnchor: anchor.getTime() } : {}) });
  };
  return (
    <section className="space-y-2 rounded-xl border border-border bg-bg/60 p-3">
      <div className="flex items-center justify-between gap-2 text-meta font-medium">
        <span className="inline-flex items-center gap-1.5">
          <Clock className="h-3.5 w-3.5 text-faint" />
          {active ? `每 ${node.intervalHours} 小时` : "按需唤醒"}
        </span>
        {active && node.nextRunAt && (
          <span data-testid="cluster-node-next-run" className="text-caption tabular-nums text-muted">
            下次巡检：{formatClusterTime(node.nextRunAt)}
          </span>
        )}
      </div>
      <div className="flex items-center gap-1">
        {INTERVAL_OPTIONS.map(h => (
          <button type="button" key={h} disabled={busy} aria-pressed={hours === h} onClick={() => setHours(h)}
            className="min-h-11 flex-1 rounded-lg border border-border bg-surface text-caption font-medium aria-pressed:border-accent aria-pressed:text-accent sm:min-h-8">
            每 {h}h
          </button>
        ))}
      </div>
      <label className="flex items-center justify-between gap-2 text-caption text-muted">
        开始时间（本地，可选）
        <input type="time" value={start} disabled={busy} onChange={e => setStart(e.target.value)}
          className="oc-field-control h-11 min-w-0 rounded-lg px-2 text-meta text-fg sm:h-8" />
      </label>
      <p className="text-caption text-muted">
        {start ? `从下一次 ${start} 起` : active && hours === node.intervalHours ? "保持原计划" : `首次在 ${hours} 小时后`}，每天计划 {daily} 次。手动和事件唤醒共用上限。
      </p>
      {shortfall > 0 && <p className="text-caption font-medium text-warning">每天上限 {node.maxWakesPerDay} 次，至少差 {shortfall} 次。可调整频率或在下方修改上限。</p>}
      {node.status === "paused" && <p className="text-caption text-warning">当前已暂停，保存后仍需手动恢复。</p>}
      <div className="flex flex-wrap gap-2">
        {(!active || hours !== node.intervalHours || start) && <button type="button" disabled={busy} onClick={apply}
          className="min-h-11 flex-1 rounded-lg bg-accent px-3 text-meta font-medium text-accent-fg sm:min-h-8">
          {active || node.status === "paused" ? "保存计划" : "启用定时巡检"}
        </button>}
        {active && <button type="button" disabled={busy} onClick={() => void onPatchNode(node.id, {scheduleMode:"manual"})}
          className="min-h-11 rounded-lg border border-border bg-surface px-3 text-meta sm:min-h-8">关闭定时</button>}
      </div>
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
  onWakeNode: WakeWorker;
  onPatchNode: (nodeId: string, patch: PatchClusterNodeRequest) => Promise<void>;
  onDeleteNode: (nodeId: string) => Promise<void>;
}) {
  const paused = node.status === "paused";
  return (
    <div className="flex items-center gap-2 border-t border-border bg-surface px-4 py-2.5 [&_button]:min-h-11">
      <button
        type="button"
        disabled={busy || paused || !!node.approval || node.wakesToday >= node.maxWakesPerDay || node.status === "running"}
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
          <span>{paused ? "恢复" : "暂停后续"}</span>
        </button>
      )}
      {!node.isHub && (
        <button
          type="button"
          disabled={busy || !!node.activeJobId || !!node.approval || node.status === "running"}
          aria-label="移入回收站"
          title="移入回收站"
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
        {node.activeJobId && node.status === "paused" ? "已暂停 · 在途任务收尾中" : node.wakesToday >= node.maxWakesPerDay && node.status === "sleep" ? "今日已达限" : statusInfo.label}
      </span>
      <span className="text-caption tabular-nums text-faint">
        今日 {node.wakesToday}/{node.maxWakesPerDay} 次
      </span>
    </div>
  );
}

function ClusterNodeInspector(props: {
  nodesById: ReadonlyMap<string, ClusterNode>;
  edges: readonly ClusterEdge[];
  onLink: (from: string, to: string) => void;
  auth: AuthSession | null;
  node: ClusterNode;
  models?: readonly PublicModel[];
  snapshotRevision: number;
  busy: boolean;
  onClose: () => void;
  onPatchNode: (nodeId: string, patch: PatchClusterNodeRequest) => Promise<void>;
  onWakeNode: WakeWorker;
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
        {node.approval && (
          <NodeApprovalBanner
            approval={node.approval}
            pendingApprovalCount={node.pendingApprovalCount}
            busy={busy}
            onResolveApproval={props.onResolveApproval}
          />
        )}
        {!node.isHub && <ReportSettings node={node} busy={busy}
          hasHub={props.edges.some(e=>e.fromNodeId===node.id && props.nodesById.get(e.toNodeId)?.isHub)}
          otherEdges={props.edges.filter(e=>e.fromNodeId===node.id && !props.nodesById.get(e.toNodeId)?.isHub).length}
          onChange={reportMode=>void props.onPatchNode(node.id,{reportMode})} />}
        <ClusterNodeExecutionSection
          key={node.id}
          busy={busy}
          onAsk={props.onWakeNode}
          auth={props.auth}
          node={node}
          snapshotRevision={props.snapshotRevision}
        />
        <section className="space-y-1 text-meta text-muted">
          <p>执行成员：{node.targetAgentId}</p>
          {!node.isHub && <>
            <p>协作连线：{props.edges.filter(e => e.fromNodeId === node.id).map(e => props.nodesById.get(e.toNodeId)?.name).join("、") || "未设置"}</p>
            <select aria-label="新增汇报对象" className="oc-field-control h-11 w-full rounded-lg px-2 sm:h-9" value="" disabled={busy}
              onChange={e => { if (e.target.value) props.onLink(node.id, e.target.value); }}>
              <option value="">添加协作对象…</option>
              {[...props.nodesById.values()].filter(n => n.id !== node.id && !props.edges.some(e => e.fromNodeId === node.id && e.toNodeId === n.id))
                .map(n => <option key={n.id} value={n.id}>{n.name}</option>)}
            </select>
          </>}
          {node.status === "running" && <p>暂停只阻止后续唤醒，不中断本次执行。</p>}
        </section>
        {!node.lastRunAt && node.scheduleMode === "manual" && !node.isHub &&
          <p className="rounded-lg bg-accent-soft p-2 text-caption text-accent">还没开启定时。请先核对下方岗位职责、检查对象及汇报去向。</p>}
        <NodeScheduleSection key={`${node.id}-${node.scheduleMode}-${node.intervalHours}-${node.scheduleAnchor}`}
          node={node} busy={busy} onPatchNode={props.onPatchNode} />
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
  readonly edges: readonly ClusterEdge[];
  readonly onLink: (from: string, to: string) => void;
  readonly nodesById: ReadonlyMap<string, ClusterNode>;
  readonly models?: readonly PublicModel[];
  readonly snapshotRevision: number;
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onPatchNode: (nodeId: string, patch: PatchClusterNodeRequest) => Promise<void>;
  readonly onWakeNode: WakeWorker;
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
        key={props.node.id}
        node={props.node}
        nodesById={props.nodesById}
        edges={props.edges}
        onLink={props.onLink}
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

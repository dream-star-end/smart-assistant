import {
  CLUSTER_MAX_WAKES_PER_DAY,
  CLUSTER_MIN_WAKES_PER_DAY,
  type ClusterEdge,
  type ClusterIntervalHours,
  type ClusterModelTier,
  type ClusterNode,
  type ClusterNodeApproval,
  type PatchClusterNodeRequest,
} from "@openclaude/protocol/browser";
import {
  AlertTriangle,
  Clock,
  Link2,
  Pause,
  Play,
  Send,
  ShieldCheck,
  Trash2,
  Unlink,
  X,
  Zap,
} from "lucide-react";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { ClusterIconGlyph, nodeStatusMeta } from "./ClusterNodeCard";

const MODEL_TIERS: readonly { value: ClusterModelTier; label: string; hint: string }[] = [
  { value: "fast", label: "快模", hint: "低消耗巡检" },
  { value: "balanced", label: "均衡", hint: "常规编排" },
  { value: "heavy", label: "强推理", hint: "深度研判" },
];

const INTERVAL_OPTIONS: readonly ClusterIntervalHours[] = [1, 6, 12, 24];

const LOG_DOT_BY_KIND: Record<ClusterNode["logs"][number]["kind"], string> = {
  error: "bg-danger",
  approval: "bg-warning",
  done: "bg-success",
  wake: "bg-accent",
  edge: "bg-accent",
  steer: "bg-accent",
  silent: "bg-faint/60",
  system: "bg-faint/60",
};

function formatTime(at?: number | null): string {
  if (!at) return "暂无";
  try {
    return new Date(at).toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "刚刚";
  }
}

function InspectorShell({ ariaLabel, children }: { ariaLabel: string; children: ReactNode }) {
  return (
    <aside
      data-testid="cluster-inspector"
      aria-label={ariaLabel}
      onPointerDown={(e) => e.stopPropagation()}
      className="oc-sheet-in-right absolute bottom-20 right-3 top-16 z-30 flex w-[340px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-2xl border border-border-strong bg-surface/95 shadow-pop backdrop-blur-md"
    >
      {children}
    </aside>
  );
}

function InspectorHeader({
  icon,
  iconClass,
  title,
  badge,
  subtitle,
  onClose,
}: {
  icon: ReactNode;
  iconClass: string;
  title: string;
  badge?: string;
  subtitle: string;
  onClose: () => void;
}) {
  return (
    <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3">
      <div className="flex min-w-0 items-center gap-2.5">
        <div className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${iconClass}`}>
          {icon}
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <h2 className="truncate text-[14px] font-semibold text-fg">{title}</h2>
            {badge && (
              <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                {badge}
              </span>
            )}
          </div>
          <p className="truncate text-[11.5px] text-faint">{subtitle}</p>
        </div>
      </div>
      <button
        type="button"
        aria-label="关闭检查器"
        onClick={onClose}
        className="rounded-lg p-1 text-faint transition-colors hover:bg-hover hover:text-fg"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}

function NodeApprovalBanner({
  approval,
  busy,
  onResolveApproval,
}: {
  approval: ClusterNodeApproval;
  busy: boolean;
  onResolveApproval: (confirmationId: string, action: "confirm" | "cancel") => Promise<void>;
}) {
  return (
    <div className="rounded-xl border border-warning/35 bg-warning-soft p-3">
      <div className="flex items-center gap-1.5 text-[12px] font-semibold text-warning">
        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
        <span>待你拍板：{approval.title}</span>
      </div>
      <p className="mt-1 text-[11.5px] leading-relaxed text-muted">{approval.reason}</p>
      <div className="mt-2.5 flex gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void onResolveApproval(approval.confirmationId, "confirm")}
          className="flex-1 rounded-lg bg-warning px-2.5 py-1.5 text-[12px] font-medium text-warning-fg hover:opacity-90 disabled:opacity-50"
        >
          批准放行
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void onResolveApproval(approval.confirmationId, "cancel")}
          className="rounded-lg border border-border bg-surface px-3 py-1.5 text-[12px] font-medium text-muted hover:bg-hover disabled:opacity-50"
        >
          驳回
        </button>
      </div>
    </div>
  );
}

function NodeTierAndScheduleSection({
  node,
  busy,
  onPatchNode,
}: {
  node: ClusterNode;
  busy: boolean;
  onPatchNode: (nodeId: string, patch: PatchClusterNodeRequest) => Promise<void>;
}) {
  return (
    <>
      <section className="space-y-1.5">
        <div className="text-[12px] font-medium text-muted">模型快慢分层</div>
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
                <div className="text-[12px] font-semibold leading-tight">{tier.label}</div>
                <div className="mt-0.5 text-[10px] text-faint">{tier.hint}</div>
              </button>
            );
          })}
        </div>
      </section>

      <section className="space-y-2">
        <div className="flex items-center gap-1.5 text-[12px] font-medium text-muted">
          <Clock className="h-3.5 w-3.5 text-faint" />
          <span>触发方式</span>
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
                className={`rounded-lg border px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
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
                className={`flex-1 rounded-lg border py-1 text-[11.5px] font-medium transition-colors ${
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
    </>
  );
}

function NodeSteerAndLogsSection({
  node,
  onSteerNode,
}: {
  node: ClusterNode;
  onSteerNode: (nodeId: string, message: string) => Promise<void>;
}) {
  const [steerInput, setSteerInput] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setSteerInput("");
  }, [node.id]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = steerInput.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    try {
      await onSteerNode(node.id, trimmed);
      setSteerInput("");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <section className="space-y-1.5">
        <label htmlFor="cluster-steer-input" className="text-[12px] font-medium text-muted">
          原地插话纠偏（Steer）
        </label>
        <form onSubmit={handleSubmit} className="flex gap-1.5">
          <input
            id="cluster-steer-input"
            type="text"
            value={steerInput}
            onChange={(e) => setSteerInput(e.target.value)}
            placeholder="例如：优先关注多模态评测论文，忽略营销稿"
            className="oc-field-control min-w-0 flex-1 rounded-xl px-2.5 py-1.5 text-[12px] text-fg outline-none"
          />
          <button
            type="submit"
            disabled={!steerInput.trim() || submitting}
            aria-label="发送纠偏"
            className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-accent px-2.5 py-1.5 text-[12px] font-medium text-accent-fg hover:bg-accent-strong disabled:opacity-45"
          >
            <Send className="h-3.5 w-3.5" />
            <span>纠偏</span>
          </button>
        </form>
      </section>

      <section className="space-y-2">
        <div className="text-[12px] font-medium text-muted">岗位记忆与最近日志</div>
        {node.memory.trim() && (
          <div className="whitespace-pre-wrap rounded-xl border border-border bg-bg/60 px-2.5 py-2 text-[11.5px] leading-relaxed text-muted">
            {node.memory}
          </div>
        )}
        {node.logs.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border px-3 py-2.5 text-[11.5px] text-faint">
            暂无运行记录，节点当前处于零消耗静默待命。
          </p>
        ) : (
          <ul className="space-y-1.5">
            {node.logs.slice(0, 8).map((entry) => (
              <li
                key={entry.id}
                className="flex items-start gap-2 rounded-lg border border-border/70 bg-bg/40 px-2.5 py-1.5 text-[11.5px]"
              >
                <span className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${LOG_DOT_BY_KIND[entry.kind]}`} />
                <div className="min-w-0 flex-1">
                  <p className="leading-snug text-fg [overflow-wrap:anywhere]">{entry.text}</p>
                  <span className="text-[10px] tabular-nums text-faint">{formatTime(entry.at)}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

function NodeQuotaAndDutySection({
  node,
  busy,
  onPatchNode,
}: {
  node: ClusterNode;
  busy: boolean;
  onPatchNode: (nodeId: string, patch: PatchClusterNodeRequest) => Promise<void>;
}) {
  const [dutyDraft, setDutyDraft] = useState(node.duty);
  const [maxWakesDraft, setMaxWakesDraft] = useState(node.maxWakesPerDay);

  useEffect(() => {
    setDutyDraft(node.duty);
    setMaxWakesDraft(node.maxWakesPerDay);
  }, [node.id, node.duty, node.maxWakesPerDay]);

  const commitMaxWakes = () => {
    if (maxWakesDraft !== node.maxWakesPerDay) {
      void onPatchNode(node.id, { maxWakesPerDay: maxWakesDraft });
    }
  };

  return (
    <>
      <section className="space-y-1.5">
        <div className="flex items-center justify-between">
          <label htmlFor="cluster-inspector-duty" className="text-[12px] font-medium text-muted">
            岗位职责
          </label>
          {dutyDraft.trim() !== node.duty.trim() && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void onPatchNode(node.id, { duty: dutyDraft.trim() })}
              className="rounded-md bg-accent px-2 py-0.5 text-[11px] font-medium text-accent-fg hover:bg-accent-strong disabled:opacity-50"
            >
              保存职责
            </button>
          )}
        </div>
        <textarea
          id="cluster-inspector-duty"
          rows={3}
          value={dutyDraft}
          onChange={(e) => setDutyDraft(e.target.value)}
          placeholder="描述这个常驻岗位的职责边界与静默条件…"
          className="oc-field-control w-full resize-none rounded-xl px-2.5 py-2 text-[12.5px] leading-relaxed text-fg outline-none"
        />
      </section>

      <section className="space-y-1.5">
        <div className="flex items-center justify-between text-[12px]">
          <label htmlFor="cluster-max-wakes-slider" className="font-medium text-muted">
            单日唤醒熔断上限
          </label>
          <span className="font-semibold tabular-nums text-fg">{maxWakesDraft} 次/日</span>
        </div>
        <input
          id="cluster-max-wakes-slider"
          type="range"
          min={CLUSTER_MIN_WAKES_PER_DAY}
          max={CLUSTER_MAX_WAKES_PER_DAY}
          value={maxWakesDraft}
          disabled={busy}
          onChange={(e) => setMaxWakesDraft(Number(e.target.value))}
          onMouseUp={commitMaxWakes}
          onTouchEnd={commitMaxWakes}
          onKeyUp={commitMaxWakes}
          className="w-full accent-[var(--accent)]"
        />
        <div className="flex justify-between text-[10.5px] text-faint">
          <span>{CLUSTER_MIN_WAKES_PER_DAY} 次</span>
          <span>超限自动熔断止损</span>
          <span>{CLUSTER_MAX_WAKES_PER_DAY} 次</span>
        </div>
      </section>
    </>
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
        className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-accent px-3 py-2 text-[12px] font-medium text-accent-fg transition-colors hover:bg-accent-strong disabled:opacity-45"
      >
        <Zap className="h-3.5 w-3.5" />
        <span>立即唤醒</span>
      </button>
      {!node.isHub && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void onPatchNode(node.id, { paused: !paused })}
          className="inline-flex items-center gap-1 rounded-xl border border-border-strong bg-surface px-3 py-2 text-[12px] font-medium text-fg transition-colors hover:bg-hover disabled:opacity-45"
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
          className="inline-flex items-center justify-center rounded-xl border border-danger/30 bg-danger-soft px-2.5 py-2 text-danger transition-colors hover:bg-danger hover:text-danger-fg disabled:opacity-45"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

function ClusterNodeInspector(props: {
  node: ClusterNode;
  busy: boolean;
  onClose: () => void;
  onPatchNode: (nodeId: string, patch: PatchClusterNodeRequest) => Promise<void>;
  onWakeNode: (nodeId: string) => Promise<void>;
  onSteerNode: (nodeId: string, message: string) => Promise<void>;
  onDeleteNode: (nodeId: string) => Promise<void>;
  onResolveApproval: (confirmationId: string, action: "confirm" | "cancel") => Promise<void>;
}) {
  const { node, busy } = props;
  const statusInfo = nodeStatusMeta(node.status);

  return (
    <InspectorShell ariaLabel="节点检查器">
      <InspectorHeader
        icon={<ClusterIconGlyph icon={node.icon} className="h-4 w-4" />}
        iconClass={node.isHub ? "bg-accent-soft text-accent" : "bg-hover text-muted"}
        title={node.name}
        badge={node.isHub ? "总控" : undefined}
        subtitle={node.role}
        onClose={props.onClose}
      />

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3 [scrollbar-width:thin]">
        <div className="flex items-center justify-between rounded-xl border border-border bg-bg/60 px-3 py-2 text-[12px]">
          <span className={`inline-flex items-center gap-1.5 font-medium ${statusInfo.textClass}`}>
            <span className={`h-2 w-2 rounded-full ${statusInfo.dotClass}`} />
            {statusInfo.label}
          </span>
          <span className="text-[11px] tabular-nums text-faint">
            今日 {node.wakesToday}/{node.maxWakesPerDay} 次
          </span>
        </div>

        {node.approval && (
          <NodeApprovalBanner
            approval={node.approval}
            busy={busy}
            onResolveApproval={props.onResolveApproval}
          />
        )}

        <NodeQuotaAndDutySection node={node} busy={busy} onPatchNode={props.onPatchNode} />
        <NodeTierAndScheduleSection node={node} busy={busy} onPatchNode={props.onPatchNode} />
        <NodeSteerAndLogsSection node={node} onSteerNode={props.onSteerNode} />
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

function EdgeHistorySection({ history }: { history: ClusterEdge["history"] }) {
  return (
    <section className="space-y-1.5">
      <div className="text-[12px] font-medium text-muted">近期交接历史</div>
      {history.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border px-3 py-2.5 text-[11.5px] text-faint">
          尚无交接记录。可点击下方按钮发送一条测试交接验证链路。
        </p>
      ) : (
        <ul className="space-y-1.5">
          {history.slice(0, 10).map((item) => (
            <li
              key={item.id}
              className="rounded-lg border border-border/70 bg-bg/40 px-2.5 py-1.5 text-[11.5px]"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-fg [overflow-wrap:anywhere]">{item.text}</span>
                {item.blockedReason && (
                  <span className="shrink-0 rounded-full bg-warning-soft px-1.5 py-0.5 text-[10px] font-medium text-warning">
                    已拦截
                  </span>
                )}
              </div>
              <div className="mt-0.5 flex items-center justify-between text-[10px] text-faint">
                <span>{formatTime(item.at)}</span>
                {item.blockedReason && <span>{item.blockedReason}</span>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function ClusterEdgeInspector({
  edge,
  nodesById,
  busy,
  onClose,
  onTestEdge,
  onDeleteEdge,
}: {
  edge: ClusterEdge;
  nodesById: ReadonlyMap<string, ClusterNode>;
  busy: boolean;
  onClose: () => void;
  onTestEdge: (edgeId: string) => Promise<void>;
  onDeleteEdge: (edgeId: string) => Promise<void>;
}) {
  const fromName = nodesById.get(edge.fromNodeId)?.name ?? edge.fromNodeId;
  const toName = nodesById.get(edge.toNodeId)?.name ?? edge.toNodeId;

  return (
    <InspectorShell ariaLabel="连线检查器">
      <InspectorHeader
        icon={<Link2 className="h-4 w-4" />}
        iconClass="bg-accent-soft text-accent"
        title={`${fromName} → ${toName}`}
        subtitle={edge.label || "有向交接连线"}
        onClose={onClose}
      />

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3 [scrollbar-width:thin]">
        <section className="space-y-1.5">
          <div className="text-[12px] font-medium text-muted">触发契约</div>
          <div className="rounded-xl border border-border bg-bg/60 px-3 py-2 text-[12px] text-fg">
            {edge.trigger === "non_silent"
              ? "仅实质结果触发（HEARTBEAT_OK 自动静默，0 浪费）"
              : "每次上游完成均触发下游"}
          </div>
        </section>

        <section className="space-y-2">
          <div className="flex items-center gap-1.5 text-[12px] font-medium text-muted">
            <ShieldCheck className="h-3.5 w-3.5 text-success" />
            <span>防官僚与防死循环护栏</span>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-xl border border-border bg-bg/60 px-3 py-2">
              <div className="text-[10.5px] text-faint">最小冷却期</div>
              <div className="mt-0.5 text-[13px] font-semibold tabular-nums text-fg">
                {edge.cooldownMinutes} 分钟
              </div>
            </div>
            <div className="rounded-xl border border-border bg-bg/60 px-3 py-2">
              <div className="text-[10.5px] text-faint">最大接力跳数</div>
              <div className="mt-0.5 text-[13px] font-semibold tabular-nums text-fg">
                {edge.maxHops} 跳
              </div>
            </div>
          </div>
          {edge.maxHops <= 2 && (
            <p className="rounded-lg bg-warning-soft px-2.5 py-1.5 text-[11px] text-warning">
              已启用回环防死循环保护：最多接力 2 跳并强制冷却，杜绝无限互发。
            </p>
          )}
        </section>

        <EdgeHistorySection history={edge.history} />
      </div>

      <div className="flex items-center gap-2 border-t border-border bg-surface px-4 py-2.5">
        <button
          type="button"
          disabled={busy}
          onClick={() => void onTestEdge(edge.id)}
          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-accent px-3 py-2 text-[12px] font-medium text-accent-fg hover:bg-accent-strong disabled:opacity-45"
        >
          <Play className="h-3.5 w-3.5" />
          <span>发送测试交接</span>
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void onDeleteEdge(edge.id)}
          className="inline-flex items-center gap-1 rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-[12px] font-medium text-danger hover:bg-danger hover:text-danger-fg disabled:opacity-45"
        >
          <Unlink className="h-3.5 w-3.5" />
          <span>断开连线</span>
        </button>
      </div>
    </InspectorShell>
  );
}

export interface ClusterInspectorProps {
  readonly node: ClusterNode | null;
  readonly edge: ClusterEdge | null;
  readonly nodesById: ReadonlyMap<string, ClusterNode>;
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onPatchNode: (nodeId: string, patch: PatchClusterNodeRequest) => Promise<void>;
  readonly onWakeNode: (nodeId: string) => Promise<void>;
  readonly onSteerNode: (nodeId: string, message: string) => Promise<void>;
  readonly onDeleteNode: (nodeId: string) => Promise<void>;
  readonly onResolveApproval: (confirmationId: string, action: "confirm" | "cancel") => Promise<void>;
  readonly onTestEdge: (edgeId: string) => Promise<void>;
  readonly onDeleteEdge: (edgeId: string) => Promise<void>;
}

export function ClusterInspector(props: ClusterInspectorProps) {
  if (props.node) {
    return (
      <ClusterNodeInspector
        node={props.node}
        busy={props.busy}
        onClose={props.onClose}
        onPatchNode={props.onPatchNode}
        onWakeNode={props.onWakeNode}
        onSteerNode={props.onSteerNode}
        onDeleteNode={props.onDeleteNode}
        onResolveApproval={props.onResolveApproval}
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
        onTestEdge={props.onTestEdge}
        onDeleteEdge={props.onDeleteEdge}
      />
    );
  }
  return null;
}

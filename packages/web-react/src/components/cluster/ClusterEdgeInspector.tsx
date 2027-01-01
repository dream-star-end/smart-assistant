import type {
  ClusterEdge,
  ClusterEdgeTrigger,
  ClusterNode,
  PatchClusterEdgeRequest,
} from "@openclaude/protocol/browser";
import { Link2, Minus, Play, Plus, ShieldCheck, Unlink } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { InspectorHeader, InspectorShell, formatClusterTime } from "./ClusterInspectorChrome";

const MIN_COOLDOWN_MINUTES = 1;
const MAX_COOLDOWN_MINUTES = 1440; // limit-registered: assistant.cluster-edge-max-cooldown-minutes
const MIN_MAX_HOPS = 1;
const MAX_MAX_HOPS = 10; // limit-registered: assistant.cluster-edge-max-hops

const TRIGGER_OPTIONS: readonly {
  value: ClusterEdgeTrigger;
  label: string;
  hint: string;
}[] = [
  { value: "non_silent", label: "仅实质产出", hint: "HEARTBEAT_OK 自动静默" },
  { value: "always", label: "每次均触发", hint: "无论内容一律唤醒下游" },
];

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function EdgeGuardrailStepper({
  id,
  label,
  unit,
  value,
  min,
  max,
  step,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  unit: string;
  value: number;
  min: number;
  max: number;
  step: number;
  disabled: boolean;
  onChange: (next: number) => void;
}) {
  return (
    <div className="rounded-xl border border-border bg-bg/60 px-2.5 py-2">
      <label htmlFor={id} className="text-micro text-faint">
        {label}
      </label>
      <div className="mt-1 flex items-center gap-1">
        <button
          type="button"
          disabled={disabled || value <= min}
          aria-label={`减少${label}`}
          onClick={() => onChange(clampInt(value - step, min, max))}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-muted hover:bg-hover hover:text-fg disabled:opacity-40"
        >
          <Minus className="h-3 w-3" />
        </button>
        <input
          id={id}
          type="number"
          min={min}
          max={max}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(clampInt(Number(e.target.value), min, max))}
          className="oc-field-control min-w-0 flex-1 rounded-lg px-1.5 py-1 text-center text-meta font-semibold tabular-nums text-fg outline-none"
        />
        <button
          type="button"
          disabled={disabled || value >= max}
          aria-label={`增加${label}`}
          onClick={() => onChange(clampInt(value + step, min, max))}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-muted hover:bg-hover hover:text-fg disabled:opacity-40"
        >
          <Plus className="h-3 w-3" />
        </button>
      </div>
      <div className="mt-0.5 text-right text-micro text-faint">{unit}</div>
    </div>
  );
}

function EdgeHistorySection({ history }: { history: ClusterEdge["history"] }) {
  return (
    <section className="space-y-1.5">
      <div className="text-meta font-medium text-muted">近期交接历史</div>
      {history.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border px-3 py-2.5 text-caption text-faint">
          尚无交接记录。可点击下方按钮发送一条测试交接验证链路。
        </p>
      ) : (
        <ul className="space-y-1.5">
          {history.slice(0, 10).map((item) => (
            <li
              key={item.id}
              className="rounded-lg border border-border/70 bg-bg/40 px-2.5 py-1.5 text-caption"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-fg [overflow-wrap:anywhere]">{item.text}</span>
                {item.blockedReason && (
                  <span className="shrink-0 rounded-full bg-warning-soft px-1.5 py-0.5 text-micro font-medium text-warning">
                    已拦截
                  </span>
                )}
              </div>
              <div className="mt-0.5 flex items-center justify-between text-micro text-faint">
                <span>{formatClusterTime(item.at)}</span>
                {item.blockedReason && <span>{item.blockedReason}</span>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export interface ClusterEdgeInspectorProps {
  readonly edge: ClusterEdge;
  readonly nodesById: ReadonlyMap<string, ClusterNode>;
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onPatchEdge: (edgeId: string, patch: PatchClusterEdgeRequest) => Promise<void>;
  readonly onTestEdge: (edgeId: string) => Promise<void>;
  readonly onDeleteEdge: (edgeId: string) => Promise<void>;
}

function EdgeTriggerSelector({
  edge,
  busy,
  onPatchEdge,
}: {
  edge: ClusterEdge;
  busy: boolean;
  onPatchEdge: (edgeId: string, patch: PatchClusterEdgeRequest) => Promise<void>;
}) {
  return (
    <section className="space-y-1.5">
      <div className="text-meta font-medium text-muted">触发条件</div>
      <div className="grid grid-cols-2 gap-1.5">
        {TRIGGER_OPTIONS.map((opt) => {
          const active = edge.trigger === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              disabled={busy}
              aria-pressed={active}
              onClick={() => {
                if (!active) void onPatchEdge(edge.id, { trigger: opt.value });
              }}
              className={`rounded-xl border px-2.5 py-2 text-left transition-colors ${
                active
                  ? "border-accent/50 bg-accent-soft text-accent"
                  : "border-border bg-surface text-muted hover:bg-hover hover:text-fg"
              }`}
            >
              <div className="text-meta font-semibold leading-tight">{opt.label}</div>
              <div className="mt-0.5 text-micro text-faint">{opt.hint}</div>
            </button>
          );
        })}
      </div>
    </section>
  );
}

function EdgeGuardrailSection({
  cooldownDraft,
  maxHopsDraft,
  showCycleNotice,
  busy,
  onCooldownChange,
  onMaxHopsChange,
}: {
  cooldownDraft: number;
  maxHopsDraft: number;
  showCycleNotice: boolean;
  busy: boolean;
  onCooldownChange: (value: number) => void;
  onMaxHopsChange: (value: number) => void;
}) {
  return (
    <section className="space-y-2">
      <div className="flex items-center gap-1.5 text-meta font-medium text-muted">
        <ShieldCheck className="h-3.5 w-3.5 text-success" />
        <span>防官僚与防死循环护栏</span>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <EdgeGuardrailStepper
          id="cluster-edge-cooldown"
          label="最小冷却期"
          unit="分钟"
          value={cooldownDraft}
          min={MIN_COOLDOWN_MINUTES}
          max={MAX_COOLDOWN_MINUTES}
          step={5}
          disabled={busy}
          onChange={onCooldownChange}
        />
        <EdgeGuardrailStepper
          id="cluster-edge-max-hops"
          label="最大接力跳数"
          unit="跳"
          value={maxHopsDraft}
          min={MIN_MAX_HOPS}
          max={MAX_MAX_HOPS}
          step={1}
          disabled={busy}
          onChange={onMaxHopsChange}
        />
      </div>
      {showCycleNotice && (
        <p className="rounded-lg bg-warning-soft px-2.5 py-1.5 text-caption text-warning">
          已启用回环防死循环保护：最多接力 2 跳并强制冷却，杜绝无限互发。
        </p>
      )}
    </section>
  );
}

function EdgeSettingsForm({
  edge,
  busy,
  onPatchEdge,
}: {
  edge: ClusterEdge;
  busy: boolean;
  onPatchEdge: (edgeId: string, patch: PatchClusterEdgeRequest) => Promise<void>;
}) {
  const [labelDraft, setLabelDraft] = useState(edge.label);
  const [cooldownDraft, setCooldownDraft] = useState(edge.cooldownMinutes);
  const [maxHopsDraft, setMaxHopsDraft] = useState(edge.maxHops);

  useEffect(() => {
    setLabelDraft(edge.label);
    setCooldownDraft(edge.cooldownMinutes);
    setMaxHopsDraft(edge.maxHops);
  }, [edge.cooldownMinutes, edge.id, edge.label, edge.maxHops]);

  const isDirty =
    labelDraft.trim() !== edge.label.trim() ||
    cooldownDraft !== edge.cooldownMinutes ||
    maxHopsDraft !== edge.maxHops;

  const handleSaveSettings = async (e: FormEvent) => {
    e.preventDefault();
    if (!isDirty || busy) return;
    await onPatchEdge(edge.id, {
      label: labelDraft.trim(),
      cooldownMinutes: clampInt(cooldownDraft, MIN_COOLDOWN_MINUTES, MAX_COOLDOWN_MINUTES),
      maxHops: clampInt(maxHopsDraft, MIN_MAX_HOPS, MAX_MAX_HOPS),
    });
  };

  return (
    <form onSubmit={(e) => void handleSaveSettings(e)} className="space-y-4">
      <section className="space-y-1.5">
        <div className="flex items-center justify-between">
          <label htmlFor="cluster-edge-label" className="text-meta font-medium text-muted">
            连线文案
          </label>
          {isDirty && (
            <button
              type="submit"
              disabled={busy}
              data-testid="cluster-edge-save-btn"
              className="rounded-md bg-accent px-2 py-0.5 text-caption font-medium text-accent-fg hover:bg-accent-strong disabled:opacity-50"
            >
              保存连线设置
            </button>
          )}
        </div>
        <input
          id="cluster-edge-label"
          type="text"
          value={labelDraft}
          disabled={busy}
          onChange={(e) => setLabelDraft(e.target.value)}
          placeholder="例如：高价值论文线索"
          className="oc-field-control w-full rounded-xl px-2.5 py-1.5 text-meta text-fg outline-none"
        />
      </section>

      <EdgeTriggerSelector edge={edge} busy={busy} onPatchEdge={onPatchEdge} />

      <EdgeGuardrailSection
        cooldownDraft={cooldownDraft}
        maxHopsDraft={maxHopsDraft}
        showCycleNotice={edge.maxHops <= 2}
        busy={busy}
        onCooldownChange={setCooldownDraft}
        onMaxHopsChange={setMaxHopsDraft}
      />
    </form>
  );
}

export function ClusterEdgeInspector({
  edge,
  nodesById,
  busy,
  onClose,
  onPatchEdge,
  onTestEdge,
  onDeleteEdge,
}: ClusterEdgeInspectorProps) {
  const fromName = nodesById.get(edge.fromNodeId)?.name ?? edge.fromNodeId;
  const target = nodesById.get(edge.toNodeId);
  const toName = target?.name ?? edge.toNodeId;
  const mode = nodesById.get(edge.fromNodeId)?.reportMode ?? "handoff";
  const limited = target?.isHub && mode !== "handoff";
  const hold = !target ? "下游不可用" : target.status === "paused" ? "下游已暂停" :
    target.approval ? "下游待审批" : target.activeJobId || target.status === "running" ? "下游正在执行" :
    target.wakesToday >= target.maxWakesPerDay ? "下游今日已达限" : null;
  const cooldownUntil = (edge.lastFiredAt ?? 0) + edge.cooldownMinutes * 60_000;

  return (
    <InspectorShell ariaLabel="连线检查器" onClose={onClose}>
      <InspectorHeader
        icon={<Link2 className="h-4 w-4" />}
        iconClass="bg-accent-soft text-accent"
        title={`${fromName} → ${toName}`}
        subtitle={edge.label || "有向交接连线"}
        onClose={onClose}
      />

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3 [scrollbar-width:thin]">
        <section className="space-y-1 rounded-xl border border-border bg-bg/60 p-3 text-meta" aria-label="连线检查">
          <p className="font-medium">连线检查 · 不唤醒岗位</p>
          {limited && <p className="text-caption text-accent">{mode === "escalate"
            ? "仅在岗位明确请求协调时触发。告警会独立进入站内收件箱。"
            : "此连线已保留，当前汇报方式不自动唤醒个人助理。试跑仍会实际执行。"}</p>}
          <p className={hold ? "text-warning" : "text-muted"}>{hold ?? "下游可接收任务，尚未试跑"}</p>
          {cooldownUntil > Date.now() && <p className="text-warning">正式交接冷却至 {formatClusterTime(cooldownUntil)}</p>}
          <p className="text-caption text-muted">试跑会使用下游 1 次唤醒，不占用正式冷却时间。</p>
        </section>
        <EdgeSettingsForm edge={edge} busy={busy} onPatchEdge={onPatchEdge} />
        <EdgeHistorySection history={edge.history} />
      </div>

      <div className="flex items-center gap-2 border-t border-border bg-surface px-4 py-2.5">
        <button
          type="button"
          disabled={busy || !!hold}
          onClick={() => void onTestEdge(edge.id)}
          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-accent px-3 py-2 text-meta font-medium text-accent-fg hover:bg-accent-strong disabled:opacity-45"
        >
          <Play className="h-3.5 w-3.5" />
          <span>发送测试交接</span>
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void onDeleteEdge(edge.id)}
          className="inline-flex items-center gap-1 rounded-xl border border-border bg-surface px-3 py-2 text-meta font-medium text-danger hover:bg-danger hover:text-danger-fg disabled:opacity-45"
        >
          <Unlink className="h-3.5 w-3.5" />
          <span>断开连线</span>
        </button>
      </div>
    </InspectorShell>
  );
}

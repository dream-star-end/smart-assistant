import {
  CLUSTER_MAX_WAKES_PER_DAY,
  CLUSTER_MIN_WAKES_PER_DAY,
  type ClusterNode,
  type PatchClusterNodeRequest,
} from "@openclaude/protocol/browser";
import { Send } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import type { SemanticTone } from "../../lib/ui/statusTone";
import { StatusPill } from "../ui/StatusPill";
import { skippedCheck } from "./clusterCoverage";
import { formatClusterTime } from "./ClusterInspectorChrome";

const LOG_TONE_BY_KIND: Record<ClusterNode["logs"][number]["kind"], SemanticTone> = {
  error: "failed",
  approval: "attention",
  done: "done",
  wake: "running",
  edge: "running",
  steer: "running",
  webhook: "running",
  silent: "idle",
  system: "idle",
};

function NodeMemoryEditForm({
  initialValue,
  busy,
  onSave,
  onCancel,
}: {
  initialValue: string;
  busy: boolean;
  onSave: (value: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initialValue);

  return (
    <div className="space-y-1.5">
      <textarea
        aria-label="岗位记忆"
        rows={3}
        value={draft}
        disabled={busy}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onCancel();
          }
        }}
        placeholder="记录该常驻岗位的长期偏好、忽略项与上下文记忆…"
        className="oc-field-control w-full resize-none rounded-xl px-2.5 py-2 text-caption leading-relaxed text-fg outline-none"
      />
      <div className="flex justify-end gap-1.5">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-lg border border-border bg-surface px-2.5 py-1 text-caption font-medium text-muted hover:bg-hover"
        >
          取消
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void onSave(draft.trim())}
          className="rounded-lg bg-accent px-2.5 py-1 text-caption font-medium text-accent-fg hover:bg-accent-strong disabled:opacity-45"
        >
          保存记忆
        </button>
      </div>
    </div>
  );
}

function NodeMemoryBlock({
  node,
  busy,
  onPatchNode,
}: {
  node: ClusterNode;
  busy: boolean;
  onPatchNode: (nodeId: string, patch: PatchClusterNodeRequest) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    setEditing(false);
  }, [node.id]);

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-meta font-medium text-muted">岗位记忆</span>
        <div className="flex items-center gap-1.5">
          {!editing && (
            <button
              type="button"
              disabled={busy}
              onClick={() => setEditing(true)}
              className="rounded-md px-1.5 py-0.5 text-caption font-medium text-accent hover:bg-accent-soft disabled:opacity-45"
            >
              编辑记忆
            </button>
          )}
          {!editing && node.memory.trim() && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void onPatchNode(node.id, { memory: "" })}
              className="rounded-md px-1.5 py-0.5 text-caption font-medium text-muted hover:bg-hover hover:text-danger disabled:opacity-45"
            >
              清空
            </button>
          )}
        </div>
      </div>

      {editing ? (
        <NodeMemoryEditForm
          key={`${node.id}-${node.memory}`}
          initialValue={node.memory}
          busy={busy}
          onSave={async (memory) => {
            await onPatchNode(node.id, { memory });
            setEditing(false);
          }}
          onCancel={() => setEditing(false)}
        />
      ) : node.memory.trim() ? (
        <div className="whitespace-pre-wrap rounded-xl border border-border bg-bg/60 px-2.5 py-2 text-caption leading-relaxed text-muted [overflow-wrap:anywhere]">
          {node.memory}
        </div>
      ) : (
        <p className="rounded-xl border border-dashed border-border px-3 py-2 text-caption text-faint">
          暂无长期岗位记忆，可通过上方 Steer 或点「编辑记忆」写入。
        </p>
      )}
    </div>
  );
}

export function NodeSteerAndLogsSection({
  node,
  busy,
  onSteerNode,
  onPatchNode,
}: {
  node: ClusterNode;
  busy: boolean;
  onSteerNode: (nodeId: string, message: string) => Promise<void>;
  onPatchNode: (nodeId: string, patch: PatchClusterNodeRequest) => Promise<void>;
}) {
  const [steerInput, setSteerInput] = useState("");
  const [problemsOnly, setProblemsOnly] = useState(false);
  const logs = problemsOnly ? node.logs.filter(entry => entry.kind === "error" || skippedCheck(entry)) : node.logs;
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = steerInput.trim();
    if (busy || !trimmed || submitting) return;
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
        <label htmlFor="cluster-steer-input" className="text-meta font-medium text-muted">
          原地插话纠偏（Steer）
        </label>
        <form onSubmit={(e) => void handleSubmit(e)} className="flex gap-1.5">
          <input
            id="cluster-steer-input"
            type="text"
            value={steerInput}
            onChange={(e) => setSteerInput(e.target.value)}
            placeholder="例如：优先关注多模态评测论文，忽略营销稿"
            className="oc-field-control min-w-0 flex-1 rounded-xl px-2.5 py-1.5 text-meta text-fg outline-none"
          />
          <button
            type="submit"
            disabled={busy || !steerInput.trim() || submitting}
            aria-label="发送纠偏"
            className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-accent px-2.5 py-1.5 text-meta font-medium text-accent-fg hover:bg-accent-strong disabled:opacity-45"
          >
            <Send className="h-3.5 w-3.5" />
            <span>纠偏</span>
          </button>
        </form>
      </section>

      <section className="space-y-2.5">
        <NodeMemoryBlock node={node} busy={busy} onPatchNode={onPatchNode} />

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-meta font-medium text-muted">
            最近运行日志
            {!!node.logs.length && <button type="button" aria-pressed={problemsOnly}
              className="min-h-11 text-accent sm:min-h-8" onClick={() => setProblemsOnly(v => !v)}>
              {problemsOnly ? "全部日志" : "只看失败与漏检"}
            </button>}
          </div>
          {node.logs.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border px-3 py-2.5 text-caption text-faint">
              暂无运行记录，节点当前处于零消耗静默待命。
            </p>
          ) : (
            <ul className="max-h-80 space-y-1.5 overflow-y-auto">
              {!logs.length && <li className="text-caption text-muted">最近日志中没有失败或漏检记录</li>}
              {logs.map((entry) => (
                <li
                  key={entry.id}
                  className="flex items-start gap-2 rounded-lg border border-border/70 bg-bg/40 px-2.5 py-1.5 text-caption"
                >
                  <StatusPill
                    tone={skippedCheck(entry) ? "attention" : LOG_TONE_BY_KIND[entry.kind]}
                    size="sm"
                    decorative
                    className="mt-1.5"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="leading-snug text-fg [overflow-wrap:anywhere]">{entry.text}</p>
                    <span className="text-micro tabular-nums text-faint">
                      {formatClusterTime(entry.at)}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </>
  );
}

export function NodeQuotaAndDutySection({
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
  }, [node.duty]);
  useEffect(() => {
    setMaxWakesDraft(node.maxWakesPerDay);
  }, [node.maxWakesPerDay]);

  const commitMaxWakes = () => {
    if (maxWakesDraft !== node.maxWakesPerDay) {
      void onPatchNode(node.id, { maxWakesPerDay: maxWakesDraft });
    }
  };

  return (
    <>
      <section className="space-y-1.5">
        <div className="flex items-center justify-between">
          <label htmlFor="cluster-inspector-duty" className="text-meta font-medium text-muted">
            岗位职责
          </label>
          {dutyDraft.trim() !== node.duty.trim() && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void onPatchNode(node.id, { duty: dutyDraft.trim() })}
              className="rounded-md bg-accent px-2 py-0.5 text-caption font-medium text-accent-fg hover:bg-accent-strong disabled:opacity-50"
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
          className="oc-field-control w-full resize-none rounded-xl px-2.5 py-2 text-meta leading-relaxed text-fg outline-none"
        />
      </section>

      <section className="space-y-1.5">
        <div className="flex items-center justify-between text-meta">
          <label htmlFor="cluster-max-wakes-slider" className="font-medium text-muted">
            每日唤醒上限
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
          onPointerUp={commitMaxWakes}
          onBlur={commitMaxWakes}
          onKeyUp={commitMaxWakes}
          className="w-full accent-[var(--accent)]"
        />
        <div className="flex justify-between text-micro text-faint">
          <span>{CLUSTER_MIN_WAKES_PER_DAY} 次</span>
          <span>用尽后跳过当天后续唤醒</span>
          <span>{CLUSTER_MAX_WAKES_PER_DAY} 次</span>
        </div>
      </section>
    </>
  );
}

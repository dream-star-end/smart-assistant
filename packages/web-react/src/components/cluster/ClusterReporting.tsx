import type { ClusterNode, ClusterReportMode, ClusterWorkEntry } from "@openclaude/protocol/browser";
import { useRef, useState } from "react";
import { formatClusterTime } from "./ClusterInspectorChrome";

const modes = {
  direct: ["直接通知", "有结果直接进你的站内收件箱，不唤醒个人助理。"],
  copy: ["抄送知会", "留在岗位台账，个人助理按需查阅，不自动推送成果。"],
  escalate: ["异常升级", "日常进展记入台账，告警和恢复直接通知你。仅明确请求协调时才交给已连接的个人助理。"],
  handoff: ["任务交接", "由连线决定交给哪个岗位处理，可能额外消耗唤醒次数。"],
} as const;
export function reportLabel(node: Pick<ClusterNode,"reportMode">) {
  return modes[node.reportMode ?? "handoff"]?.[0] ?? "按原连线";
}

export function ReportChoice({ value, onChange, disabled }: {
  value: ClusterReportMode;
  onChange: (mode: ClusterReportMode) => void;
  disabled: boolean;
}) {
  return (
    <fieldset className="min-w-0 space-y-2" disabled={disabled}>
      <legend className="text-meta font-medium">汇报方式</legend>
      <div className="grid grid-cols-2 gap-1.5">
        {(Object.keys(modes) as ClusterReportMode[]).map(m => (
          <button type="button" aria-pressed={m === value} key={m}
            onClick={() => { if (value !== m) onChange(m); }}
            className="min-h-11 rounded-xl border border-border bg-surface px-2 text-meta font-medium text-muted transition-colors hover:bg-hover aria-pressed:border-accent aria-pressed:bg-accent-soft aria-pressed:text-accent disabled:opacity-60 sm:min-h-9">
            {modes[m][0]}
          </button>
        ))}
      </div>
      <p className="text-caption leading-relaxed text-muted">{modes[value]?.[1]}</p>
    </fieldset>
  );
}

export function ReportSettings({node, hasHub, otherEdges, busy, onChange}: {
  node: ClusterNode; hasHub: boolean; otherEdges: number; busy: boolean;
  onChange: (mode: ClusterReportMode) => void;
}) {
  const mode = node.reportMode ?? "handoff";
  return (
    <section className="space-y-2 rounded-xl border border-border bg-bg/60 p-3">
      {mode === "handoff" && node.name.includes("告警") && hasHub &&
        <p className="text-caption text-warning">当前会交给助理处理。推荐改用「异常升级」，告警直接通知你。</p>}
      <ReportChoice value={mode} disabled={busy || !!node.activeJobId || !!node.approval} onChange={onChange} />
      {hasHub && (mode === "direct" || mode === "copy") &&
        <p className="text-caption text-muted">保留个人助理连线，不自动接力。</p>}
      {!hasHub && mode === "escalate" && <p className="text-caption text-warning">未连接个人助理，需要协调时只通知你。</p>}
      {!hasHub && !otherEdges && mode === "handoff" && <p className="text-caption text-warning">没有下游连线，结果只保存在岗位内。</p>}
      {otherEdges > 0 && <p className="text-caption text-warning">另有 {otherEdges} 条专业岗位连线，仍按各自条件交接任务。</p>}
      <p className="text-caption text-muted">切换方式不会立即执行，也不改变审批权限。</p>
    </section>
  );
}

const kinds = {question:"你",reply:"岗位答复",report:"工作报告",update:"跟进",alert:"告警",escalate:"请求协调",resolved:"恢复",failure:"值守异常"};
const routes = {thread:"岗位对话",inbox:"已入站内收件箱",copy:"仅供查阅",merged:"重复已合并",handoff:"按连线处理",held:"未入箱 · 仅留台账"};
export function WorkRecord({entry}: {entry: ClusterWorkEntry}) {
  const attention = entry.route === "held" || ["escalate","alert","failure"].includes(entry.kind);
  return (
    <span className="block min-w-0 space-y-1 text-left">
      <span className="flex flex-wrap items-center gap-x-2 text-caption text-muted">
        <strong className={attention ? "font-medium text-warning" : "font-medium text-accent"}>{kinds[entry.kind]}</strong>
        {entry.topic && <span className="break-all">{entry.topic}</span>}
        {entry.route !== "thread" && <span>{routes[entry.route]}</span>}
        <span className="tabular-nums">{formatClusterTime(entry.at)}</span>
      </span>
      <span className="block whitespace-pre-wrap text-meta leading-relaxed text-fg [overflow-wrap:anywhere]">{entry.text}</span>
    </span>
  );
}

export type WakeWorker = (nodeId: string, prompt?: string) => Promise<boolean | void>;
export function WorkerThread({node,entries,busy,onAsk,failed}: {
  node: ClusterNode; entries: readonly ClusterWorkEntry[]; busy: boolean; onAsk: WakeWorker; failed: boolean;
}) {
  const [draft,setDraft] = useState("");
  const [sending,setSending] = useState(false);
  const lock = useRef(false);
  const why = node.approval ? "等待你拍板" : node.status === "paused" ? "岗位已暂停" :
    node.activeJobId || node.status === "running" ? "正在执行，可在下方纠偏" :
    node.wakesToday >= node.maxWakesPerDay ? "今日唤醒次数已用尽" : null;
  return (
    <details className="rounded-xl border border-border bg-surface px-3" data-testid="cluster-worker-thread">
      <summary className="min-h-11 cursor-pointer py-3 text-meta font-medium text-accent">
        直接对话与台账 · {node.name}
      </summary>
      <div className="space-y-2 pb-3">
        <p className="text-caption text-muted">仅唤醒本岗位一次，计入今日次数，不接力、不自动外发。沿用岗位记忆和近期上下文。</p>
        <form className="space-y-1.5" onSubmit={async e => {
          e.preventDefault();
          const text=draft.trim();
          if (busy || !text || lock.current || why) return;
          lock.current=true;
          setSending(true);
          try {
            if (await onAsk(node.id,text)) setDraft("");
          } finally {
            lock.current=false;
            setSending(false);
          }
        }}>
          <textarea aria-label="直接向岗位提问" rows={2} maxLength={4000} value={draft}
            disabled={sending} onChange={e=>setDraft(e.target.value)} placeholder="例如：上次告警的影响范围有没有扩大？"
            className="oc-field-control w-full rounded-xl px-3 py-2 text-meta" />
          <div className="flex items-center justify-between gap-2">
            <span className="text-caption text-muted">{why ?? "回复保存在本岗位"}</span>
            <button type="submit" disabled={!draft.trim() || !!why || busy || sending}
              className="min-h-11 rounded-xl bg-accent px-3 text-meta font-medium text-accent-fg disabled:opacity-50 sm:min-h-9">
              {sending ? "发送中…" : "发送给岗位"}
            </button>
          </div>
        </form>
        {failed && <p className="text-caption text-warning">历史未能同步，请刷新后再查看。</p>}
        {!failed && !entries.length && <p className="text-caption text-muted">还没有对话或报告。</p>}
        {!!entries.length && <div className="max-h-72 space-y-2 overflow-y-auto" aria-label="岗位独立记录">
          {entries.map(e=><div key={e.id} className="rounded-xl bg-bg/70 p-2.5"><WorkRecord entry={e}/></div>)}
        </div>}
      </div>
    </details>
  );
}

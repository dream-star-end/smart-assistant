import { ClusterExperienceReviews } from "./ClusterExperienceReviews";
import { ClusterOutcomes, type OutcomeProps } from "./ClusterOutcomes";
import { WorkRecord, reportLabel } from "./ClusterReporting";
import type { AssistantClusterSnapshot, ClusterNode, ClusterEdge } from "@openclaude/protocol/browser";
import { Activity, ArrowRight, ChevronRight, Plus, RefreshCw } from "lucide-react";
import { useState } from "react";
import { readableSummary, recentCoverageGap, skippedCheck } from "./clusterCoverage";
import { ClusterIconGlyph, nodeStatusMeta } from "./ClusterNodeCard";
import { formatClusterTime } from "./ClusterInspectorChrome";

export type DutyView = "overview" | "canvas" | "activity" | "journal" | "approval" | "archive";

interface Props extends OutcomeProps {
  view: DutyView;
  syncedAt: number | null;
  error: string | null;
  onView: (view: DutyView) => void;
  onEdge: (id: string) => void;
  onCreate: () => void;
  onRestore: (id: string) => void;
  onPurge: (id: string) => void;
}

export function DutyNav({ snapshot, view, error, syncedAt, onView, onRefresh }: Props) {
  const unread = snapshot.receipts?.filter(r => r.directJobId && r.state === "pending").length ?? 0;
  const tabs: [DutyView, string][] = [
    ["overview", "值守概览"], ["journal", unread ? `岗位台账 ${unread}` : "岗位台账"], ["canvas", "协作画布"], ["activity", "运行记录"],
    ["approval", snapshot.stats.approvalCount ? `待拍板 ${snapshot.stats.approvalCount}` : "待拍板"],
  ];
  if (view === "archive" || snapshot.archivedNodes?.length) tabs.push(["archive", "回收站"]);
  return (
    <div className="shrink-0 border-b border-border bg-surface">
      {syncedAt && !error && <div className="flex items-center justify-between gap-3 px-4 pt-2 text-caption text-muted sm:hidden">
        <h1 className="font-semibold text-fg">常驻集群</h1><span>同步于 {formatClusterTime(syncedAt)}</span>
      </div>}
      <nav aria-label="常驻集群视图" className="mx-auto flex max-w-6xl items-center justify-between gap-2 px-3 sm:px-6">
        <div className="flex min-w-0 items-center gap-3 overflow-x-auto sm:gap-6">
          {tabs.map(([id, title]) => (
            <button type="button" key={id} aria-current={view === id ? "page" : undefined}
              data-testid={`cluster-view-${id}`} onClick={() => onView(id)}
              className={`min-h-11 shrink-0 border-b-2 px-1 text-meta font-medium transition-colors ${view === id ? "border-accent text-accent" : "border-transparent text-muted hover:text-fg"}`}>
              {title}
            </button>
          ))}
        </div>
        {syncedAt && !error && <span className="hidden text-caption tabular-nums text-faint sm:inline">同步于 {formatClusterTime(syncedAt)}</span>}
      </nav>
      {error && (
        <div role="alert" className="flex items-center justify-center gap-3 bg-warning-soft px-4 py-2 text-meta text-warning">
          <span>同步失败，当前为 {formatClusterTime(syncedAt)} 的快照。请刷新后再操作。</span>
          <button type="button" className="inline-flex min-h-11 shrink-0 items-center gap-1 font-medium" onClick={onRefresh}>
            <RefreshCw className="h-4 w-4" />重试
          </button>
        </div>
      )}
    </div>
  );
}

function issueFor(node: ClusterNode, edges: readonly ClusterEdge[]) {
  if (node.approval) return "等待拍板";
  if (node.status === "paused") return null;
  if (node.status === "error") return "执行失败";
  if (node.wakesToday >= node.maxWakesPerDay) return "今日已达限";
  const recent = node.logs.find(l => l.kind === "error" || l.kind === "done" || l.kind === "silent" || skippedCheck(l));
  if (recent?.kind === "error") return "执行异常";
  if (recent?.kind === "system") return "有漏检";
  if (edges.some(e => e.history[0]?.blockedReason)) return "交接受阻";
  if (node.scheduleMode === "interval" && node.maxWakesPerDay < 24 / node.intervalHours) return "次数不足";
  return null;
}

function scheduleText(node: ClusterNode) {
  if (node.status === "paused") return node.activeJobId ? "在途任务收尾中" : "不再自动唤醒";
  if (node.scheduleMode === "interval") return `每 ${node.intervalHours} 小时 · 下次 ${formatClusterTime(node.nextRunAt)}`;
  return node.webhook?.enabled ? "外部事件唤醒" : "按需唤醒 · 未开定时";
}

type Receipt = NonNullable<AssistantClusterSnapshot["receipts"]>[number];

function receiptLabel(receipt: Receipt) {
  if (receipt.directJobId) return receipt.state === "read" ? "站内直报已读" : "站内直报待查看";
  if (receipt.deliveryFailed) {
    return receipt.state === "read" ? "投递失败 · 收件箱已读" : "投递失败 · 请查看收件箱";
  }
  if (receipt.state === "read") return receipt.deliveredAt ? "已投递 · 已读" : "收件箱已读";
  if (receipt.state === "delivered") return "已投递主会话";
  return receipt.quiet ? "静默待查看" : "已入队";
}

function NodeList({ snapshot, view, onNode, onEdge, onCreate, busy }: Props) {
  const [onlyIssues, setOnlyIssues] = useState(false);
  const experience = snapshot.reviewPolicy === "experience";
  const nodes = snapshot.nodes.map(node => {
    const edges = snapshot.edges.filter(e => e.fromNodeId === node.id);
    const receipts = snapshot.receipts?.filter(r => r.nodeId === node.id) ?? [];
    const failed = receipts.filter(r => r.deliveryFailed && r.state === "pending").length;
    const unread = receipts.some(r=>r.directJobId && r.state==="pending");
    const relevant = edges.filter(e=>!snapshot.nodes.some(n=>n.id===e.toNodeId && n.isHub) ||
      !node.reportMode || node.reportMode==="handoff" || node.reportMode==="escalate");
    const watching = experience ? false : snapshot.outcomes?.length
      ? snapshot.outcomes.some(r=>r.ownerNodeId===node.id && r.state!=="closed")
      : snapshot.tracking?.some(r=>r.nodeId===node.id && r.kind!=="update");
    const issue = issueFor(node, relevant) ?? (failed ? "通知未送达" : unread && !experience ? "直报待查看" : watching ? "事件跟进中" : null);
    return {node, edges, issue, failed, receipt: receipts[0]};
  }).sort((a,b) => Number(!!b.issue) - Number(!!a.issue));
  const attention = nodes.filter(item => item.issue);
  const pending = view === "approval";
  const visible = pending ? nodes.filter(item => item.node.approval) : onlyIssues ? attention : nodes;
  const first = !pending && nodes.length === 1;
  const scheduled = nodes.filter(({node}) => node.scheduleMode === "interval" && node.status !== "paused");
  return (
    <>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-title font-semibold text-fg">{pending ? "等待你的决定" : first ? "想让谁替你值守？" : "岗位近况"}</h2>
          <p className="mt-1 text-meta text-muted">
            {pending ? "打开请求查看完整内容与有效期，逐项处理。" : first ?
              "先添加一个岗位，再指定检查对象、频率和汇报去向。" :
              `${scheduled.length} 个岗位定时巡检 · ${snapshot.stats.pausedCount} 个暂停 · 今日共唤醒 ${snapshot.stats.wakesToday} 次`}
          </p>
        </div>
        {first ? <button type="button" onClick={onCreate} disabled={busy} className="inline-flex min-h-11 items-center gap-1 rounded-xl bg-accent px-4 text-meta font-medium text-accent-fg">
          <Plus className="h-4 w-4" />添加首个岗位</button> :
          !pending && <button type="button" aria-pressed={onlyIssues} onClick={() => setOnlyIssues(v => !v)}
            className="min-h-11 rounded-xl border border-border-strong bg-surface px-3 text-meta text-muted aria-pressed:border-accent aria-pressed:text-accent">
            {onlyIssues ? "显示全部" : `只看需关注 · ${attention.length}`}
          </button>}
      </div>
      {!visible.length && <p className="py-12 text-center text-body text-muted">{pending ? "暂无待拍板请求" : "没有需要关注的岗位"}</p>}
      <div className="overflow-hidden rounded-2xl border border-border bg-surface shadow-soft">
        {visible.map(({node, edges, issue, receipt, failed}) => {
          const state = nodeStatusMeta(node.status);
          const gap = recentCoverageGap(node);
          const summary = node.approval?.title || node.liveBubble || readableSummary(node.lastSummary ?? "") ||
            (node.isHub ? "协调跨岗任务，按需查阅岗位报告" : "尚无执行记录");
          return (
            <div key={node.id} className="border-b border-border last:border-0">
              <button type="button" onClick={() => onNode(node.id)} data-testid={`cluster-duty-${node.id}`}
                className="flex w-full items-start gap-3 p-4 text-left hover:bg-hover sm:items-center sm:p-5">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
                  <ClusterIconGlyph icon={node.icon} className="h-5 w-5" />
                </span>
                <span className="grid min-w-0 flex-1 gap-2 md:grid-cols-[1fr_1fr] md:gap-6">
                  <span className="min-w-0">
                    <span className="flex flex-wrap items-center gap-2">
                      <strong className="break-words text-body font-semibold text-fg">{node.name}</strong>
                      <span className={`text-caption font-medium ${issue ? "text-warning" : state.textClass}`}>{issue ?? state.label}</span>
                    </span>
                    {gap && <span className="mt-1 block text-meta font-medium text-warning">
                      {gap.message}
                      <span className="mt-1 block text-caption tabular-nums text-muted">跳过记录：{gap.times}</span>
                    </span>}
                    {(!experience || node.approval) && <span className="mt-1 line-clamp-2 text-meta text-muted [overflow-wrap:anywhere]">{summary}</span>}
                  </span>
                  <span className="flex min-w-0 flex-col gap-1 text-caption tabular-nums text-muted">
                    <span>{scheduleText(node)}</span>
                    {receipt && (!experience || receipt.deliveryFailed) && <span className={receipt.deliveryFailed ? "text-warning" : undefined}>最近通知 · {receiptLabel(receipt)}</span>}
                    {failed > 0 && !(receipt?.deliveryFailed && receipt.state === "pending" && failed === 1) &&
                      <span className="text-warning">{failed} 条投递失败，待查看收件箱</span>}
                    <span>{node.lastRunAt ? `上次结束 ${formatClusterTime(node.lastRunAt)} · ` : ""}今日 {node.wakesToday}/{node.maxWakesPerDay} 次</span>
                  </span>
                </span>
                <ChevronRight className="mt-1 h-4 w-4 shrink-0 text-faint" />
              </button>
              {!pending && !node.isHub && (
                <div className="flex flex-wrap items-center gap-x-3 px-4 pb-2 text-caption text-muted sm:pl-16">
                  <span className="py-1.5 font-medium text-accent">{reportLabel(node)}</span>
                  {(!node.reportMode || node.reportMode==="handoff") && !edges.length && <span>未设置交接对象</span>}
                  {edges.map(edge => {
                    const hub = snapshot.nodes.some(n=>n.id===edge.toNodeId && n.isHub);
                    const inactive = hub && (node.reportMode==="direct" || node.reportMode==="copy");
                    const last = inactive ? null : edge.history[0];
                    return <button type="button" key={edge.id} className="inline-flex min-h-11 items-center gap-1 text-left hover:text-accent sm:min-h-8"
                      onClick={() => onEdge(edge.id)}>
                      <ArrowRight className="h-3 w-3 shrink-0" />
                      {snapshot.nodes.find(n => n.id === edge.toNodeId)?.name}
                      {inactive ? "（不接力）" : hub && node.reportMode==="escalate" ? "（仅协调）" : ""}
                      {last?.blockedReason && <span className="text-warning">· {last.blockedReason}</span>}
                    </button>;
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

function WorkJournal({snapshot,onNode,onRead,busy}: Props) {
  const [filter,setFilter] = useState("");
  const tracking = snapshot.outcomes?.length ? [] : (snapshot.tracking ?? []).filter(r=>!filter || r.nodeId===filter);
  const records = (snapshot.reports ?? []).filter(r=>!filter || r.nodeId===filter);
  const inbox = (snapshot.receipts ?? []).filter(r=>r.directJobId && r.state==="pending" && (!filter || r.nodeId===filter));
  const name = (id:string)=>snapshot.nodes.find(n=>n.id===id)?.name ?? "历史岗位";
  return <>
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-title font-semibold">岗位台账</h2>
      <select aria-label="筛选岗位" value={filter} onChange={e=>setFilter(e.target.value)}
        className="oc-field-control min-h-11 max-w-full rounded-xl px-3 text-meta">
        <option value="">全部岗位</option>
        {snapshot.nodes.filter(n=>!n.isHub).map(n=><option key={n.id} value={n.id}>{n.name}</option>)}
      </select>
    </div>
    {!!inbox.length && <section className="mb-4 rounded-xl border border-border bg-surface p-4">
      <h3 className="text-body font-semibold">站内直报 · {inbox.length} 条未读</h3>
      <p className="mb-2 text-caption text-muted">原报告直接进入你的收件箱，不经过个人助理改写。标为已读不代表批准操作。</p>
      {inbox.map(r => <div key={r.id} className="flex items-center justify-between gap-2 border-t border-border py-2">
        <button type="button" disabled={!snapshot.nodes.some(n=>n.id===r.nodeId)}
          className="min-h-11 min-w-0 flex-1 text-left text-meta" onClick={()=>onNode(r.nodeId)}>
          <strong className="break-words font-medium">{name(r.nodeId)}</strong>
          <span className="mt-1 line-clamp-2 text-meta text-muted [overflow-wrap:anywhere]">
            {records.find(entry=>entry.nodeId===r.nodeId && entry.runId===r.directRunId)?.text ?? "请到收件箱查看原报告"}
          </span>
          <span className="block text-caption text-muted">{formatClusterTime(r.createdAt)}</span>
        </button>
        <button type="button" disabled={busy} className="min-h-11 shrink-0 px-2 text-meta text-accent" onClick={()=>onRead(r.directJobId!)}>标为已读</button>
      </div>)}
    </section>}
    {!!tracking.length && <section className="mb-5 rounded-xl border border-border bg-surface px-4 py-3">
      <h3 className="text-body font-semibold">持续跟进 · {tracking.length}</h3>
      <p className="mt-1 text-caption text-muted">按事件编号归并，收到恢复报告后移出。正常静默不代表事件已恢复。</p>
      {tracking.map(r=><button key={r.id} type="button" onClick={()=>onNode(r.nodeId)}
        className="mt-2 block w-full rounded-lg bg-bg/70 px-3 py-2 text-left hover:bg-hover">
        <span className="mb-1 block text-meta font-medium">{name(r.nodeId)}</span>
        <WorkRecord entry={r}/>
      </button>)}
    </section>}
    <p className="mb-3 text-caption text-muted">全队最近 30 条报告 · 点开岗位查看完整台账和独立对话</p>
    {!records.length && <p className="py-10 text-center text-meta text-muted">暂时没有报告。正常静默巡检请看运行记录。</p>}
    {records.map(r=><button type="button" key={r.id} onClick={()=>onNode(r.nodeId)}
      className="mb-3 block w-full rounded-xl border border-border bg-surface p-4 text-left hover:bg-hover">
      <strong className="mb-1 block text-body font-semibold">{name(r.nodeId)}</strong>
      <WorkRecord entry={r}/>
    </button>)}
  </>;
}

function Events({snapshot,onNode,onEdge}: Props) {
  const [problems, setProblems] = useState(false);
  const receipts = snapshot.receipts?.filter(r => !problems || r.deliveryFailed || r.state === "pending") ?? [];
  const failed = receipts.filter(r => r.deliveryFailed).length;
  const events = snapshot.recentEvents.filter(e => !problems || e.tone === "red" || e.tone === "amber");
  return <>
    <div className="mb-4 flex items-center justify-between">
      <h2 className="text-title font-semibold">近期动态</h2>
      <button type="button" className="min-h-11 text-meta text-accent" aria-pressed={problems} onClick={() => setProblems(v => !v)}>{problems ? "全部动态" : "只看异常与待处理"}</button>
    </div>
    {!!receipts.length && <details className="mb-4 rounded-xl border border-border bg-surface p-3">
      <summary className="cursor-pointer text-meta font-medium">{receipts.some(r=>r.directJobId) ? "站内与主会话通知" : "主会话通知"} · {receipts.filter(r => r.state === "pending").length} 条待处理
        {failed > 0 && <span className="text-warning"> · {failed} 条投递失败</span>}
      </summary>
      <p className="my-2 text-caption text-muted">最近 30 条收件箱记录，不代表外部渠道已收到。</p>
      {receipts.map(r => <div key={r.id} className="flex flex-wrap justify-between gap-2 py-1.5 text-meta">
        <span className={r.deliveryFailed ? "text-warning" : undefined}>{snapshot.nodes.find(n => n.id === r.nodeId)?.name ?? "历史岗位"} · {receiptLabel(r)}</span>
        <span className="text-caption tabular-nums text-muted">{formatClusterTime(r.readAt ?? r.deliveredAt ?? r.createdAt)}</span>
      </div>)}
    </details>}
    {!events.length && !receipts.length && <p className="py-8 text-center text-muted">暂无相关记录</p>}
    {events.map(e => {
      const edge = snapshot.edges.find(item => item.id === e.edgeId);
      const node = snapshot.nodes.find(n => n.id === (e.nodeId ?? e.fromNodeId));
      return <button type="button" key={e.id} disabled={!edge && !node}
        onClick={() => edge ? onEdge(edge.id) : node && onNode(node.id)}
        className="flex w-full items-start gap-3 border-b border-border py-3 text-left text-meta enabled:hover:text-accent">
        <Activity className={`mt-1 h-4 w-4 shrink-0 ${e.tone === "red" ? "text-danger" : e.tone === "amber" ? "text-warning" : "text-muted"}`} />
        <span className="min-w-0 flex-1 break-words">{e.label}</span>
        <span className="text-caption tabular-nums text-muted">{formatClusterTime(e.at)}</span>
      </button>;
    })}
  </>;
}

export function ClusterOverview(props: Props) {
  return (
    <section className="min-h-0 flex-1 overflow-y-auto px-3 sm:px-6" aria-label="值守工作区">
      <div className={`mx-auto max-w-5xl pt-5 sm:pt-8 ${props.snapshot.nodes.length <= 1 ? "pb-64" : "pb-32"}`}>
        {props.view === "overview" && props.snapshot.outcomes && (
          props.snapshot.reviewPolicy === "experience"
            ? <ClusterExperienceReviews {...props} />
            : props.snapshot.outcomes.length > 0 && <ClusterOutcomes {...props} />
        )}
        {props.view === "journal" ? <WorkJournal {...props}/> : props.view === "activity" ? <Events {...props} /> : props.view === "archive" ? <>
          <h2 className="text-title font-semibold">回收站</h2>
          <p className="my-3 text-meta text-muted">移入后停止唤醒，仍占用岗位和连线名额。恢复保留记忆与历史，需手动恢复运行。</p>
          {!props.snapshot.archivedNodes?.length && <p>回收站为空</p>}
          {props.snapshot.archivedNodes?.map(n => <div key={n.id} className="flex items-center gap-3 border-b border-border py-3">
            <strong className="min-w-0 flex-1 break-words text-body">{n.name}</strong>
            <button type="button" className="min-h-11 text-meta text-accent" disabled={props.busy} onClick={() => props.onRestore(n.id)}>恢复岗位</button>
            <button type="button" className="min-h-11 text-meta text-danger" disabled={props.busy} onClick={() => props.onPurge(n.id)}>永久删除</button>
          </div>)}
        </> : <NodeList {...props} />}
      </div>
    </section>
  );
}

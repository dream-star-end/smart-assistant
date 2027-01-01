import type {
  ClusterNode,
  ClusterWorkEntry,
  ClusterNodeRunDetail,
  ClusterNodeRunSummary,
  ClusterRunStep,
} from "@openclaude/protocol/browser";
import { Activity, Clock, Cpu, Maximize2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  fetchClusterNodeRunDetail,
  fetchClusterNodeRuns,
} from "../../lib/assistantClusterApi";
import type { AuthSession } from "../../lib/types";
import { StatusPill } from "../ui/StatusPill";
import {
  ClusterExecutionDetailModal,
  ExecutionStepItem,
  RUN_STATUS_META,
  TRIGGER_KIND_LABEL,
  formatRunDuration,
  formatTokenUsage,
} from "./ClusterExecutionDetailModal";
import { formatClusterTime } from "./ClusterInspectorChrome";
import { WorkerThread, type WakeWorker } from "./ClusterReporting";
import { readableSummary, recentCoverageGap } from "./clusterCoverage";
import { formatCompactModelBadge } from "./clusterModelFormat";

const RUNS_LIST_LIMIT = 30; // limit-registered: web.cluster-runs-list-limit
const INLINE_STEPS_MAX = 4; // limit-registered: web.cluster-inline-steps-max
const RUNNING_SYNC_THROTTLE_MS = 1200;

interface NodeExecutionTraceState {
  journal: readonly ClusterWorkEntry[];
  journalFailed: boolean;
  runs: readonly ClusterNodeRunSummary[];
  selectedRunId: string | null;
  detail: ClusterNodeRunDetail | null;
  loadingDetail: boolean;
  refreshing: boolean;
  selectRun: (runId: string) => void;
  refreshNow: () => void;
}

function resolveTargetRunId(params: {
  explicitRunId?: string;
  userPinned: boolean;
  selectedRunId: string | null;
  runs: readonly ClusterNodeRunSummary[];
  activeRunId?: string | null;
  lastRunId?: string | null;
}): string | null {
  if (params.explicitRunId) return params.explicitRunId;
  if (params.userPinned && params.selectedRunId) {
    if (params.runs.some((r) => r.runId === params.selectedRunId)) return params.selectedRunId;
  }
  return params.activeRunId || params.lastRunId || params.runs[0]?.runId || null;
}

async function fetchRunsSafe(
  auth: AuthSession,
  nodeId: string,
) {
  try {
    const res = await fetchClusterNodeRuns(auth, nodeId, RUNS_LIST_LIMIT);
    return Array.isArray(res?.runs) ? res : null;
  } catch {
    return null;
  }
}

async function fetchDetailSafe(
  auth: AuthSession,
  nodeId: string,
  runId: string,
): Promise<ClusterNodeRunDetail | null> {
  try {
    const res = await fetchClusterNodeRunDetail(auth, nodeId, runId);
    return res?.run ?? null;
  } catch {
    return null;
  }
}

function useRunningRevisionSync(params: {
  enabled: boolean;
  snapshotRevision: number;
  lastFetchAtRef: { current: number };
  onSync: () => void;
}) {
  const { enabled, snapshotRevision, lastFetchAtRef, onSync } = params;
  const lastRevRef = useRef(snapshotRevision);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (snapshotRevision === lastRevRef.current) return;
    lastRevRef.current = snapshotRevision;
    if (!enabled) return;

    const elapsed = Date.now() - lastFetchAtRef.current;
    if (elapsed >= RUNNING_SYNC_THROTTLE_MS) {
      onSync();
      return;
    }
    if (timerRef.current !== null) return;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      onSync();
    }, RUNNING_SYNC_THROTTLE_MS - elapsed);
  }, [enabled, lastFetchAtRef, onSync, snapshotRevision]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );
}

function useNodeExecutionTrace(
  auth: AuthSession | null,
  node: ClusterNode,
  snapshotRevision: number,
): NodeExecutionTraceState {
  const [journal, setJournal] = useState<readonly ClusterWorkEntry[]>([]);
  const [journalFailed, setJournalFailed] = useState(false);
  const [runs, setRuns] = useState<readonly ClusterNodeRunSummary[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ClusterNodeRunDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const selectedRunIdRef = useRef<string | null>(null);
  selectedRunIdRef.current = selectedRunId;
  const userPinnedRef = useRef(false);
  const seqRef = useRef(0);
  const lastFetchAtRef = useRef(0);

  const loadRunsAndDetail = useCallback(
    async (explicitRunId?: string) => {
      if (!auth) return;
      const mySeq = ++seqRef.current;
      lastFetchAtRef.current = Date.now();
      setRefreshing(true);
      const data = await fetchRunsSafe(auth, node.id);
      if (seqRef.current !== mySeq) return;
      if (!data) {
        setJournalFailed(true);
        setRefreshing(false);
        setLoadingDetail(false);
        return;
      }
      const nextRuns = data.runs;
      setJournalFailed(false);
      setJournal(data.journal ?? []);
      setRuns(nextRuns);

      const targetId = resolveTargetRunId({
        explicitRunId,
        userPinned: userPinnedRef.current,
        selectedRunId: selectedRunIdRef.current,
        runs: nextRuns,
        activeRunId: node.activeRunId,
        lastRunId: node.lastRunId,
      });
      setSelectedRunId(targetId);
      if (!targetId) {
        setDetail(null);
        setRefreshing(false);
        return;
      }
      setLoadingDetail(true);
      const nextDetail = await fetchDetailSafe(auth, node.id, targetId);
      if (seqRef.current !== mySeq) return;
      setDetail(nextDetail);
      setLoadingDetail(false);
      setRefreshing(false);
    },
    [auth, node.id, node.activeRunId, node.lastRunId],
  );

  useEffect(() => {
    void node.id;
    userPinnedRef.current = false;
    setJournal([]);
    setJournalFailed(false);
    setRuns([]);
    setSelectedRunId(null);
    setDetail(null);
    return () => { seqRef.current++; };
  }, [auth,node.id]);

  useEffect(() => {
    void node.status;
    void node.updatedAt;
    void loadRunsAndDetail();
  }, [loadRunsAndDetail, node.status, node.updatedAt]);

  const syncRunningTrace = useCallback(() => {
    void loadRunsAndDetail();
  }, [loadRunsAndDetail]);

  useRunningRevisionSync({
    enabled: Boolean(auth && node.status === "running"),
    snapshotRevision,
    lastFetchAtRef,
    onSync: syncRunningTrace,
  });

  const selectRun = useCallback(
    (runId: string) => {
      userPinnedRef.current = true;
      setSelectedRunId(runId);
      if (!auth) return;
      const mySeq = ++seqRef.current;
      setLoadingDetail(true);
      void fetchDetailSafe(auth, node.id, runId).then((nextDetail) => {
        if (seqRef.current !== mySeq) return;
        setDetail(nextDetail);
        setLoadingDetail(false);
      });
    },
    [auth, node.id],
  );

  const refreshNow = useCallback(() => {
    const pinned = userPinnedRef.current ? selectedRunIdRef.current ?? undefined : undefined;
    void loadRunsAndDetail(pinned);
  }, [loadRunsAndDetail]);

  return { journal, journalFailed, runs, selectedRunId, detail, loadingDetail, refreshing, selectRun, refreshNow };
}

function InlineRunMetaBar({
  summary,
  fallbackModel,
}: {
  summary: ClusterNodeRunSummary;
  fallbackModel?: string | null;
}) {
  const status = RUN_STATUS_META[summary.status];
  const duration = formatRunDuration(summary.durationMs, summary.startedAt, summary.finishedAt);
  const tokens = formatTokenUsage(summary.inputTokens, summary.outputTokens);
  const model = summary.model || fallbackModel;

  return (
    <div className="flex flex-wrap items-center gap-1.5 text-micro">
      <span className={`inline-flex items-center gap-1 font-medium ${status.textClass}`}>
        <StatusPill
          tone={status.tone}
          size="sm"
          decorative
          className={status.breathe ? "oc-status-breathe" : undefined}
        />
        <span>{status.label}</span>
      </span>
      <span className="rounded-full border border-border bg-surface px-1.5 py-0.5 text-muted">
        {TRIGGER_KIND_LABEL[summary.triggerKind]}
      </span>
      {model && (
        <span
          title={model}
          className="inline-flex max-w-[132px] items-center gap-1 truncate rounded-full bg-hover px-1.5 py-0.5 font-mono text-fg"
        >
          <Cpu className="h-2.5 w-2.5 shrink-0 text-faint" />
          <span className="truncate">{formatCompactModelBadge(model)}</span>
        </span>
      )}
      {duration && (
        <span className="inline-flex items-center gap-0.5 tabular-nums text-faint">
          <Clock className="h-2.5 w-2.5" />
          <span>{duration}</span>
        </span>
      )}
      {tokens && <span className="tabular-nums text-faint">{tokens}</span>}
    </div>
  );
}

function InlineStepsPreview({ steps }: { steps: readonly ClusterRunStep[] }) {
  if (steps.length === 0) return null;
  const previewSteps =
    steps.length > INLINE_STEPS_MAX ? steps.slice(steps.length - INLINE_STEPS_MAX) : steps;
  return (
    <div className="space-y-1">
      <ol className="space-y-1">
        {previewSteps.map((step) => (
          <ExecutionStepItem key={step.id} step={step} compact />
        ))}
      </ol>
      {steps.length > INLINE_STEPS_MAX && (
        <p className="text-right text-micro text-faint">
          共 {steps.length} 步（已显示最近 {INLINE_STEPS_MAX} 步）
        </p>
      )}
    </div>
  );
}

function deriveExecutionSummary(
  node: ClusterNode,
  trace: NodeExecutionTraceState,
): {
  activeSummary: ClusterNodeRunSummary | null;
  displaySummary: string;
  timestamp: number | null;
  canOpenDetail: boolean;
} {
  const activeSummary =
    trace.detail ?? trace.runs.find((r) => r.runId === trace.selectedRunId) ?? trace.runs[0] ?? null;
  const displaySummary = activeSummary
    ? trace.detail?.summary?.trim() || activeSummary.summary?.trim() || ""
    : node.lastSummary?.trim() || "";
  const timestamp = activeSummary?.startedAt ?? node.lastRunAt;
  const canOpenDetail = Boolean(
    trace.runs.length > 0 || trace.detail || node.status === "running" || displaySummary,
  );
  return { activeSummary, displaySummary, timestamp, canOpenDetail };
}

export interface ClusterNodeExecutionSectionProps {
  readonly busy: boolean;
  readonly onAsk: WakeWorker;
  readonly auth: AuthSession | null;
  readonly node: ClusterNode;
  readonly snapshotRevision: number;
}

export function ClusterNodeExecutionSection({
  busy, onAsk,
  auth,
  node,
  snapshotRevision,
}: ClusterNodeExecutionSectionProps) {
  const [modalOpen, setModalOpen] = useState(false);
  const gap = recentCoverageGap(node);
  const trace = useNodeExecutionTrace(auth, node, snapshotRevision);

  useEffect(() => {
    void node.id;
    setModalOpen(false);
  }, [node.id]);

  const { activeSummary, displaySummary, timestamp, canOpenDetail } = deriveExecutionSummary(
    node,
    trace,
  );

  return (
    <>
      {!node.isHub && <WorkerThread key={node.id} busy={busy} node={node} entries={trace.journal} failed={trace.journalFailed} onAsk={onAsk}/>}
      <section
        data-testid="cluster-node-last-summary"
        className="space-y-2 rounded-xl border border-border bg-bg/60 px-3 py-2.5"
      >
        <div className="flex items-center justify-between gap-2 text-caption">
          <span className="inline-flex items-center gap-1 font-medium text-muted">
            <Activity className="h-3.5 w-3.5 text-faint" />
            <span>执行过程</span>
          </span>
          {timestamp && (
            <span className="text-micro tabular-nums text-faint">
              {formatClusterTime(timestamp)}
            </span>
          )}
        </div>

        {gap && <div className="rounded-lg bg-warning-soft p-2 text-caption leading-relaxed text-warning">
          <p className="font-medium">{gap.message}</p>
          <p>跳过记录：{gap.times}。可在最近运行日志中筛选漏检记录。</p>
        </div>}
        {activeSummary && <InlineRunMetaBar summary={activeSummary} fallbackModel={node.lastModel} />}
        <InlineStepsPreview steps={trace.detail?.steps ?? []} />

        {displaySummary ? (
          <p className="whitespace-pre-wrap text-caption leading-relaxed text-fg [overflow-wrap:anywhere]">
            {readableSummary(displaySummary)}
          </p>
        ) : !activeSummary && node.status !== "running" ? (
          <p className="text-caption text-faint">
            尚无执行记录，节点唤醒后将在此记录执行步骤与产出摘要。
          </p>
        ) : null}

        {canOpenDetail && (
          <button
            type="button"
            data-testid="cluster-node-open-execution-btn"
            onClick={() => setModalOpen(true)}
            className="inline-flex min-h-11 w-full items-center justify-center gap-1.5 rounded-lg border border-border-strong bg-surface px-2.5 py-1.5 text-caption font-medium text-accent transition-colors hover:bg-accent-soft sm:min-h-8"
          >
            <Maximize2 className="h-3.5 w-3.5" />
            <span>查看完整执行过程</span>
          </button>
        )}
      </section>

      <ClusterExecutionDetailModal
        open={modalOpen}
        node={node}
        runs={trace.runs}
        selectedRunId={trace.selectedRunId}
        detail={trace.detail}
        loadingDetail={trace.loadingDetail}
        refreshing={trace.refreshing}
        onSelectRun={trace.selectRun}
        onRefresh={trace.refreshNow}
        onClose={() => setModalOpen(false)}
      />
    </>
  );
}

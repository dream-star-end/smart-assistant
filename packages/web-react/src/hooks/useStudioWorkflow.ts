// OCV5-1378 React hook managing the live Media Studio DAG workflow graph, reusable templates,
// timeline cut state, WebSocket push reloads, and real-time Director SSE streaming.
// Hydrates directly from `initialView.workflow` when provided to avoid duplicate mount requests.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AuthEpochStaleError } from "../lib/api";
import { StudioApiError, studioErrorText } from "../lib/studio/api";
import { userFacingError } from "../lib/userErrorView";
import { onStudioPush } from "../lib/studio/push";
import { createWorkflowNodeId } from "../lib/studio/storyboardExpand";
import { studioWorkflowApi, type WorkflowRunRequest } from "../lib/studio/workflowApi";
import type { StudioProjectView } from "../lib/studio/types";
import {
  WORKFLOW_NODE_SPECS,
  type DirectorPreview,
  type DirectorReference,
  type DirectorSseEvent,
  type DirectorStep,
  type DirectorTurnRecord,
  type WorkflowEdge,
  type WorkflowGraphPatch,
  type WorkflowGraphView,
  type WorkflowNode,
  type WorkflowTemplate,
  type WorkflowTimeline,
} from "../lib/studio/workflowTypes";
import type { AuthSession } from "../lib/types";

const EMPTY_TIMELINE: WorkflowTimeline = {
  clips: [],
  audioTracks: [],
  subtitles: "burn",
  resolution: "1080p",
};

export const WORKFLOW_POLL_MS = 2500;

function applyOptimisticGraphPatch(
  projectId: string,
  curNodes: WorkflowNode[],
  curEdges: WorkflowEdge[],
  curTimeline: WorkflowTimeline,
  patch: WorkflowGraphPatch,
): { nodes: WorkflowNode[]; edges: WorkflowEdge[]; timeline: WorkflowTimeline } {
  const deleteNodeSet = new Set(patch.deleteNodeIds ?? []);
  const deleteEdgeSet = new Set(patch.deleteEdgeIds ?? []);
  const nextNodes = deleteNodeSet.size
    ? curNodes.filter((n) => !deleteNodeSet.has(n.id))
    : [...curNodes];
  const nextEdges =
    deleteNodeSet.size || deleteEdgeSet.size
      ? curEdges.filter(
          (e) =>
            !deleteEdgeSet.has(e.id) &&
            !deleteNodeSet.has(e.sourceNodeId) &&
            !deleteNodeSet.has(e.targetNodeId),
        )
      : [...curEdges];

  if (patch.upsertNodes?.length) {
    const byId = new Map(nextNodes.map((n, idx) => [n.id, idx]));
    const nowIso = new Date().toISOString();
    for (const u of patch.upsertNodes) {
      if (u.id && byId.has(u.id)) {
        const idx = byId.get(u.id)!;
        const prev = nextNodes[idx]!;
        nextNodes[idx] = {
          ...prev,
          ...(u.kind !== undefined ? { kind: u.kind } : {}),
          ...(u.label !== undefined ? { label: u.label } : {}),
          ...(u.position !== undefined ? { position: u.position } : {}),
          ...(u.config !== undefined ? { config: { ...prev.config, ...u.config } } : {}),
          ...(u.groupId !== undefined ? { groupId: u.groupId } : {}),
          ...(u.activeTakeId !== undefined ? { activeTakeId: u.activeTakeId } : {}),
          updatedAt: nowIso,
        };
      } else if (u.id && u.kind) {
        const spec = WORKFLOW_NODE_SPECS[u.kind];
        byId.set(u.id, nextNodes.length);
        nextNodes.push({
          id: u.id,
          projectId,
          kind: u.kind,
          label: u.label ?? spec?.label ?? u.kind,
          position: u.position ?? { x: 80, y: 80 },
          config: { ...(spec?.defaultConfig ?? {}), ...(u.config ?? {}) },
          status: "idle",
          stale: false,
          activeTakeId: u.activeTakeId ?? null,
          outputData: null,
          lastError: null,
          progress: 0,
          progressLabel: "",
          groupId: u.groupId ?? null,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      }
    }
  }

  if (patch.upsertEdges?.length) {
    for (const ue of patch.upsertEdges) {
      const exists = nextEdges.some(
        (e) =>
          (ue.id && e.id === ue.id) ||
          (e.sourceNodeId === ue.sourceNodeId &&
            e.sourcePort === ue.sourcePort &&
            e.targetNodeId === ue.targetNodeId &&
            e.targetPort === ue.targetPort),
      );
      if (!exists) {
        nextEdges.push({
          id: ue.id ?? `opt-${ue.sourceNodeId}-${ue.sourcePort}-${ue.targetNodeId}-${ue.targetPort}`,
          projectId,
          sourceNodeId: ue.sourceNodeId,
          sourcePort: ue.sourcePort,
          targetNodeId: ue.targetNodeId,
          targetPort: ue.targetPort,
        });
      }
    }
  }

  const nextTimeline = patch.timeline ?? curTimeline;
  return { nodes: nextNodes, edges: nextEdges, timeline: nextTimeline };
}

// Aggregate snapshots also arrive via optimistic canvas updates. A snapshot
// from before turn_done must not erase the just-committed director reply.
function mergeDirectorTurns(current: DirectorTurnRecord[], incoming: DirectorTurnRecord[]) {
  const last = current.at(-1);
  if (!last || last.projectId !== incoming[0]?.projectId && incoming.length) return incoming;
  if (last.id.startsWith("temp-")) return incoming;
  const next = incoming.at(-1);
  if (!next || (next.id !== last.id && !incoming.some(t => t.id === last.id) &&
    Date.parse(next.createdAt) <= Date.parse(last.createdAt))) return current;
  if (next.id === last.id && last.status !== "streaming" && next.status === "streaming") return current;
  return incoming;
}

type RunAttempt = {
  request: WorkflowRunRequest & { operationId: string; receiptOnly?: false };
  phase: "sending" | "unknown" | "checking" | "missing";
  label: string;
  hidden?: boolean;
};

function missingRunResponse(error: unknown) {
  if (error instanceof AuthEpochStaleError) return false;
  return !(error instanceof StudioApiError) || error.status === 408 || error.status >= 500;
}

function pendingRunError() {
  return new StudioApiError(409, "STUDIO_RUN_NEEDS_RECEIPT", "提交结果待核实，请先查回执，不要重复启动。");
}

export function useStudioWorkflow(
  auth: AuthSession,
  projectId: string,
  initialView?: StudioProjectView,
  onProjectRefresh?: () => void,
  onWorkflowSync?: (patch: Partial<WorkflowGraphView>) => void,
) {
  const initialWorkflow = initialView?.workflow;
  const initialTemplates = initialView?.workflowTemplates;
  const managedByProject = initialView !== undefined;

  const [loading, setLoading] = useState(!initialWorkflow);
  const [error, setError] = useState<string>("");
  const [nodes, setNodes] = useState<WorkflowNode[]>(() => initialWorkflow?.nodes ?? []);
  const [edges, setEdges] = useState<WorkflowEdge[]>(() => initialWorkflow?.edges ?? []);
  const [timeline, setTimeline] = useState<WorkflowTimeline>(
    () => initialWorkflow?.timeline ?? EMPTY_TIMELINE,
  );
  const [directorTurns, setDirectorTurns] = useState<DirectorTurnRecord[]>(
    () => initialWorkflow?.directorTurns ?? [],
  );
  const [templates, setTemplates] = useState<{
    builtins: WorkflowTemplate[];
    mine: WorkflowTemplate[];
  }>(() => initialTemplates ?? { builtins: [], mine: [] });
  const [streaming, setStreaming] = useState(false);
  const [directorFocusNodeIds, setDirectorFocusNodeIds] = useState<string[]>([]);
  const [directorPreview, setDirectorPreview] = useState<DirectorPreview | null>(null);
  const [streamError, setStreamError] = useState<string>("");

  const seq = useRef(0);
  const inFlight = useRef(0);
  const queuedRefresh = useRef(false);
  const graphRequest = useRef<AbortController | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const streamingRef = useRef(false);
  const mutationSeqRef = useRef(0);
  const inFlightMutationsRef = useRef(0);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const edgesRef = useRef(edges);
  edgesRef.current = edges;
  const timelineRef = useRef(timeline);
  timelineRef.current = timeline;

  // Keep synchronized when the aggregate project view refreshes from the server,
  // unless a local graph mutation is currently in flight (prevents stale poll snapshots overwriting edits).
  useEffect(() => {
    if (!initialWorkflow) return;
    if (inFlightMutationsRef.current > 0) return;
    setNodes(initialWorkflow.nodes);
    setEdges(initialWorkflow.edges);
    setTimeline(initialWorkflow.timeline);
    if (!streamingRef.current) setDirectorTurns(prev => mergeDirectorTurns(prev, initialWorkflow.directorTurns));
    setLoading(false);
  }, [initialWorkflow]);

  useEffect(() => {
    if (initialTemplates) setTemplates(initialTemplates);
  }, [initialTemplates]);

  const loadGraph = useCallback(async () => {
    const mine = ++seq.current;
    graphRequest.current?.abort();
    const controller = new AbortController();
    graphRequest.current = controller;
    inFlight.current += 1;
    try {
      const data = await studioWorkflowApi.getWorkflow(auth, projectId, controller.signal);
      if (mine !== seq.current) return;
      setNodes(data.nodes);
      setEdges(data.edges);
      setTimeline(data.timeline);
      if (!streamingRef.current) setDirectorTurns(prev => mergeDirectorTurns(prev, data.directorTurns));
      setError("");
      setLoading(false);
    } catch (err) {
      if (mine !== seq.current || err instanceof AuthEpochStaleError) return;
      setError(err instanceof StudioApiError ? studioErrorText(err) : userFacingError(err, "加载工作流失败，请稍后刷新。"));
      setLoading(false);
    } finally {
      if (graphRequest.current === controller) graphRequest.current = null;
      inFlight.current -= 1;
      if (inFlight.current === 0 && queuedRefresh.current) {
        queuedRefresh.current = false;
        void loadGraph();
      }
    }
  }, [auth, projectId]);

  const refresh = useCallback(() => {
    if (inFlight.current > 0) queuedRefresh.current = true;
    else void loadGraph();
  }, [loadGraph]);

  const loadTemplates = useCallback(async () => {
    try {
      const res = await studioWorkflowApi.listTemplates(auth);
      setTemplates(res);
    } catch {
      // Non-blocking: template drawer remains usable with current list.
    }
  }, [auth]);

  useEffect(() => {
    setDirectorPreview(null);
    setStreaming(false);
    setDirectorFocusNodeIds([]);
    if (!initialWorkflow) {
      setLoading(true);
      void loadGraph();
    }
    if (!initialTemplates) void loadTemplates();
    return () => {
      ++seq.current;
      queuedRefresh.current = false;
      graphRequest.current?.abort();
      abortRef.current?.abort();
      abortRef.current = null;
      streamingRef.current = false;
    };
    // Run only when projectId or auth identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth, projectId]);

  // Only subscribe to studio pushes and independent polling when used standalone (without useStudioProject).
  useEffect(() => {
    if (managedByProject) return;
    return onStudioPush((d) => {
      if (d.projectId === null || d.projectId === projectId) refresh();
    });
  }, [managedByProject, projectId, refresh]);

  const hasRunningNode = useMemo(
    () => nodes.some((n) => n.status === "queued" || n.status === "running"),
    [nodes],
  );

  useEffect(() => {
    if (managedByProject || !hasRunningNode) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, WORKFLOW_POLL_MS);
    return () => window.clearInterval(id);
  }, [managedByProject, hasRunningNode, refresh]);

  const patchGraph = useCallback(
    async (patch: WorkflowGraphPatch) => {
      const mine = ++mutationSeqRef.current;
      inFlightMutationsRef.current += 1;
      const prevNodes = nodesRef.current;
      const prevEdges = edgesRef.current;
      const prevTimeline = timelineRef.current;
      const optimistic = applyOptimisticGraphPatch(projectId, prevNodes, prevEdges, prevTimeline, patch);
      setNodes(optimistic.nodes);
      setEdges(optimistic.edges);
      setTimeline(optimistic.timeline);
      onWorkflowSync?.({
        nodes: optimistic.nodes,
        edges: optimistic.edges,
        timeline: optimistic.timeline,
      });
      try {
        const request = patch.timeline && patch.expectedRevisionId === undefined
          ? { ...patch, expectedRevisionId: patch.timeline.revisionId ?? prevTimeline.revisionId ?? null }
          : patch;
        const res = await studioWorkflowApi.patchWorkflow(auth, projectId, request);
        if (mine === mutationSeqRef.current) {
          nodesRef.current = res.nodes;
          edgesRef.current = res.edges;
          setNodes(res.nodes);
          setEdges(res.edges);
          timelineRef.current = res.timeline;
          setTimeline(res.timeline);
          onWorkflowSync?.({
            ...(res.branchTimelines ? { branchTimelines: res.branchTimelines } : {}),
            ...(res.cutHistory ? { cutHistory: res.cutHistory } : {}),
            nodes: res.nodes,
            edges: res.edges,
            timeline: res.timeline,
          });
        }
        return res;
      } catch (err) {
        if (mine === mutationSeqRef.current) {
          setNodes(prevNodes);
          setEdges(prevEdges);
          setTimeline(prevTimeline);
          onWorkflowSync?.({
            nodes: prevNodes,
            edges: prevEdges,
            timeline: prevTimeline,
          });
        }
        throw err;
      } finally {
        inFlightMutationsRef.current -= 1;
      }
    },
    [auth, projectId, onWorkflowSync],
  );

  // Only ambiguous attempts survive a response. Never persist requests or
  // reuse an operation number across identities, projects, scopes or editions.
  const authEpoch = auth.snapshot().epoch;
  const book = useMemo(() => ({
    auth, projectId, authEpoch, active: true, attempts: new Map<string, RunAttempt>(),
  }), [auth, projectId, authEpoch]);
  const [, syncReceipts] = useState(0);
  useEffect(() => {
    book.active = true;
    return () => {
      book.active = false;
      book.attempts.clear();
    };
  }, [book]);

  const refreshRun = useCallback(() => {
    if (managedByProject) onProjectRefresh?.();
    else refresh();
  }, [managedByProject, onProjectRefresh, refresh]);

  const pending = Array.from(book.attempts.entries()).find(([, a]) => !a.hidden && a.phase !== "sending");
  const runNotice = pending ? {
    label: pending[1].label,
    phase: pending[1].phase,
    dismiss() {
      pending[1].hidden = true;
      syncReceipts(n => n + 1);
    },
    async check() {
      const [key, attempt] = pending;
      if (!book.active || auth.snapshot().epoch !== book.authEpoch ||
          book.attempts.get(key) !== attempt || attempt.phase === "checking" || attempt.phase === "sending") return;
      attempt.phase = "checking";
      syncReceipts(n => n + 1);
      try {
        const receipt = await studioWorkflowApi.runWorkflow(auth, projectId, { ...attempt.request, receiptOnly: true });
        if (!book.active || auth.snapshot().epoch !== book.authEpoch) return;
        if (!receipt?.runId) throw pendingRunError();
        book.attempts.delete(key);
        // A receipt describes acceptance, not current progress. Never regress a
        // completed take to 'queued' based on an old acknowledgement.
        refreshRun();
        return true;
      } catch (err) {
        if (!book.active || auth.snapshot().epoch !== book.authEpoch || err instanceof AuthEpochStaleError) return;
        if (err instanceof StudioApiError && err.status === 404 && err.code === "STUDIO_RECEIPT_MISSING") {
          attempt.phase = "missing";
          return false;
        }
        attempt.phase = "unknown";
        throw err;
      } finally {
        if (book.active && auth.snapshot().epoch === book.authEpoch) syncReceipts(n => n + 1);
      }
    },
  } : null;

  const runNodes = useCallback(
    async (mode: "single" | "downstream" | "dirty", nodeIds?: string[], restrictToNodeIds = false,
      expectedRevisionId?: string | null) => {
      const current = () => book.active && auth.snapshot().epoch === book.authEpoch;
      if (!current()) throw new AuthEpochStaleError();
      const scope = {
        mode,
        ...(restrictToNodeIds ? { restrictToNodeIds: true } : {}),
        ...(nodeIds?.length === 1 ? { nodeId: nodeIds[0] } : {}),
        ...(nodeIds?.length ? { nodeIds: [...nodeIds] } : {}),
        ...(expectedRevisionId !== undefined ? { expectedRevisionId } : {}),
      };
      const key = JSON.stringify(scope);
      const prior = book.attempts.get(key);
      if (prior?.phase === "sending") {
        throw new StudioApiError(409, "STUDIO_WORKFLOW_ACTIVE", "同一操作正在提交，请稍候。");
      }
      if (prior && prior.phase !== "missing") {
        prior.hidden = false;
        syncReceipts(n => n + 1);
        throw pendingRunError();
      }
      const attempt: RunAttempt = prior ?? {
        request: { ...scope, operationId: createWorkflowNodeId() },
        phase: "sending",
        label: nodeIds?.length === 1
          ? nodesRef.current.find(n => n.id === nodeIds[0])?.label || "单次运行"
          : "批量运行",
      };
      attempt.phase = "sending";
      book.attempts.set(key, attempt);
      if (prior) syncReceipts(n => n + 1);
      let res: Awaited<ReturnType<typeof studioWorkflowApi.runWorkflow>>;
      try {
        res = await studioWorkflowApi.runWorkflow(auth, projectId, attempt.request);
        if (!current()) throw new AuthEpochStaleError();
        // studioRequest may return an empty object for a broken 2xx POST body.
        if (!res?.runId) throw new TypeError("missing run receipt");
      } catch (err) {
        if (!current()) throw new AuthEpochStaleError();
        if (missingRunResponse(err)) {
          attempt.phase = "unknown";
          attempt.hidden = false;
          syncReceipts(n => n + 1);
          refreshRun();
          throw pendingRunError();
        }
        book.attempts.delete(key);
        throw err;
      }
      book.attempts.delete(key);
      if (!prior) {
        const queued = new Set([...(res.queuedNodeIds ?? []), ...(res.waitingNodeIds ?? [])]);
        const ready = new Set(res.immediateNodeIds ?? []);
        if (queued.size || ready.size) {
          const nextNodes = nodesRef.current.map(n => {
            if (ready.has(n.id)) return { ...n, status: "succeeded" as const, stale: false, progress: 100, lastError: null };
            if (!queued.has(n.id) || n.status === "running") return n;
            return { ...n, status: "queued" as const, lastError: null, progress: 0, progressLabel: "" };
          });
          nodesRef.current = nextNodes;
          setNodes(nextNodes);
          onWorkflowSync?.({ nodes: nextNodes });
        }
      }
      refreshRun();
      return { ...res, reconciled: !!prior };
    },
    [auth, projectId, book, refreshRun, onWorkflowSync],
  );

  const selectTake = useCallback(
    async (nodeId: string, takeId: string) => {
      const res = await studioWorkflowApi.selectNodeTake(auth, projectId, nodeId, takeId);
      const nextNodes = nodesRef.current.map((n) =>
        n.id === nodeId
          ? res.node
          : res.staleNodeIds.includes(n.id) && n.status === "succeeded"
            ? { ...n, stale: true }
            : n,
      );
      setNodes(nextNodes);
      onWorkflowSync?.({ nodes: nextNodes });
      onProjectRefresh?.();
      return res;
    },
    [auth, projectId, onProjectRefresh, onWorkflowSync],
  );

  const applyTemplate = useCallback(
    async (templateId: string, replace = true) => {
      const res = await studioWorkflowApi.applyTemplate(auth, projectId, templateId, replace);
      setNodes(res.nodes);
      setEdges(res.edges);
      onWorkflowSync?.({ nodes: res.nodes, edges: res.edges });
      return res;
    },
    [auth, projectId, onWorkflowSync],
  );

  const saveTemplate = useCallback(
    async (name: string, description?: string) => {
      const res = await studioWorkflowApi.saveTemplate(auth, {
        name,
        description,
        projectId,
      });
      setTemplates((prev) => ({ ...prev, mine: [res.template, ...prev.mine] }));
      return res.template;
    },
    [auth, projectId],
  );

  const deleteTemplate = useCallback(
    async (templateId: string) => {
      await studioWorkflowApi.deleteTemplate(auth, templateId);
      setTemplates((prev) => ({
        ...prev,
        mine: prev.mine.filter((t) => t.id !== templateId),
      }));
    },
    [auth],
  );

  const sendDirectorStream = useCallback(
    async (input: {
      text: string;
      selectedNodeIds?: string[];
      references?: DirectorReference[];
      autoExecute?: boolean;
    }) => {
      if (streamingRef.current) return;
      streamingRef.current = true;
      const epoch = auth.snapshot().epoch;
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      setDirectorPreview(null);
      setStreaming(true);
      setStreamError("");
      setDirectorFocusNodeIds(input.selectedNodeIds ?? []);

      const nowIso = new Date().toISOString();
      const tempUserId = `temp-user-${Date.now()}`;
      const tempAssistId = `temp-assist-${Date.now()}`;
      let activeAssistantId = tempAssistId;

      setDirectorTurns((prev) => [
        ...prev,
        {
          id: tempUserId,
          projectId,
          role: "user",
          text: input.text,
          references: input.references ?? [],
          steps: [],
          status: "done",
          model: "",
          costCredits: "0",
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        {
          id: tempAssistId,
          projectId,
          role: "assistant",
          text: "",
          references: [],
          steps: [],
          status: "streaming",
          model: "",
          costCredits: "0",
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ]);

      const updateAssistant = (updater: (cur: DirectorTurnRecord) => DirectorTurnRecord) => {
        const id = activeAssistantId;
        setDirectorTurns((prev) =>
          prev.map((t) => (t.id === id ? updater(t) : t)),
        );
      };

      // One model round can contain several patches. Until they each commit or fail,
      // keep every batch visible; local refIds such as "img1" may repeat between tools.
      const batches = new Map<string, DirectorPreview>();
      const handleEvent = (ev: DirectorSseEvent) => {
        if (ev.type === "turn_start") {
          const oldAssist = activeAssistantId;
          activeAssistantId = ev.assistantTurnId;
          setDirectorTurns((prev) =>
            prev.map((t) => {
              if (t.id === tempUserId) return { ...t, id: ev.userTurnId };
              if (t.id === oldAssist) return { ...t, id: ev.assistantTurnId, model: ev.model };
              return t;
            }),
          );
          return;
        }
        if (ev.type === "thinking_delta") {
          updateAssistant((cur) => {
            const last = cur.steps.at(-1);
            const stepId = ev.stepId || (last?.kind === "thinking" && last.status === "running"
              ? last.id : cur.id + ":thinking:" + cur.steps.length);
            const idx = cur.steps.findIndex((s) => s.id === stepId);
            const nextSteps: DirectorStep[] = [...cur.steps];
            if (idx >= 0) {
              const prevStep = nextSteps[idx]!;
              nextSteps[idx] = {
                ...prevStep,
                detail: `${prevStep.detail ?? ""}${ev.delta}`,
              };
            } else {
              nextSteps.push({
                id: stepId,
                textOffset: ev.textOffset,
                kind: "thinking",
                title: "导演思考与构思",
                status: "running",
                detail: ev.delta,
                startedAt: ev.startedAt ?? Date.now(),
              });
            }
            return { ...cur, steps: nextSteps };
          });
          return;
        }
        if (ev.type === "tool_start") {
          if (ev.targetNodeIds?.length) setDirectorFocusNodeIds(ev.targetNodeIds);
          updateAssistant((cur) => ({
            ...cur,
            steps: [
              ...cur.steps.map((s) =>
                s.kind === "thinking" && s.status === "running"
                  ? { ...s, status: "done" as const, finishedAt: Date.now() }
                  : s,
              ),
              {
                id: ev.stepId,
                kind: "tool",
                textOffset: ev.textOffset,
                tool: ev.tool,
                title: ev.title,
                summary: ev.summary,
                targetNodeIds: ev.targetNodeIds,
                status: "running",
                startedAt: ev.startedAt ?? Date.now(),
              },
            ],
          }));
          return;
        }
        if (ev.type === "tool_result") {
          if (ev.targetNodeIds?.length) setDirectorFocusNodeIds(ev.targetNodeIds);
          updateAssistant(cur => {
            const index = cur.steps.findIndex(s => s.id === ev.stepId);
            const prior = cur.steps[index];
            const finishedAt = ev.finishedAt ?? Date.now();
            const result: DirectorStep = {
              id: ev.stepId, kind: "tool", tool: ev.tool,
              title: prior?.title ?? ev.title ?? "导演工具",
              textOffset: prior?.textOffset ?? ev.textOffset,
              startedAt: prior?.startedAt ?? finishedAt - (ev.durationMs ?? 0),
              finishedAt,
              status: ev.status ?? (ev.ok ? "done" : "failed"),
              summary: ev.summary, detail: ev.error ?? ev.detail,
              durationMs: ev.durationMs,
              targetNodeIds: ev.targetNodeIds ?? prior?.targetNodeIds,
            };
            const steps = [...cur.steps];
            steps[index < 0 ? steps.length : index] = result;
            return { ...cur, steps };
          });
          return;
        }
        if (ev.type === "graph_preview") {
          const batch = batches.get(ev.previewId);
          const scoped = (name: string) => ev.previewId + ":" + name;
          if (ev.stage === "begin") {
            if (!batch) batches.set(ev.previewId, { previewId: ev.previewId, nodes: [], edges: [] });
          } else if (!batch) return;
          else if (ev.stage === "end") batches.delete(ev.previewId);
          else if (ev.stage === "edge") {
            batch.edges.push({ sourceRef: scoped(ev.edge.sourceRef), targetRef: scoped(ev.edge.targetRef) });
          } else if (ev.stage === "node" && WORKFLOW_NODE_SPECS[ev.node.kind]) {
            const id = scoped(ev.node.id);
            if (batch.nodes.some(n => n.id === id)) return;
            batch.nodes.push({ ...ev.node, id, refId: ev.node.refId ? scoped(ev.node.refId) : undefined });
          }
          const pending = [...batches.values()];
          setDirectorPreview(pending.length ? {
            previewId: activeAssistantId,
            nodes: pending.flatMap(p => p.nodes),
            edges: pending.flatMap(p => p.edges),
          } : null);
          return;
        }
        if (ev.type === "graph_updated") {
          setNodes(ev.nodes);
          setEdges(ev.edges);
          if (ev.focusNodeIds?.length) setDirectorFocusNodeIds(ev.focusNodeIds);
          if (ev.timeline) setTimeline(ev.timeline);
          onWorkflowSync?.({ nodes: ev.nodes, edges: ev.edges, ...(ev.timeline ? { timeline: ev.timeline } : {}) });
          return;
        }
        if (ev.type === "text_delta") {
          updateAssistant((cur) => ({
            ...cur,
            text: cur.text + ev.delta,
            steps: cur.steps.map((s) =>
              s.kind === "thinking" && s.status === "running"
                ? { ...s, status: "done" as const, finishedAt: Date.now() }
                : s,
            ),
          }));
          return;
        }
        if (ev.type === "turn_done") {
          setDirectorPreview(null);
          updateAssistant((cur) => ({
            ...cur,
            status: ev.status,
            text: ev.text || cur.text || (ev.status === "failed" ? userFacingError(ev.error, "") : ""),
            steps: ev.steps.length > 0 ? ev.steps : cur.steps,
            costCredits: ev.costCredits ?? cur.costCredits,
            updatedAt: new Date().toISOString(),
          }));
          setDirectorFocusNodeIds([]);
          onProjectRefresh?.();
        }
      };

      let receivedTurnDone = false;
      try {
        await studioWorkflowApi.streamDirector(
          auth,
          projectId,
          input,
          (ev) => {
            if (receivedTurnDone || ac.signal.aborted || abortRef.current !== ac || auth.snapshot().epoch !== epoch) return;
            if (ev.type === "turn_done") receivedTurnDone = true;
            handleEvent(ev);
          },
          ac.signal,
        );
        if (!receivedTurnDone) {
          if (ac.signal.aborted) throw new DOMException("已停止", "AbortError");
          throw new Error("导演连接中断，请核对画布后再试。");
        }
      } catch (err) {
        if (receivedTurnDone || abortRef.current !== ac || auth.snapshot().epoch !== epoch) return;
        if (!ac.signal.aborted) {
          const msg = err instanceof DOMException && err.name === "TimeoutError"
            ? "导演连接长时间没有响应，正在核对画布状态。"
            : err instanceof StudioApiError ? studioErrorText(err) : userFacingError(err, "导演连接中断，请核对画布后再试。");
          setStreamError(msg);
          updateAssistant((cur) => ({
            ...cur,
            status: "failed",
            text: cur.text || `导演响应失败：${msg}`,
          }));
        } else {
          updateAssistant((cur) => ({ ...cur, status: "canceled" }));
        }
        throw err;
      } finally {
        if (abortRef.current === ac) {
          streamingRef.current = false;
          setStreaming(false);
          setDirectorPreview(null);
          setDirectorFocusNodeIds([]);
          abortRef.current = null;
          if (managedByProject && onProjectRefresh) {
            if (!receivedTurnDone) onProjectRefresh();
          } else {
            void loadGraph();
          }
        }
      }
    },
    [auth, projectId, managedByProject, loadGraph, onProjectRefresh, onWorkflowSync],
  );

  const stopDirectorStream = useCallback(() => {
    setDirectorPreview(null);
    abortRef.current?.abort();
  }, []);

  return {
    loading,
    error,
    nodes,
    edges,
    timeline,
    directorTurns,
    templates,
    streaming,
    streamError,
    directorFocusNodeIds,
    directorPreview,
    refresh,
    patchGraph,
    runNodes,
    runNotice,
    selectTake,
    applyTemplate,
    saveTemplate,
    deleteTemplate,
    sendDirectorStream,
    stopDirectorStream,
  };
}

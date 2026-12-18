// OCV5-1378 React hook managing the live Media Studio DAG workflow graph, reusable templates,
// timeline cut state, WebSocket push reloads, and real-time Director SSE streaming.
// Hydrates directly from `initialView.workflow` when provided to avoid duplicate mount requests.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AuthEpochStaleError } from "../lib/api";
import { onStudioPush } from "../lib/studio/push";
import { studioWorkflowApi } from "../lib/studio/workflowApi";
import type { StudioProjectView } from "../lib/studio/types";
import type {
  DirectorReference,
  DirectorSseEvent,
  DirectorStep,
  DirectorTurnRecord,
  WorkflowEdge,
  WorkflowGraphPatch,
  WorkflowNode,
  WorkflowTemplate,
  WorkflowTimeline,
} from "../lib/studio/workflowTypes";
import type { AuthSession } from "../lib/types";

const EMPTY_TIMELINE: WorkflowTimeline = {
  clips: [],
  audioTracks: [],
  subtitles: "burn",
  resolution: "1080p",
};

export const WORKFLOW_POLL_MS = 2500;

export function useStudioWorkflow(
  auth: AuthSession,
  projectId: string,
  initialView?: StudioProjectView,
  onProjectRefresh?: () => void,
) {
  const initialWorkflow = initialView?.workflow;
  const initialTemplates = initialView?.workflowTemplates;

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
  const [streamError, setStreamError] = useState<string>("");

  const seq = useRef(0);
  const inFlight = useRef(0);
  const queuedRefresh = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const streamingRef = useRef(false);
  streamingRef.current = streaming;

  // Keep synchronized when the aggregate project view refreshes from the server.
  useEffect(() => {
    if (!initialWorkflow) return;
    setNodes(initialWorkflow.nodes);
    setEdges(initialWorkflow.edges);
    setTimeline(initialWorkflow.timeline);
    if (!streamingRef.current) setDirectorTurns(initialWorkflow.directorTurns);
    setLoading(false);
  }, [initialWorkflow]);

  useEffect(() => {
    if (initialTemplates) setTemplates(initialTemplates);
  }, [initialTemplates]);

  const loadGraph = useCallback(async () => {
    const mine = ++seq.current;
    inFlight.current += 1;
    try {
      const data = await studioWorkflowApi.getWorkflow(auth, projectId);
      if (mine !== seq.current) return;
      setNodes(data.nodes);
      setEdges(data.edges);
      setTimeline(data.timeline);
      if (!streamingRef.current) setDirectorTurns(data.directorTurns);
      setError("");
      setLoading(false);
    } catch (err) {
      if (mine !== seq.current || err instanceof AuthEpochStaleError) return;
      setError(err instanceof Error ? err.message : "加载工作流失败");
      setLoading(false);
    } finally {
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
    if (!initialWorkflow) {
      setLoading(true);
      void loadGraph();
    }
    if (!initialTemplates) void loadTemplates();
    return () => {
      ++seq.current;
      abortRef.current?.abort();
    };
    // Run only when projectId or auth identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth, projectId]);

  useEffect(
    () =>
      onStudioPush((d) => {
        if (d.projectId === null || d.projectId === projectId) refresh();
      }),
    [projectId, refresh],
  );

  const hasRunningNode = useMemo(
    () => nodes.some((n) => n.status === "queued" || n.status === "running"),
    [nodes],
  );

  useEffect(() => {
    if (!hasRunningNode) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, WORKFLOW_POLL_MS);
    return () => window.clearInterval(id);
  }, [hasRunningNode, refresh]);

  const patchGraph = useCallback(
    async (patch: WorkflowGraphPatch) => {
      const res = await studioWorkflowApi.patchWorkflow(auth, projectId, patch);
      setNodes(res.nodes);
      setEdges(res.edges);
      setTimeline(res.timeline);
      onProjectRefresh?.();
      return res;
    },
    [auth, projectId, onProjectRefresh],
  );

  const runNodes = useCallback(
    async (mode: "single" | "downstream" | "dirty", nodeIds?: string[]) => {
      const res = await studioWorkflowApi.runWorkflow(auth, projectId, {
        mode,
        ...(nodeIds && nodeIds.length === 1 ? { nodeId: nodeIds[0] } : {}),
        ...(nodeIds && nodeIds.length > 0 ? { nodeIds } : {}),
      });
      refresh();
      onProjectRefresh?.();
      return res;
    },
    [auth, projectId, refresh, onProjectRefresh],
  );

  const selectTake = useCallback(
    async (nodeId: string, takeId: string) => {
      const res = await studioWorkflowApi.selectNodeTake(auth, projectId, nodeId, takeId);
      setNodes((prev) =>
        prev.map((n) =>
          n.id === nodeId
            ? res.node
            : res.staleNodeIds.includes(n.id) && n.status === "succeeded"
              ? { ...n, stale: true }
              : n,
        ),
      );
      onProjectRefresh?.();
      return res;
    },
    [auth, projectId, onProjectRefresh],
  );

  const applyTemplate = useCallback(
    async (templateId: string, replace = true) => {
      const res = await studioWorkflowApi.applyTemplate(auth, projectId, templateId, replace);
      setNodes(res.nodes);
      setEdges(res.edges);
      onProjectRefresh?.();
      return res;
    },
    [auth, projectId, onProjectRefresh],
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
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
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
        setDirectorTurns((prev) =>
          prev.map((t) => (t.id === activeAssistantId ? updater(t) : t)),
        );
      };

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
            const idx = cur.steps.findIndex((s) => s.id === ev.stepId);
            const nextSteps: DirectorStep[] = [...cur.steps];
            if (idx >= 0) {
              const prevStep = nextSteps[idx]!;
              nextSteps[idx] = {
                ...prevStep,
                detail: `${prevStep.detail ?? ""}${ev.delta}`,
              };
            } else {
              nextSteps.push({
                id: ev.stepId,
                kind: "thinking",
                title: "导演思考与构思",
                status: "running",
                detail: ev.delta,
                startedAt: Date.now(),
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
                tool: ev.tool,
                title: ev.title,
                summary: ev.summary,
                targetNodeIds: ev.targetNodeIds,
                status: "running",
                startedAt: Date.now(),
              },
            ],
          }));
          return;
        }
        if (ev.type === "tool_result") {
          if (ev.targetNodeIds?.length) setDirectorFocusNodeIds(ev.targetNodeIds);
          updateAssistant((cur) => ({
            ...cur,
            steps: cur.steps.map((s) =>
              s.id === ev.stepId
                ? {
                    ...s,
                    status: ev.ok ? "done" : "failed",
                    summary: ev.summary,
                    detail: ev.error ?? s.detail,
                    durationMs: ev.durationMs,
                    targetNodeIds: ev.targetNodeIds ?? s.targetNodeIds,
                    finishedAt: Date.now(),
                  }
                : s,
            ),
          }));
          return;
        }
        if (ev.type === "graph_updated") {
          setNodes(ev.nodes);
          setEdges(ev.edges);
          onProjectRefresh?.();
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
          updateAssistant((cur) => ({
            ...cur,
            status: ev.status,
            text: ev.text || cur.text,
            steps: ev.steps.length > 0 ? ev.steps : cur.steps,
            costCredits: ev.costCredits ?? cur.costCredits,
            updatedAt: new Date().toISOString(),
          }));
          setDirectorFocusNodeIds([]);
          onProjectRefresh?.();
        }
      };

      try {
        await studioWorkflowApi.streamDirector(auth, projectId, input, handleEvent, ac.signal);
      } catch (err) {
        if (!ac.signal.aborted) {
          const msg = err instanceof Error ? err.message : "导演连接中断";
          setStreamError(msg);
          updateAssistant((cur) => ({
            ...cur,
            status: "failed",
            text: cur.text || `导演响应失败：${msg}`,
          }));
        } else {
          updateAssistant((cur) => ({ ...cur, status: "canceled" }));
        }
      } finally {
        setStreaming(false);
        setDirectorFocusNodeIds([]);
        if (abortRef.current === ac) abortRef.current = null;
        void loadGraph();
      }
    },
    [auth, projectId, loadGraph, onProjectRefresh],
  );

  const stopDirectorStream = useCallback(() => {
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
    refresh,
    patchGraph,
    runNodes,
    selectTake,
    applyTemplate,
    saveTemplate,
    deleteTemplate,
    sendDirectorStream,
    stopDirectorStream,
  };
}

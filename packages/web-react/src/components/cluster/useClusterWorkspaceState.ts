import {
  CLUSTER_HUB_NODE_ID,
  type AssistantClusterMutateResponse,
  type AssistantClusterSnapshot,
  type ClusterLiveEvent,
  type ClusterNode,
  type ClusterTemplate,
  type CreateClusterNodeRequest,
  type PatchClusterEdgeRequest,
  type PatchClusterNodeRequest,
} from "@openclaude/protocol/browser";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  createClusterEdge,
  createClusterNode,
  deleteClusterEdge,
  deleteClusterNode,
  fetchClusterSnapshot,
  patchClusterEdge,
  patchClusterNode,
  relayoutCluster,
  resolveClusterConfirmation,
  seedStarterCluster,
  sendClusterCommand,
  steerClusterNode,
  testClusterEdge,
  wakeClusterNode,
} from "../../lib/assistantClusterApi";
import { onAssistantInflightPush } from "../../lib/assistantPush";
import type { AuthSession } from "../../lib/types";
import type { ClusterToastState } from "./ClusterCommandDock";
import type { ClusterEdgeCanvasHandle } from "./ClusterEdgeCanvas";
import type { Point } from "./clusterGeometry";

const WS_REFRESH_DEBOUNCE_MS = 180;

type ShowToastFn = (
  message: string,
  tone?: ClusterToastState["tone"],
  undoBlueprint?: CreateClusterNodeRequest,
) => void;
type RunMutationFn = (
  task: () => Promise<AssistantClusterMutateResponse>,
  options?: { refit?: boolean; successMessage?: string },
) => Promise<AssistantClusterMutateResponse | null>;

function extractErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
    const msg = err.message.trim();
    if (msg) return msg;
  }
  return fallback;
}

function buildNodeUndoBlueprint(target: ClusterNode): CreateClusterNodeRequest {
  return {
    name: target.name,
    role: target.role,
    icon: target.icon,
    targetAgentId: target.targetAgentId,
    modelTier: target.modelTier,
    duty: target.duty,
    x: target.x,
    y: target.y,
    scheduleMode: target.scheduleMode,
    intervalHours: target.intervalHours,
    maxWakesPerDay: target.maxWakesPerDay,
  };
}

function emitFreshEdgeFireParticles(
  events: readonly ClusterLiveEvent[],
  seen: Set<string>,
  initialized: boolean,
  canvas: ClusterEdgeCanvasHandle | null,
): Set<string> {
  if (!initialized) {
    for (const ev of events) seen.add(ev.id);
    return seen;
  }
  for (const ev of events) {
    if (seen.has(ev.id)) continue;
    seen.add(ev.id);
    if (ev.kind === "edge_fire" && ev.fromNodeId && ev.toNodeId) {
      canvas?.spawnParticle({
        fromNodeId: ev.fromNodeId,
        toNodeId: ev.toNodeId,
        edgeId: ev.edgeId,
        label: ev.label,
        tone: ev.tone,
      });
    }
  }
  return seen.size > 200 ? new Set(events.map((e) => e.id)) : seen;
}

function useClusterFeedback() {
  const [toast, setToast] = useState<ClusterToastState | null>(null);
  const [hubReplyBubble, setHubReplyBubble] = useState<string | null>(null);
  const toastRef = useRef<ClusterToastState | null>(null);
  toastRef.current = toast;
  const toastTimerRef = useRef<number | null>(null);
  const bubbleTimerRef = useRef<number | null>(null);
  const nextToastIdRef = useRef(1);

  const showToast: ShowToastFn = useCallback((message, tone, undoBlueprint) => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    setToast({ id: nextToastIdRef.current++, tone: tone ?? "info", message, undoBlueprint });
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, undoBlueprint ? 7000 : 4200);
  }, []);

  const flashHubBubble = useCallback((text: string) => {
    if (bubbleTimerRef.current !== null) window.clearTimeout(bubbleTimerRef.current);
    setHubReplyBubble(text);
    bubbleTimerRef.current = window.setTimeout(() => {
      setHubReplyBubble(null);
      bubbleTimerRef.current = null;
    }, 7000);
  }, []);

  const dismissToast = useCallback(() => setToast(null), []);

  useEffect(
    () => () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      if (bubbleTimerRef.current !== null) window.clearTimeout(bubbleTimerRef.current);
    },
    [],
  );

  return { toast, toastRef, dismissToast, showToast, hubReplyBubble, flashHubBubble };
}

function useClusterPushAndVisibility(
  auth: AuthSession | null,
  refreshSnapshot: (showNotice?: boolean) => Promise<void>,
) {
  const wsDebounceTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!auth) return;
    const scheduleDebouncedRefresh = () => {
      if (wsDebounceTimerRef.current !== null) window.clearTimeout(wsDebounceTimerRef.current);
      wsDebounceTimerRef.current = window.setTimeout(() => {
        wsDebounceTimerRef.current = null;
        void refreshSnapshot(false);
      }, WS_REFRESH_DEBOUNCE_MS);
    };

    const unsubscribe = onAssistantInflightPush((detail) => {
      const f = detail.frame;
      if (
        f === null ||
        f.reason === "cluster" ||
        f.reason === "confirmation" ||
        f.reason === "worker_terminal"
      ) {
        scheduleDebouncedRefresh();
      }
    });
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        void refreshSnapshot(false);
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      unsubscribe();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (wsDebounceTimerRef.current !== null) {
        window.clearTimeout(wsDebounceTimerRef.current);
        wsDebounceTimerRef.current = null;
      }
    };
  }, [auth, refreshSnapshot]);
}

function useClusterMutationRunner(
  applySnapshot: (next: AssistantClusterSnapshot, opts?: { refit?: boolean }) => boolean,
  flashHubBubble: (text: string) => void,
  showToast: ShowToastFn,
) {
  const [busyAction, setBusyAction] = useState(false);

  const runMutation: RunMutationFn = useCallback(
    async (task, options) => {
      setBusyAction(true);
      try {
        const res = await task();
        if (res?.snapshot) applySnapshot(res.snapshot, { refit: options?.refit });
        if (res?.reply) flashHubBubble(res.reply);
        if (options?.successMessage) showToast(options.successMessage, "success");
        return res;
      } catch (err) {
        showToast(extractErrorMessage(err, "操作失败，请稍后重试"), "error");
        return null;
      } finally {
        setBusyAction(false);
      }
    },
    [applySnapshot, flashHubBubble, showToast],
  );

  return { busyAction, runMutation };
}

function useClusterSnapshotSync(params: {
  auth: AuthSession | null;
  canvasRef: RefObject<ClusterEdgeCanvasHandle | null>;
  onSnapshotApplied: (snapshot: AssistantClusterSnapshot, refit: boolean) => void;
  showToast: ShowToastFn;
  flashHubBubble: (text: string) => void;
}) {
  const { auth, canvasRef, onSnapshotApplied, showToast, flashHubBubble } = params;
  const [snapshot, setSnapshot] = useState<AssistantClusterSnapshot | null>(null);
  const [loading, setLoading] = useState<boolean>(Boolean(auth));
  const [error, setError] = useState<string | null>(null);

  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const seenEventsRef = useRef<Set<string>>(new Set());
  const eventsInitRef = useRef(false);
  const initialFitRef = useRef(false);
  const latestRevisionRef = useRef(-1);
  const inFlightRef = useRef(false);
  const pendingRefreshRef = useRef(false);

  const applySnapshot = useCallback(
    (next: AssistantClusterSnapshot, opts?: { refit?: boolean }): boolean => {
      if (next.revision < latestRevisionRef.current) return false;
      latestRevisionRef.current = next.revision;
      setSnapshot(next);
      setError(null);
      seenEventsRef.current = emitFreshEdgeFireParticles(
        next.recentEvents,
        seenEventsRef.current,
        eventsInitRef.current,
        canvasRef.current,
      );
      eventsInitRef.current = true;
      const shouldFit = Boolean(opts?.refit || !initialFitRef.current);
      initialFitRef.current = true;
      onSnapshotApplied(next, shouldFit);
      return true;
    },
    [canvasRef, onSnapshotApplied],
  );

  const refreshSnapshot = useCallback(
    async (showNotice = false) => {
      if (!auth) return;
      if (inFlightRef.current) {
        pendingRefreshRef.current = true;
        return;
      }
      inFlightRef.current = true;
      try {
        applySnapshot(await fetchClusterSnapshot(auth));
        if (showNotice) showToast("集群状态已同步", "info");
      } catch (err) {
        const msg = extractErrorMessage(err, "加载常驻集群失败");
        setError(msg);
        if (showNotice) showToast(msg, "error");
      } finally {
        inFlightRef.current = false;
        setLoading(false);
        if (pendingRefreshRef.current) {
          pendingRefreshRef.current = false;
          void refreshSnapshot(false);
        }
      }
    },
    [applySnapshot, auth, showToast],
  );

  useEffect(() => {
    latestRevisionRef.current = -1;
    pendingRefreshRef.current = false;
    if (!auth) {
      setSnapshot(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    eventsInitRef.current = false;
    initialFitRef.current = false;
    seenEventsRef.current.clear();
    void refreshSnapshot(false);
  }, [auth, refreshSnapshot]);

  useClusterPushAndVisibility(auth, refreshSnapshot);
  const { busyAction, runMutation } = useClusterMutationRunner(
    applySnapshot,
    flashHubBubble,
    showToast,
  );

  return { snapshot, snapshotRef, loading, error, busyAction, applySnapshot, refreshSnapshot, runMutation };
}

function useNodePositionCommit(params: {
  auth: AuthSession | null;
  applySnapshot: (next: AssistantClusterSnapshot, opts?: { refit?: boolean }) => boolean;
  showToast: ShowToastFn;
  onPositionCommitResult?: (nodeId: string, ok: boolean) => void;
}) {
  const { auth, applySnapshot, showToast, onPositionCommitResult } = params;
  const posTimersRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    const timers = posTimersRef.current;
    return () => {
      for (const t of timers.values()) window.clearTimeout(t);
    };
  }, []);

  return useCallback(
    (nodeId: string, pos: Point) => {
      if (!auth) return;
      const prev = posTimersRef.current.get(nodeId);
      if (prev !== undefined) window.clearTimeout(prev);
      const timer = window.setTimeout(() => {
        posTimersRef.current.delete(nodeId);
        void patchClusterNode(auth, nodeId, { x: Math.round(pos.x), y: Math.round(pos.y) })
          .then((res) => {
            onPositionCommitResult?.(nodeId, true);
            if (res?.snapshot) applySnapshot(res.snapshot);
          })
          .catch((err) => {
            onPositionCommitResult?.(nodeId, false);
            showToast(extractErrorMessage(err, "节点位置保存失败"), "error");
          });
      }, 160);
      posTimersRef.current.set(nodeId, timer);
    },
    [applySnapshot, auth, onPositionCommitResult, showToast],
  );
}

function useNodeBasicOps(params: {
  auth: AuthSession | null;
  applySnapshot: (next: AssistantClusterSnapshot, opts?: { refit?: boolean }) => boolean;
  refreshSnapshot: (showNotice?: boolean) => Promise<void>;
  runMutation: RunMutationFn;
  showToast: ShowToastFn;
  onPositionCommitResult?: (nodeId: string, ok: boolean) => void;
  onBeforeRelayout?: () => void;
}) {
  const { auth, applySnapshot, refreshSnapshot, runMutation, showToast, onPositionCommitResult, onBeforeRelayout } =
    params;
  const commitNodePosition = useNodePositionCommit({
    auth,
    applySnapshot,
    showToast,
    onPositionCommitResult,
  });

  const handleSeedStarter = useCallback(async () => {
    if (auth) {
      await runMutation(() => seedStarterCluster(auth), {
        refit: true,
        successMessage: "已导入推荐 5 节点常驻集群（全部零消耗休眠待命）",
      });
    }
  }, [auth, runMutation]);

  const handleRelayoutCluster = useCallback(async () => {
    if (!auth) return;
    onBeforeRelayout?.();
    await runMutation(() => relayoutCluster(auth), {
      refit: true,
      successMessage: "已一键整理推荐排版",
    });
  }, [auth, onBeforeRelayout, runMutation]);

  const handlePatchNode = useCallback(
    async (nodeId: string, patch: PatchClusterNodeRequest, successMessage?: string) => {
      if (auth) {
        await runMutation(() => patchClusterNode(auth, nodeId, patch), {
          successMessage: successMessage ?? "节点设置已保存",
        });
      }
    },
    [auth, runMutation],
  );

  const handleWakeNode = useCallback(
    async (nodeId: string) => {
      if (!auth) return;
      const res = await runMutation(() => wakeClusterNode(auth, nodeId, { reason: "manual_wake" }));
      if (!res) return;
      if (res.approvalPending) {
        showToast("唤醒触发了高危/受限护栏，已挂起等待你拍板", "warning");
        void refreshSnapshot(false);
      } else {
        showToast("已发送唤醒指令", "success");
      }
    },
    [auth, refreshSnapshot, runMutation, showToast],
  );

  const handleSteerNode = useCallback(
    async (nodeId: string, message: string) => {
      if (auth) {
        await runMutation(() => steerClusterNode(auth, nodeId, { message }), {
          successMessage: "纠偏指令已写入节点记忆",
        });
      }
    },
    [auth, runMutation],
  );

  return {
    commitNodePosition,
    handleSeedStarter,
    handleRelayoutCluster,
    handlePatchNode,
    handleWakeNode,
    handleSteerNode,
  };
}

function useNodeDeleteAndApprovalOps(params: {
  auth: AuthSession | null;
  snapshotRef: RefObject<AssistantClusterSnapshot | null>;
  refreshSnapshot: (showNotice?: boolean) => Promise<void>;
  runMutation: RunMutationFn;
  toastRef: RefObject<ClusterToastState | null>;
  dismissToast: () => void;
  showToast: ShowToastFn;
  setSelectedNodeId: Dispatch<SetStateAction<string | null>>;
}) {
  const { auth, snapshotRef, refreshSnapshot, runMutation, toastRef, dismissToast, showToast, setSelectedNodeId } =
    params;
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null);

  const handleDeleteNode = useCallback(
    async (nodeId: string) => {
      if (!auth) return;
      const target = snapshotRef.current?.nodes.find((n) => n.id === nodeId);
      if (!target || target.isHub) return;
      const res = await runMutation(() => deleteClusterNode(auth, nodeId));
      if (res) {
        setSelectedNodeId((prev) => (prev === nodeId ? null : prev));
        showToast(`已删除节点「${target.name}」`, "warning", buildNodeUndoBlueprint(target));
      }
    },
    [auth, runMutation, setSelectedNodeId, showToast, snapshotRef],
  );

  const handleUndoDelete = useCallback(async () => {
    const bp = toastRef.current?.undoBlueprint;
    if (!auth || !bp) return;
    dismissToast();
    await runMutation(() => createClusterNode(auth, bp), { successMessage: `已重建恢复「${bp.name}」` });
  }, [auth, dismissToast, runMutation, toastRef]);

  const handleResolveApproval = useCallback(
    async (confirmationId: string, action: "confirm" | "cancel") => {
      if (!auth) return;
      setBusyApprovalId(confirmationId);
      try {
        await resolveClusterConfirmation(auth, confirmationId, action);
        showToast(action === "confirm" ? "已批准放行" : "已驳回该请求", "success");
        await refreshSnapshot(false);
      } catch (err) {
        showToast(extractErrorMessage(err, "审批处理失败"), "error");
      } finally {
        setBusyApprovalId(null);
      }
    },
    [auth, refreshSnapshot, showToast],
  );

  return { busyApprovalId, handleDeleteNode, handleUndoDelete, handleResolveApproval };
}

function useClusterEdgeOps(params: {
  auth: AuthSession | null;
  snapshotRef: RefObject<AssistantClusterSnapshot | null>;
  canvasRef: RefObject<ClusterEdgeCanvasHandle | null>;
  runMutation: RunMutationFn;
  showToast: ShowToastFn;
  setSelectedNodeId: Dispatch<SetStateAction<string | null>>;
  setSelectedEdgeId: Dispatch<SetStateAction<string | null>>;
}) {
  const { auth, snapshotRef, canvasRef, runMutation, showToast, setSelectedNodeId, setSelectedEdgeId } = params;

  const handleCreateEdge = useCallback(
    async (fromNodeId: string, toNodeId: string) => {
      if (!auth || fromNodeId === toNodeId) return;
      const res = await runMutation(() => createClusterEdge(auth, { fromNodeId, toNodeId }));
      if (!res) return;
      showToast(
        res.cycleDetected
          ? `检测到回环连线，已自动启用 ${res.clampedMaxHops ?? 2} 跳防死循环熔断与冷却保护`
          : "已建立协作连线",
        res.cycleDetected ? "warning" : "success",
      );
      if (res.createdEdgeId) {
        setSelectedEdgeId(res.createdEdgeId);
        setSelectedNodeId(null);
      }
    },
    [auth, runMutation, setSelectedEdgeId, setSelectedNodeId, showToast],
  );

  const handlePatchEdge = useCallback(
    async (edgeId: string, patch: PatchClusterEdgeRequest) => {
      if (!auth) return;
      await runMutation(() => patchClusterEdge(auth, edgeId, patch), {
        successMessage: "连线设置已保存",
      });
    },
    [auth, runMutation],
  );

  const handleTestEdge = useCallback(
    async (edgeId: string) => {
      if (!auth) return;
      const edge = snapshotRef.current?.edges.find((e) => e.id === edgeId);
      if (edge) {
        canvasRef.current?.spawnParticle({
          fromNodeId: edge.fromNodeId,
          toNodeId: edge.toNodeId,
          edgeId: edge.id,
          label: edge.label || "测试交接",
          tone: "accent",
        });
      }
      await runMutation(() => testClusterEdge(auth, edgeId), { successMessage: "已发送测试交接信号" });
    },
    [auth, canvasRef, runMutation, snapshotRef],
  );

  const handleDeleteEdge = useCallback(
    async (edgeId: string) => {
      if (!auth) return;
      const res = await runMutation(() => deleteClusterEdge(auth, edgeId), {
        successMessage: "已断开协作连线",
      });
      if (res) setSelectedEdgeId((prev) => (prev === edgeId ? null : prev));
    },
    [auth, runMutation, setSelectedEdgeId],
  );

  return { handleCreateEdge, handlePatchEdge, handleTestEdge, handleDeleteEdge };
}

function useClusterCreateNodeOps(params: {
  auth: AuthSession | null;
  runMutation: RunMutationFn;
  setSelectedNodeId: Dispatch<SetStateAction<string | null>>;
  setSelectedEdgeId: Dispatch<SetStateAction<string | null>>;
  setCreateModalOpen: Dispatch<SetStateAction<boolean>>;
}) {
  const { auth, runMutation, setSelectedNodeId, setSelectedEdgeId, setCreateModalOpen } = params;

  const handleRecruitTemplate = useCallback(
    async (tpl: ClusterTemplate) => {
      if (!auth) return;
      const res = await runMutation(
        () =>
          createClusterNode(auth, {
            name: tpl.name,
            role: tpl.role,
            icon: tpl.icon,
            targetAgentId: tpl.targetAgentId,
            modelTier: tpl.modelTier,
            duty: tpl.duty,
            scheduleMode: tpl.scheduleMode,
            intervalHours: tpl.intervalHours,
            templateKey: tpl.key,
            connectToNodeId: CLUSTER_HUB_NODE_ID,
            edgeLabel: tpl.defaultEdgeLabel,
          }),
        { successMessage: `已招入「${tpl.name}」` },
      );
      if (res) {
        setCreateModalOpen(false);
        if (res.createdNodeId) {
          setSelectedNodeId(res.createdNodeId);
          setSelectedEdgeId(null);
        }
      }
    },
    [auth, runMutation, setCreateModalOpen, setSelectedEdgeId, setSelectedNodeId],
  );

  const handleCreateCustomNode = useCallback(
    async (req: CreateClusterNodeRequest): Promise<boolean> => {
      if (!auth) return false;
      const res = await runMutation(() => createClusterNode(auth, req), {
        successMessage: `已创建节点「${req.name}」`,
      });
      if (!res) return false;
      setCreateModalOpen(false);
      if (res.createdNodeId) {
        setSelectedNodeId(res.createdNodeId);
        setSelectedEdgeId(null);
      }
      return true;
    },
    [auth, runMutation, setCreateModalOpen, setSelectedEdgeId, setSelectedNodeId],
  );

  return { handleRecruitTemplate, handleCreateCustomNode };
}

function useClusterDemoAndCommandOps(params: {
  auth: AuthSession | null;
  snapshotRef: RefObject<AssistantClusterSnapshot | null>;
  canvasRef: RefObject<ClusterEdgeCanvasHandle | null>;
  applySnapshot: (next: AssistantClusterSnapshot, opts?: { refit?: boolean }) => boolean;
  showToast: ShowToastFn;
  flashHubBubble: (text: string) => void;
}) {
  const { auth, snapshotRef, canvasRef, applySnapshot, showToast, flashHubBubble } = params;
  const [commandBusy, setCommandBusy] = useState(false);
  const demoTimersRef = useRef<number[]>([]);

  useEffect(
    () => () => {
      for (const t of demoTimersRef.current) window.clearTimeout(t);
    },
    [],
  );

  const playDemoFlow = useCallback(() => {
    for (const t of demoTimersRef.current) window.clearTimeout(t);
    demoTimersRef.current = [];
    const currentEdges = snapshotRef.current?.edges ?? [];
    if (currentEdges.length === 0) {
      showToast("当前暂无协作连线：可先「导入推荐 5 节点集群」或从节点右侧 + 拖线", "info");
      return;
    }
    const tones: readonly ("accent" | "green" | "amber")[] = ["accent", "green", "accent", "amber"];
    currentEdges.forEach((edge, idx) => {
      demoTimersRef.current.push(
        window.setTimeout(() => {
          canvasRef.current?.spawnParticle({
            fromNodeId: edge.fromNodeId,
            toNodeId: edge.toNodeId,
            edgeId: edge.id,
            label: edge.label || "协同交接",
            tone: tones[idx % tones.length],
            durationMs: 1150,
          });
        }, idx * 320),
      );
    });
    flashHubBubble("正在演示协作流光（纯本地 0 Token）");
    showToast("演示流光播放中（纯本地 0 Token）", "info");
  }, [canvasRef, flashHubBubble, showToast, snapshotRef]);

  const submitCommand = useCallback(
    async (rawText: string): Promise<boolean> => {
      const text = rawText.trim();
      if (!auth || !text || commandBusy) return false;
      setCommandBusy(true);
      try {
        const res = await sendClusterCommand(auth, { text });
        if (res.snapshot) applySnapshot(res.snapshot, { refit: Boolean(res.createdNodeId) });
        if (res.reply) {
          flashHubBubble(res.reply);
          showToast(res.reply, "success");
        } else {
          showToast("指令已执行", "success");
        }
        return true;
      } catch (err) {
        showToast(extractErrorMessage(err, "指令执行失败"), "error");
        return false;
      } finally {
        setCommandBusy(false);
      }
    },
    [applySnapshot, auth, commandBusy, flashHubBubble, showToast],
  );

  return { commandBusy, playDemoFlow, submitCommand };
}

export interface UseClusterWorkspaceStateParams {
  readonly auth: AuthSession | null;
  readonly canvasRef: RefObject<ClusterEdgeCanvasHandle | null>;
  readonly onSnapshotApplied: (snapshot: AssistantClusterSnapshot, refit: boolean) => void;
  readonly onPositionCommitResult?: (nodeId: string, ok: boolean) => void;
  readonly onBeforeRelayout?: () => void;
}

export function useClusterWorkspaceState({
  auth,
  canvasRef,
  onSnapshotApplied,
  onPositionCommitResult,
  onBeforeRelayout,
}: UseClusterWorkspaceStateParams) {
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [createModalOpen, setCreateModalOpen] = useState(false);

  const feedback = useClusterFeedback();
  const sync = useClusterSnapshotSync({
    auth,
    canvasRef,
    onSnapshotApplied,
    showToast: feedback.showToast,
    flashHubBubble: feedback.flashHubBubble,
  });
  const basicOps = useNodeBasicOps({
    auth,
    applySnapshot: sync.applySnapshot,
    refreshSnapshot: sync.refreshSnapshot,
    runMutation: sync.runMutation,
    showToast: feedback.showToast,
    onPositionCommitResult,
    onBeforeRelayout,
  });
  const delApproveOps = useNodeDeleteAndApprovalOps({
    auth,
    snapshotRef: sync.snapshotRef,
    refreshSnapshot: sync.refreshSnapshot,
    runMutation: sync.runMutation,
    toastRef: feedback.toastRef,
    dismissToast: feedback.dismissToast,
    showToast: feedback.showToast,
    setSelectedNodeId,
  });
  const edgeOps = useClusterEdgeOps({
    auth,
    snapshotRef: sync.snapshotRef,
    canvasRef,
    runMutation: sync.runMutation,
    showToast: feedback.showToast,
    setSelectedNodeId,
    setSelectedEdgeId,
  });
  const createOps = useClusterCreateNodeOps({
    auth,
    runMutation: sync.runMutation,
    setSelectedNodeId,
    setSelectedEdgeId,
    setCreateModalOpen,
  });
  const cmdOps = useClusterDemoAndCommandOps({
    auth,
    snapshotRef: sync.snapshotRef,
    canvasRef,
    applySnapshot: sync.applySnapshot,
    showToast: feedback.showToast,
    flashHubBubble: feedback.flashHubBubble,
  });

  return {
    ...sync,
    ...basicOps,
    ...delApproveOps,
    ...edgeOps,
    ...createOps,
    ...cmdOps,
    selectedNodeId,
    setSelectedNodeId,
    selectedEdgeId,
    setSelectedEdgeId,
    createModalOpen,
    setCreateModalOpen,
    toast: feedback.toast,
    dismissToast: feedback.dismissToast,
    hubReplyBubble: feedback.hubReplyBubble,
  };
}

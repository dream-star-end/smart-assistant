import {
  CLUSTER_HUB_NODE_ID,
  type AssistantClusterMutateResponse,
  type AssistantClusterSnapshot,
  type ClusterLiveEvent,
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
  sendClusterCommand,
  steerClusterNode,
  testClusterEdge,
  wakeClusterNode,
} from "../../lib/assistantClusterApi";
import { useConfirm } from "../ui/ConfirmDialog";
import { onAssistantInflightPush } from "../../lib/assistantPush";
import type { AuthSession } from "../../lib/types";
import type { ClusterToastState } from "./ClusterCommandDock";
import type { ClusterEdgeCanvasHandle } from "./ClusterEdgeCanvas";
import type { Point } from "./clusterGeometry";

const WS_REFRESH_DEBOUNCE_MS = 180;

type ShowToastFn = (
  message: string,
  tone?: ClusterToastState["tone"],
  archiveId?: string,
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

  const showToast: ShowToastFn = useCallback((message, tone, archiveId) => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    setToast({ id: nextToastIdRef.current++, tone: tone ?? "info", message, archiveId });
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, archiveId ? 7000 : 4200);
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
        f.reason === "mark_read" ||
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
      window.addEventListener("online", onVisibilityChange);
    }
    return () => {
      unsubscribe();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
        window.removeEventListener("online", onVisibilityChange);
      }
      if (wsDebounceTimerRef.current !== null) {
        window.clearTimeout(wsDebounceTimerRef.current);
        wsDebounceTimerRef.current = null;
      }
    };
  }, [auth, refreshSnapshot]);
}

function useClusterMutationRunner(
  auth: AuthSession | null,
  applySnapshot: (next: AssistantClusterSnapshot, opts?: { refit?: boolean }) => boolean,
  flashHubBubble: (text: string) => void,
  showToast: ShowToastFn,
) {
  const [busyAction, setBusyAction] = useState(false);
  const owner = useRef(0);
  useEffect(() => {
    setBusyAction(false);
    return () => { owner.current++; };
  },[auth]);

  const runMutation: RunMutationFn = useCallback(
    async (task, options) => {
      const current = owner.current;
      setBusyAction(true);
      try {
        const res = await task();
        if (current !== owner.current) return null;
        if (res?.snapshot) applySnapshot(res.snapshot, { refit: options?.refit });
        if (res?.reply) flashHubBubble(res.reply);
        if (options?.successMessage) showToast(options.successMessage, "success");
        return res;
      } catch (err) {
        if (current !== owner.current) return null;
        showToast(extractErrorMessage(err, "操作失败，请稍后重试"), "error");
        return null;
      } finally {
        if (current === owner.current) setBusyAction(false);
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
  const [syncedAt, setSyncedAt] = useState<number | null>(null);

  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const seenEventsRef = useRef<Set<string>>(new Set());
  const eventsInitRef = useRef(false);
  const initialFitRef = useRef(false);
  const prevNodeCountRef = useRef<number | null>(null);
  const latestRevisionRef = useRef(-1);
  const inFlightRef = useRef(false);
  const generation = useRef(0);
  const pendingRefreshRef = useRef(false);

  const applySnapshot = useCallback(
    (next: AssistantClusterSnapshot, opts?: { refit?: boolean }): boolean => {
      if (next.revision < latestRevisionRef.current) return false;
      latestRevisionRef.current = next.revision;
      const prevCount = prevNodeCountRef.current;
      const nodeCountIncreased = prevCount !== null && next.nodes.length > prevCount;
      prevNodeCountRef.current = next.nodes.length;
      setSnapshot(next);
      setSyncedAt(Date.now());
      setError(null);
      seenEventsRef.current = emitFreshEdgeFireParticles(
        next.recentEvents,
        seenEventsRef.current,
        eventsInitRef.current,
        canvasRef.current,
      );
      eventsInitRef.current = true;
      const shouldFit = Boolean(opts?.refit || !initialFitRef.current || nodeCountIncreased);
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
      const owner = generation.current;
      try {
        const next = await fetchClusterSnapshot(auth);
        if (owner !== generation.current) return;
        const applied = applySnapshot(next);
        if (showNotice && applied) showToast("集群状态已同步", "info");
      } catch (err) {
        if (owner !== generation.current) return;
        const msg = extractErrorMessage(err, "加载常驻集群失败");
        setError(msg);
        if (showNotice) showToast(msg, "error");
      } finally {
        if (owner !== generation.current) return;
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
    setSnapshot(null);
    setSyncedAt(null);
    setError(null);
    pendingRefreshRef.current = false;
    prevNodeCountRef.current = null;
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
    return () => {
      generation.current++;
      inFlightRef.current = false;
    };
  }, [auth, refreshSnapshot]);

  useClusterPushAndVisibility(auth, refreshSnapshot);
  const { busyAction, runMutation } = useClusterMutationRunner(
    auth,
    applySnapshot,
    flashHubBubble,
    showToast,
  );

  return { snapshot, snapshotRef, loading, error, syncedAt, busyAction, applySnapshot, refreshSnapshot, runMutation };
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

  const handleTogglePauseAll = useCallback(
    async (currentlyAllPaused: boolean) => {
      if (!auth) return;
      const cmdText = currentlyAllPaused ? "全员恢复" : "全员暂停";
      const res = await runMutation(() => sendClusterCommand(auth, { text: cmdText }));
      if (!res) return;
      showToast(
        res.reply || (currentlyAllPaused ? "已恢复全部常驻岗位待命" : "已暂停全部常驻岗位"),
        "success",
      );
    },
    [auth, runMutation, showToast],
  );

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
    async (nodeId: string, prompt?: string) => {
      if (!auth) return false;
      const request = prompt ? { prompt, conversation: true, reason: "岗位直接对话" } : { reason: "manual_wake" };
      const res = await runMutation(() => wakeClusterNode(auth, nodeId, request));
      if (!res) return false;
      if (res.approvalPending) {
        showToast("唤醒触发了高危/受限护栏，已挂起等待你拍板", "warning");
        void refreshSnapshot(false);
      } else {
        showToast(prompt ? "已发送给岗位，回复将保存在这里" : "已发送唤醒指令", "success");
      }
      return true;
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
    handleTogglePauseAll,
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

  const [confirm, confirmElement] = useConfirm();
  const handleDeleteNode = useCallback(
    async (nodeId: string) => {
      if (!auth) return;
      const target = snapshotRef.current?.nodes.find((n) => n.id === nodeId);
      if (!target || target.isHub) return;
      if (target.activeJobId || target.approval || target.status === "running") {
        showToast("请先处理待拍板事项或等待当前任务结束。", "warning");
        return;
      }
      const links = snapshotRef.current?.edges.filter(e => e.fromNodeId === nodeId || e.toNodeId === nodeId).length ?? 0;
      if (!(await confirm({ title: `将「${target.name}」移入回收站？`, danger: true, confirmText: "移入回收站",
        body: `暂停后续唤醒和 ${links} 条相关连线，保留记忆、历史与今日计数。恢复后仍为暂停状态。` }))) return;
      const res = await runMutation(() => patchClusterNode(auth, nodeId, { archived: true }));
      if (res) {
        setSelectedNodeId((prev) => (prev === nodeId ? null : prev));
        showToast(`「${target.name}」已移入回收站`, "warning", target.id);
      }
    },
    [auth, confirm, runMutation, setSelectedNodeId, showToast, snapshotRef],
  );

  const handleUndoDelete = useCallback(async (archiveId?: string) => {
    const id = archiveId ?? toastRef.current?.archiveId;
    if (!auth || !id || !snapshotRef.current?.archivedNodes?.some(n => n.id === id)) return;
    dismissToast();
    await runMutation(() => patchClusterNode(auth, id, { archived: false }), { successMessage: "原岗位已恢复，仍为暂停状态" });
  }, [auth, dismissToast, runMutation, snapshotRef, toastRef]);

  const handlePurge = async (id: string) => {
    const target = snapshotRef.current?.archivedNodes?.find(n => n.id === id);
    if (!auth || !target || !(await confirm({ danger: true, title: `永久删除「${target.name}」？`,
      body: "将一并清除连线、记忆、外部触发配置和运行记录。此操作无法撤销。", confirmText: "永久删除" }))) return;
    if (!snapshotRef.current?.archivedNodes?.some(n => n.id === id)) return;
    await runMutation(() => deleteClusterNode(auth, id), { successMessage: "已永久删除" });
  };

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

  return { busyApprovalId, handleDeleteNode, handleUndoDelete, handlePurge, confirm, confirmElement, handleResolveApproval };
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
  const { auth, runMutation, showToast, setSelectedNodeId, setSelectedEdgeId } = params;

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
      const res = await runMutation(() => testClusterEdge(auth, edgeId));
      if (!res) return;
      if (res.approvalPending) showToast("测试需等待审批，尚未运行", "warning");
      else showToast("已启动测试，不占用正式连线冷却时间", "success");
    },
    [auth, runMutation, showToast],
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
            reportMode: tpl.reportMode ?? (tpl.key === "alert-watch" ? "escalate" : "direct"),
            ...(tpl.reportMode === "escalate" || tpl.key === "alert-watch" ? {
              connectToNodeId: CLUSTER_HUB_NODE_ID,
              edgeLabel: "仅需协调时升级",
            } : {}),
          }),
        { successMessage: `已招入「${tpl.name}」，默认按需唤醒，请设置巡检时间` },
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
        successMessage: `已创建「${req.name}」，请检查触发方式与汇报对象`,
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

function useClusterCommandFallbackOps(params: {
  auth: AuthSession | null;
  applySnapshot: (next: AssistantClusterSnapshot, opts?: { refit?: boolean }) => boolean;
  showToast: ShowToastFn;
  flashHubBubble: (text: string) => void;
}) {
  const { auth, applySnapshot, showToast, flashHubBubble } = params;
  const [commandBusy, setCommandBusy] = useState(false);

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

  return { commandBusy, submitCommand };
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
  const cmdOps = useClusterCommandFallbackOps({
    auth,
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
    showToast: feedback.showToast,
    dismissToast: feedback.dismissToast,
    hubReplyBubble: feedback.hubReplyBubble,
  };
}

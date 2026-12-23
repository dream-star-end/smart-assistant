// OCV5-1392 Live Media Studio bridge for normal chat Intelligent UI cards.
// Inside Studio (StudioIuiContext present): passes through canvas memory actions with zero extra calls.
// Outside Studio (normal chat): when authenticated and not readOnly/streaming, hydrates project state
// from /api/studio/*, subscribes to sys.studio_event push + visible active polling, and wires all
// StudioIuiActions directly to studioApi + studioWorkflowApi (auto-creating a project when needed).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AuthEpochStaleError } from "../../lib/api";
import { useToolCardActions } from "../../lib/chat/tool/context";
import { StudioApiError, studioApi, studioErrorText } from "../../lib/studio/api";
import {
  type StudioAssetBindPayload,
  type StudioIuiActions,
  type StudioStoryboardExpandShot,
  type StudioWorkflowPatchPayload,
  useStudioIui,
} from "../../lib/studio/iuiContext";
import { studioHref } from "../../lib/studio/path";
import { onStudioPush } from "../../lib/studio/push";
import {
  buildStoryboardWorkflowPatch,
  createWorkflowNodeId,
  saveWorkflowProposal,
  normalizeStudioAspect,
} from "../../lib/studio/storyboardExpand";
import {
  ACTIVE_STATUSES,
  type ExportVariant,
  type ProvidersView,
  type StudioProjectView,
} from "../../lib/studio/types";
import { studioWorkflowApi } from "../../lib/studio/workflowApi";
import type { WorkflowEdge, WorkflowNode } from "../../lib/studio/workflowTypes";
import type { AuthSession } from "../../lib/types";

const CHAT_STUDIO_POLL_MS = 2500;
const DEFAULT_EXPORT_VARIANT: ExportVariant = { resolution: "1080p", subtitles: "burn" };

let cachedProviders: { epoch: number; promise: Promise<ProvidersView>; value?: ProvidersView } | null = null;

interface SharedProjectEntry {
  key: string;
  auth: AuthSession;
  projectId: string;
  view: StudioProjectView | null;
  loading: boolean;
  unavailableNote: string | null;
  listeners: Set<() => void>;
  seq: number;
  inFlight: number;
  queued: boolean;
  pollTimer: number | null;
  unsubPush: (() => void) | null;
  onVisibility: (() => void) | null;
}

const sharedProjects = new Map<string, SharedProjectEntry>();

function notifyEntry(entry: SharedProjectEntry): void {
  for (const fn of entry.listeners) fn();
}

function stopEntryPoll(entry: SharedProjectEntry): void {
  if (entry.pollTimer !== null) {
    window.clearInterval(entry.pollTimer);
    entry.pollTimer = null;
  }
  if (entry.onVisibility) {
    document.removeEventListener("visibilitychange", entry.onVisibility);
    entry.onVisibility = null;
  }
}

function syncEntryPolling(entry: SharedProjectEntry): void {
  const shouldPoll =
    entry.listeners.size > 0 && !entry.unavailableNote && isViewActive(entry.view);
  if (!shouldPoll) {
    stopEntryPoll(entry);
    return;
  }
  if (entry.pollTimer !== null) return;
  const tick = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    requestSharedRefresh(entry);
  };
  entry.pollTimer = window.setInterval(tick, CHAT_STUDIO_POLL_MS);
  entry.onVisibility = () => {
    if (document.visibilityState === "visible") requestSharedRefresh(entry);
  };
  document.addEventListener("visibilitychange", entry.onVisibility);
}

function loadSharedEntry(entry: SharedProjectEntry, initial: boolean): void {
  const mine = ++entry.seq;
  entry.inFlight += 1;
  if (initial && !entry.view) {
    entry.loading = true;
    notifyEntry(entry);
  }
  void studioApi
    .project(entry.auth, entry.projectId)
    .then(
      (nextView) => {
        if (mine !== entry.seq || sharedProjects.get(entry.key) !== entry) return;
        entry.view = nextView;
        entry.unavailableNote = null;
        entry.loading = false;
        syncEntryPolling(entry);
        notifyEntry(entry);
      },
      (err) => {
        if (mine !== entry.seq || err instanceof AuthEpochStaleError || sharedProjects.get(entry.key) !== entry) {
          return;
        }
        entry.loading = false;
        if (err instanceof StudioApiError && (err.status === 404 || err.status === 403)) {
          entry.view = null;
          entry.unavailableNote =
            err.code === "STUDIO_NOT_ENABLED" || err.status === 403
              ? "当前账号暂未开通媒体工坊，卡片已转为只读预览。"
              : "对应的媒体工坊项目不存在或已删除，卡片已转为只读预览。";
          stopEntryPoll(entry);
          notifyEntry(entry);
          return;
        }
        if (!entry.view) {
          entry.unavailableNote = studioErrorText(err);
          notifyEntry(entry);
        }
      },
    )
    .finally(() => {
      entry.inFlight -= 1;
      if (entry.inFlight === 0 && entry.queued && sharedProjects.get(entry.key) === entry) {
        entry.queued = false;
        loadSharedEntry(entry, false);
      }
    });
}

function requestSharedRefresh(entry: SharedProjectEntry): void {
  if (entry.inFlight > 0) {
    entry.queued = true;
    return;
  }
  loadSharedEntry(entry, false);
}

function getOrCreateSharedEntry(auth: AuthSession, projectId: string): SharedProjectEntry {
  const key = `${auth.snapshot().epoch}:${projectId}`;
  let entry = sharedProjects.get(key);
  if (!entry) {
    entry = {
      key,
      auth,
      projectId,
      view: null,
      loading: false,
      unavailableNote: null,
      listeners: new Set(),
      seq: 0,
      inFlight: 0,
      queued: false,
      pollTimer: null,
      unsubPush: null,
      onVisibility: null,
    };
    entry.unsubPush = onStudioPush((detail) => {
      if (!entry || entry.unavailableNote) return;
      if (detail.projectId === null || detail.projectId === projectId) {
        requestSharedRefresh(entry);
      }
    });
    sharedProjects.set(key, entry);
  } else {
    entry.auth = auth;
  }
  return entry;
}

function disposeSharedEntry(entry: SharedProjectEntry): void {
  stopEntryPoll(entry);
  entry.unsubPush?.();
  entry.unsubPush = null;
  entry.seq += 1;
  sharedProjects.delete(entry.key);
}

/** Test seam to clear module-level provider & shared project caches between runs. */
export function __resetStudioChatBridgeCache(): void {
  cachedProviders = null;
  for (const entry of [...sharedProjects.values()]) {
    disposeSharedEntry(entry);
  }
  sharedProjects.clear();
}

function fetchProvidersForEpoch(auth: AuthSession): Promise<ProvidersView> {
  const epoch = auth.snapshot().epoch;
  if (cachedProviders && cachedProviders.epoch === epoch) {
    return cachedProviders.value ? Promise.resolve(cachedProviders.value) : cachedProviders.promise;
  }
  const promise = studioApi.providers(auth).then(
    (value) => {
      if (cachedProviders && cachedProviders.epoch === epoch) cachedProviders.value = value;
      return value;
    },
    (err) => {
      if (cachedProviders && cachedProviders.epoch === epoch) cachedProviders = null;
      throw err;
    },
  );
  cachedProviders = { epoch, promise };
  return promise;
}

function emptyProjectView(projectId: string): StudioProjectView {
  return {
    project: {
      id: projectId,
      title: "",
      brief: "",
      status: "draft",
      autonomy: "confirm",
      aspect: "16:9",
      fps: 24,
      targetSec: 15,
      budgetCredits: "0",
      spentCredits: "0",
      reservedCredits: "0",
      settings: {},
      rev: 0,
      createdAt: "",
      updatedAt: "",
    },
    shots: [],
    lines: [],
    assets: [],
    takes: [],
    events: [],
  };
}

function isViewActive(view: StudioProjectView | null): boolean {
  if (!view) return false;
  if (ACTIVE_STATUSES.has(view.project.status)) return true;
  if (view.workflow?.nodes.some((n) => n.status === "queued" || n.status === "running")) return true;
  if (view.takes.some((t) => t.status === "queued" || t.status === "running")) return true;
  return false;
}

export type EffectiveStudioOptions = {
  readOnly?: boolean;
  streaming?: boolean;
  /** Allow creating a new studio project automatically when spec omits projectId. */
  allowAutoCreate?: boolean;
};

export type StudioBridgeResult = {
  actions: StudioIuiActions | null;
  auth: AuthSession | null;
  inStudio: boolean;
  projectId: string | null;
  view: StudioProjectView | null;
  loading: boolean;
  unavailableNote: string | null;
  refresh: () => void;
  requestExport?: (variant?: ExportVariant) => Promise<{ reused: true; takeId: string } | { queued: true }>;
};

const NOOP = () => {};

export function useEffectiveStudioIui(
  specProjectId?: string,
  opts?: EffectiveStudioOptions,
): StudioBridgeResult {
  const studioCtx = useStudioIui();
  const toolActions = useToolCardActions();
  const readOnly = Boolean(opts?.readOnly);
  const streaming = Boolean(opts?.streaming);
  const allowAutoCreate = Boolean(opts?.allowAutoCreate);

  const chatAuth = !studioCtx && !readOnly && !streaming ? (toolActions.studio?.getAuth() ?? null) : null;
  const authEpoch = chatAuth ? chatAuth.snapshot().epoch : -1;

  const [createdProjectId, setCreatedProjectId] = useState<string | null>(null);
  const [view, setView] = useState<StudioProjectView | null>(null);
  const [providers, setProviders] = useState<ProvidersView | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [unavailableNote, setUnavailableNote] = useState<string | null>(null);

  const effectiveProjectId = studioCtx ? studioCtx.projectId : (createdProjectId ?? specProjectId ?? null);
  const createdIdRef = useRef<string | null>(createdProjectId);
  createdIdRef.current = createdProjectId;
  const viewRef = useRef<StudioProjectView | null>(view);
  viewRef.current = view;

  // Reset transient state whenever identity epoch or bound spec project changes.
  useEffect(() => {
    setCreatedProjectId(null);
    createdIdRef.current = null;
    setView(null);
    setProviders(undefined);
    setUnavailableNote(null);
    setLoading(false);
  }, [authEpoch, specProjectId]);

  const refreshChat = useCallback(() => {
    if (!chatAuth || !effectiveProjectId || studioCtx) return;
    const key = `${chatAuth.snapshot().epoch}:${effectiveProjectId}`;
    const entry = sharedProjects.get(key) ?? getOrCreateSharedEntry(chatAuth, effectiveProjectId);
    requestSharedRefresh(entry);
  }, [chatAuth, effectiveProjectId, studioCtx]);

  // Subscribe to the shared per-(epoch:projectId) store so multiple cards in one chat share
  // a single GET, push listener, and active polling timer.
  useEffect(() => {
    if (studioCtx || !chatAuth || !effectiveProjectId) return;
    let alive = true;
    const entry = getOrCreateSharedEntry(chatAuth, effectiveProjectId);
    const syncFromEntry = () => {
      if (!alive) return;
      setView(entry.view);
      setLoading(entry.loading);
      setUnavailableNote(entry.unavailableNote);
    };
    entry.listeners.add(syncFromEntry);
    syncFromEntry();
    if (!entry.view && !entry.unavailableNote && entry.inFlight === 0) {
      loadSharedEntry(entry, true);
    } else {
      syncEntryPolling(entry);
    }
    void fetchProvidersForEpoch(chatAuth).then(
      (pv) => {
        if (alive) setProviders(pv);
      },
      () => {
        // Non-blocking: inspector model dropdown falls back to free text input.
      },
    );
    return () => {
      alive = false;
      entry.listeners.delete(syncFromEntry);
      if (entry.listeners.size === 0) {
        disposeSharedEntry(entry);
      }
    };
  }, [studioCtx, chatAuth, effectiveProjectId]);

  const applyLocalGraph = useCallback(
    (pid: string, nodes: WorkflowNode[], edges: WorkflowEdge[]) => {
      const updateView = (prev: StudioProjectView | null): StudioProjectView | null =>
        prev
          ? {
              ...prev,
              workflow: {
                nodes,
                edges,
                timeline: prev.workflow?.timeline ?? {
                  clips: [],
                  audioTracks: [],
                  subtitles: "burn",
                  resolution: "1080p",
                },
                directorTurns: prev.workflow?.directorTurns ?? [],
              },
            }
          : prev;
      if (chatAuth) {
        const entry = sharedProjects.get(`${chatAuth.snapshot().epoch}:${pid}`);
        if (entry?.view) {
          entry.view = updateView(entry.view);
          notifyEntry(entry);
          return;
        }
      }
      setView(updateView);
    },
    [chatAuth],
  );

  const triggerSharedReload = useCallback((auth: AuthSession, pid: string) => {
    const key = `${auth.snapshot().epoch}:${pid}`;
    const entry = sharedProjects.get(key);
    if (entry) requestSharedRefresh(entry);
  }, []);

  const bridgedActions = useMemo<StudioIuiActions | null>(() => {
    if (studioCtx) return studioCtx;
    if (!chatAuth || unavailableNote) return null;
    if (!effectiveProjectId && !allowAutoCreate) return null;

    const currentPid = () => createdIdRef.current ?? specProjectId ?? null;
    const ensureProject = async (meta?: { title?: string; aspect?: string }): Promise<string> => {
      const existing = currentPid();
      if (existing) return existing;
      const project = await studioApi.createProject(chatAuth, {
        title: meta?.title?.trim() || "对话创作项目",
        aspect: normalizeStudioAspect(meta?.aspect, "16:9"),
      });
      createdIdRef.current = project.id;
      setCreatedProjectId(project.id);
      setView({
        project,
        shots: [],
        lines: [],
        assets: [],
        takes: [],
        events: [],
      });
      return project.id;
    };

    const currentNodes = () => viewRef.current?.workflow?.nodes ?? [];

    const applyPatch = async (patch: StudioWorkflowPatchPayload, projectMeta?: { title?: string; aspect?: string }) => {
      const pid = await ensureProject(projectMeta);
      try {
        return await saveWorkflowProposal(patch, currentNodes(), viewRef.current?.workflow?.edges ?? [], async updates => {
          const res = await studioWorkflowApi.patchWorkflow(chatAuth, pid, updates);
          applyLocalGraph(pid, res.nodes, res.edges);
          return res;
        });
      } finally {
        triggerSharedReload(chatAuth, pid);
      }
    };

    const resolvedView = view ?? emptyProjectView(effectiveProjectId ?? "");
    return {
      auth: chatAuth,
      projectId: effectiveProjectId ?? "",
      view: resolvedView,
      providers,
      nodes: resolvedView.workflow?.nodes ?? [],
      edges: resolvedView.workflow?.edges ?? [],
      focusNode: (_nodeId: string) => {
        const pid = currentPid();
        if (!pid) return;
        const href = studioHref({ kind: "project", id: pid, page: "board" });
        window.open(href, "_blank", "noopener,noreferrer");
      },
      applyWorkflowPatch: (patch) => applyPatch(patch, { title: patch.nodes[0]?.label }),
      updateNodeParams: async (nodeId, configPatch, runAfter) => {
        const pid = currentPid();
        if (!pid) throw new Error("缺少项目 ID，无法更新节点参数");
        const res = await studioWorkflowApi.patchWorkflow(chatAuth, pid, {
          upsertNodes: [{ id: nodeId, config: configPatch }],
        });
        applyLocalGraph(pid, res.nodes, res.edges);
        if (runAfter) {
          await studioWorkflowApi.runWorkflow(chatAuth, pid, { mode: "single", nodeId, nodeIds: [nodeId] });
        }
        triggerSharedReload(chatAuth, pid);
      },
      runNodes: async (mode, nodeIds) => {
        const pid = currentPid();
        if (!pid) throw new Error("缺少项目 ID，无法启动运行");
        await studioWorkflowApi.runWorkflow(chatAuth, pid, {
          mode,
          ...(mode === "dirty" && nodeIds?.length ? { restrictToNodeIds: true } : {}),
          ...(nodeIds?.length === 1 ? { nodeId: nodeIds[0] } : {}),
          ...(nodeIds?.length ? { nodeIds } : {}),
        });
        triggerSharedReload(chatAuth, pid);
      },
      selectTake: async (nodeId, takeId) => {
        const pid = currentPid();
        if (!pid) throw new Error("缺少项目 ID，无法采纳候选版本");
        await studioWorkflowApi.selectNodeTake(chatAuth, pid, nodeId, takeId);
        triggerSharedReload(chatAuth, pid);
      },
      expandStoryboardToWorkflow: async (input: {
        title?: string;
        aspect?: string;
        shots: StudioStoryboardExpandShot[];
        proposalKey?: string;
      }) => {
        const patch = buildStoryboardWorkflowPatch({
          title: input.title,
          aspect: input.aspect,
          defaultAspect: viewRef.current?.project.aspect,
          shots: input.shots,
          proposalKey: input.proposalKey,
        });
        return applyPatch(patch, { title: input.title, aspect: input.aspect });
      },
      bindAsset: async (payload: StudioAssetBindPayload) => {
        const pid = payload.targetNodeId ? currentPid() : await ensureProject({ title: payload.name });
        if (!pid) throw new Error("缺少项目 ID，无法绑定媒体资产");
        if (payload.kind === "voice" && payload.targetNodeId) {
          const res = await studioWorkflowApi.patchWorkflow(chatAuth, pid, {
            upsertNodes: [
              { id: payload.targetNodeId, config: { voiceId: payload.voiceId ?? payload.id, voice: payload.name } },
            ],
          });
          applyLocalGraph(pid, res.nodes, res.edges);
          triggerSharedReload(chatAuth, pid);
          return;
        }
        const nodes = currentNodes();
        const target = payload.targetNodeId ? nodes.find((n) => n.id === payload.targetNodeId) : undefined;
        const newId = createWorkflowNodeId();
        const isMusic = payload.kind === "music";
        const outPort = isMusic || payload.kind === "audio" ? "audio" : "image";
        const targetPort = payload.targetPort ?? outPort;
        const res = await studioWorkflowApi.patchWorkflow(chatAuth, pid, {
          upsertNodes: [
            {
              id: newId,
              kind: isMusic ? "source_music" : "source_asset",
              label: payload.name,
              position: target
                ? { x: Math.max(20, target.position.x - 340), y: target.position.y }
                : { x: 60, y: 100 + nodes.length * 40 },
              config: isMusic
                ? {
                    providerId: payload.providerId ?? "music-catalog",
                    trackId: payload.trackId ?? payload.id,
                    title: payload.name,
                    blobSha: payload.blobSha ?? "",
                  }
                : {
                    assetId: payload.id,
                    blobSha: payload.blobSha ?? "",
                    mediaKind: payload.kind === "audio" ? "audio" : "image",
                    name: payload.name,
                  },
            },
          ],
          ...(target
            ? {
                upsertEdges: [
                  {
                    sourceNodeId: newId,
                    sourcePort: outPort,
                    targetNodeId: target.id,
                    targetPort,
                  },
                ],
              }
            : {}),
        });
        applyLocalGraph(pid, res.nodes, res.edges);
        triggerSharedReload(chatAuth, pid);
      },
    };
  }, [studioCtx, chatAuth, unavailableNote, effectiveProjectId, allowAutoCreate, specProjectId, view, providers, applyLocalGraph, triggerSharedReload]);

  const requestExport = useMemo(() => {
    if (readOnly || streaming) return undefined;
    const auth = studioCtx?.auth ?? chatAuth;
    const pid = effectiveProjectId;
    if (!auth || !pid || unavailableNote) return undefined;
    return async (variant: ExportVariant = DEFAULT_EXPORT_VARIANT) => {
      const res = await studioApi.requestExport(auth, pid, variant);
      if (!studioCtx) triggerSharedReload(auth, pid);
      return res;
    };
  }, [readOnly, streaming, studioCtx, chatAuth, effectiveProjectId, unavailableNote, triggerSharedReload]);

  if (studioCtx) {
    // Never retarget a foreign project card onto the currently open canvas.
    const wrongProject = !!specProjectId && specProjectId !== studioCtx.projectId;
    if (wrongProject) return {
      actions: null, auth: null, inStudio: true, projectId: null, view: null,
      loading: false, unavailableNote: "这是另一个项目的卡片，仅供预览。", refresh: NOOP,
    };
    return {
      actions: studioCtx,
      auth: studioCtx.auth,
      inStudio: true,
      projectId: studioCtx.projectId,
      view: studioCtx.view,
      loading: false,
      unavailableNote: null,
      refresh: NOOP,
      requestExport: studioCtx.actionsPending ? undefined : requestExport,
    };
  }

  return {
    actions: bridgedActions,
    auth: chatAuth,
    inStudio: false,
    projectId: effectiveProjectId,
    view,
    loading,
    unavailableNote,
    refresh: refreshChat,
    requestExport,
  };
}

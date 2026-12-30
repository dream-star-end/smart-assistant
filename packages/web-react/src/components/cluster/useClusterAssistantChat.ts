import type { ClusterEdge, ClusterNode } from "@openclaude/protocol/browser";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { useChatLiveVersion } from "../../hooks/chatLiveContext";
import type { UseChatSocket } from "../../hooks/useChatSocket";
import type { Agent } from "../../lib/agents";
import { ensureAssistantPrimarySession } from "../../lib/assistantMode";
import type { ChatMessage } from "../../lib/chat/model";
import { resolveToolMeta } from "../../lib/chat/tool/meta";
import type { AuthSession, PublicModel, User } from "../../lib/types";
import type { CardCallbacks } from "../chat/cards";
import type { PermissionRespond } from "../chat/permissionPromptState";
import { resolveToolInput } from "../tool/format";

const RECENT_MESSAGE_LIMIT = 12; // limit-registered: web.cluster-assistant-recent-messages
const SUMMARY_CLIP_CHARS = 78;

export interface UseClusterAssistantChatOptions {
  readonly auth: AuthSession | null;
  readonly chat?: UseChatSocket;
  readonly models?: PublicModel[];
  readonly modelId?: string;
  readonly user?: User | null;
  readonly agent?: Agent;
  readonly selectedNode: ClusterNode | null;
  readonly selectedEdge: ClusterEdge | null;
  readonly nodesById: ReadonlyMap<string, ClusterNode>;
  readonly onFallbackSubmit?: (text: string) => Promise<boolean>;
  readonly fallbackBusy?: boolean;
  readonly onShowToast?: (
    message: string,
    tone?: "info" | "success" | "warning" | "error",
  ) => void;
}

export function buildClusterContextPrefix(
  selectedNode: ClusterNode | null,
  selectedEdge: ClusterEdge | null,
  nodesById: ReadonlyMap<string, ClusterNode>,
): string {
  if (selectedNode) {
    return `[常驻集群画布 · 当前选中节点「${selectedNode.name}」(id=${selectedNode.id})]`;
  }
  if (selectedEdge) {
    const fromName = nodesById.get(selectedEdge.fromNodeId)?.name ?? selectedEdge.fromNodeId;
    const toName = nodesById.get(selectedEdge.toNodeId)?.name ?? selectedEdge.toNodeId;
    return `[常驻集群画布 · 当前选中连线「${fromName} → ${toName}」(id=${selectedEdge.id})]`;
  }
  return "[常驻集群画布]";
}

function clipOneLineText(raw: string | undefined, max: number): string | null {
  const cleaned = (raw ?? "")
    .replace(/[`*_#>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return cleaned.length <= max ? cleaned : `${cleaned.slice(0, Math.max(1, max - 1))}…`;
}

export function extractActiveToolLabel(
  messages: readonly ChatMessage[],
  isStreaming: boolean,
): string | null {
  if (!isStreaming) return null;
  let fallbackToolLabel: string | null = null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg) continue;
    if (msg.role === "user") break;
    if (msg.role === "tool" && msg.toolName) {
      const label = resolveToolMeta(msg.toolName, resolveToolInput(msg)).label;
      if (!msg._completed) return label;
      if (!fallbackToolLabel) fallbackToolLabel = label;
    }
    if (msg.role === "thinking" && !fallbackToolLabel) {
      fallbackToolLabel = "思考编排方案";
    }
  }
  return fallbackToolLabel;
}

export function extractLatestAssistantSummary(messages: readonly ChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== "assistant" || msg._errorCode) continue;
    const clipped = clipOneLineText(msg.text, SUMMARY_CLIP_CHARS);
    if (clipped) return clipped;
  }
  return null;
}

function resolveAssistantModelId(
  modelId: string | undefined,
  models: PublicModel[] | undefined,
): string | undefined {
  if (modelId?.trim()) return modelId.trim();
  const healthy = models?.find((m) => !m.degraded);
  return healthy?.id ?? models?.[0]?.id;
}

function extractSessionError(err: unknown): string {
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
    const text = err.message.trim();
    if (text) return text;
  }
  return "无法连接个人助理主会话，请稍后重试";
}

function usePrimarySessionEnsurer(params: {
  auth: AuthSession | null;
  chat?: UseChatSocket;
  userId: string | null;
  effectiveAgentId: string;
  onShowToast?: UseClusterAssistantChatOptions["onShowToast"];
}) {
  const { auth, chat, userId, effectiveAgentId, onShowToast } = params;
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sessionIdRef = useRef<string | null>(null);
  const agentIdRef = useRef<string>(effectiveAgentId);
  const ensurePromiseRef = useRef<Promise<{ sessionId: string; agentId: string } | null> | null>(
    null,
  );
  const accountEpochRef = useRef(0);

  useEffect(() => {
    void auth;
    void userId;
    accountEpochRef.current += 1;
    sessionIdRef.current = null;
    agentIdRef.current = effectiveAgentId;
    ensurePromiseRef.current = null;
    setSessionId(null);
    setPreparing(false);
    setError(null);
  }, [auth, userId, effectiveAgentId]);

  const ensurePrimarySession = useCallback(async () => {
    if (!auth || !chat) return null;
    if (sessionIdRef.current) {
      chat.ensureSession(sessionIdRef.current, agentIdRef.current, "个人助理");
      return { sessionId: sessionIdRef.current, agentId: agentIdRef.current };
    }
    if (ensurePromiseRef.current) return ensurePromiseRef.current;

    const epoch = accountEpochRef.current;
    setPreparing(true);
    setError(null);
    const pending = ensureAssistantPrimarySession(auth)
      .then((res) => {
        if (accountEpochRef.current !== epoch) return null;
        const sid = res?.ok ? res.sessionId?.trim() : "";
        if (!sid) throw new Error("个人助理主会话暂不可用");
        const aid = res.agentId?.trim() || effectiveAgentId;
        chat.ensureSession(sid, aid, res.title?.trim() || "个人助理");
        sessionIdRef.current = sid;
        agentIdRef.current = aid;
        setSessionId(sid);
        return { sessionId: sid, agentId: aid };
      })
      .catch((err) => {
        if (accountEpochRef.current !== epoch) return null;
        const msg = extractSessionError(err);
        setError(msg);
        onShowToast?.(msg, "error");
        return null;
      })
      .finally(() => {
        if (accountEpochRef.current === epoch) {
          ensurePromiseRef.current = null;
          setPreparing(false);
        }
      });

    ensurePromiseRef.current = pending;
    return pending;
  }, [auth, chat, effectiveAgentId, onShowToast]);

  return {
    sessionId,
    sessionIdRef,
    agentIdRef,
    preparing,
    error,
    setError,
    ensurePrimarySession,
  };
}

function useAssistantChatSnapshot(params: {
  liveEnabled: boolean;
  chat?: UseChatSocket;
  sessionId: string | null;
  fallbackBusy: boolean;
}) {
  const { liveEnabled, chat, sessionId, fallbackBusy } = params;
  const liveVersion = useChatLiveVersion(chat, liveEnabled && Boolean(sessionId));
  const messageRevision = liveVersion + (chat?.version ?? 0);

  const allMessages = useMemo(() => {
    void messageRevision;
    return liveEnabled && chat && sessionId ? chat.getMessages(sessionId) : [];
  }, [liveEnabled, chat, sessionId, messageRevision]);

  const messages = useMemo(
    () =>
      allMessages.length > RECENT_MESSAGE_LIMIT
        ? allMessages.slice(-RECENT_MESSAGE_LIMIT)
        : allMessages,
    [allMessages],
  );

  const isStreaming = useMemo(() => {
    void messageRevision;
    return liveEnabled && chat && sessionId ? chat.isSending(sessionId) : Boolean(fallbackBusy);
  }, [liveEnabled, chat, sessionId, fallbackBusy, messageRevision]);

  const session = useMemo(() => {
    void messageRevision;
    return liveEnabled && chat && sessionId ? chat.getSession(sessionId) : undefined;
  }, [liveEnabled, chat, sessionId, messageRevision]);

  const transientNotice = useMemo(() => {
    void messageRevision;
    return liveEnabled && chat && sessionId ? (chat.getTransientNotice?.(sessionId) ?? null) : null;
  }, [liveEnabled, chat, sessionId, messageRevision]);

  const activeToolLabel = useMemo(
    () => extractActiveToolLabel(allMessages, isStreaming),
    [allMessages, isStreaming],
  );
  const latestSummary = useMemo(() => extractLatestAssistantSummary(allMessages), [allMessages]);

  return {
    messages,
    messageRevision,
    isStreaming,
    activeToolLabel,
    latestSummary,
    liveTurnUsage: session?._liveTurnUsage,
    transientNotice,
  };
}

function useAssistantCardCallbacks(params: {
  liveEnabled: boolean;
  chat?: UseChatSocket;
  sessionId: string | null;
  sessionIdRef: RefObject<string | null>;
  agentIdRef: RefObject<string>;
}) {
  const { liveEnabled, chat, sessionId, sessionIdRef, agentIdRef } = params;

  const onRespondPermission = useCallback<PermissionRespond>(
    (payload) => {
      const sid = sessionIdRef.current;
      if (liveEnabled && chat && sid) {
        chat.respondPermission?.({ sessId: sid, ...payload });
      }
    },
    [chat, liveEnabled, sessionIdRef],
  );

  const cardCallbacks = useMemo<CardCallbacks>(() => {
    if (!liveEnabled || !chat || !sessionId) return {};
    return {
      onRetrySend: (msg) => {
        chat.retryMessage?.({ sessId: sessionId, msgId: msg.id, agentId: agentIdRef.current });
      },
      onFetchTapeRecordPayload: chat.fetchTapeRecordPayload
        ? (tapeId, ord, exp, sig) => chat.fetchTapeRecordPayload(sessionId, tapeId, ord, exp, sig)
        : undefined,
      onPeekTapeRecordPayload: chat.peekTapeRecordPayload
        ? (tapeId, ord, exp) => chat.peekTapeRecordPayload(sessionId, tapeId, ord, exp)
        : undefined,
      onFetchUserMessagePayload: chat.fetchUserMessagePayload
        ? (mid, exp, sig) => chat.fetchUserMessagePayload(sessionId, mid, exp, sig)
        : undefined,
      onPeekUserMessagePayload: chat.peekUserMessagePayload
        ? (mid, exp) => chat.peekUserMessagePayload(sessionId, mid, exp)
        : undefined,
    };
  }, [liveEnabled, chat, sessionId, agentIdRef]);

  return { cardCallbacks, onRespondPermission };
}

function useAssistantActions(params: {
  liveEnabled: boolean;
  chat?: UseChatSocket;
  resolvedModelId?: string;
  selectedNode: ClusterNode | null;
  selectedEdge: ClusterEdge | null;
  nodesById: ReadonlyMap<string, ClusterNode>;
  onFallbackSubmit?: (text: string) => Promise<boolean>;
  isStreaming: boolean;
  primary: ReturnType<typeof usePrimarySessionEnsurer>;
  setPanelOpen: Dispatch<SetStateAction<boolean>>;
  setHasInteracted: Dispatch<SetStateAction<boolean>>;
}) {
  const {
    liveEnabled, chat, resolvedModelId, selectedNode, selectedEdge, nodesById,
    onFallbackSubmit, isStreaming, primary, setPanelOpen, setHasInteracted,
  } = params;
  const { ensurePrimarySession, sessionIdRef, preparing, setError } = primary;

  const openPanel = useCallback(() => {
    setPanelOpen(true);
    if (liveEnabled && !sessionIdRef.current) void ensurePrimarySession();
  }, [liveEnabled, ensurePrimarySession, sessionIdRef, setPanelOpen]);

  const closePanel = useCallback(() => setPanelOpen(false), [setPanelOpen]);

  const togglePanel = useCallback(() => {
    setPanelOpen((prev) => {
      const next = !prev;
      if (next && liveEnabled && !sessionIdRef.current) void ensurePrimarySession();
      return next;
    });
  }, [liveEnabled, ensurePrimarySession, sessionIdRef, setPanelOpen]);

  const send = useCallback(
    async (rawText: string): Promise<boolean> => {
      const trimmed = rawText.trim();
      if (!trimmed || isStreaming || preparing) return false;
      if (!liveEnabled || !chat) return onFallbackSubmit ? onFallbackSubmit(trimmed) : false;

      setHasInteracted(true);
      setPanelOpen(true);
      setError(null);
      const ensured = await ensurePrimarySession();
      if (!ensured) return false;

      const prefix = buildClusterContextPrefix(selectedNode, selectedEdge, nodesById);
      const result = await chat.send({
        sessId: ensured.sessionId,
        agentId: ensured.agentId,
        text: `${prefix}\n${trimmed}`,
        displayText: trimmed,
        ...(resolvedModelId ? { model: resolvedModelId } : {}),
      });
      return result !== false;
    },
    [
      isStreaming, preparing, setError, ensurePrimarySession,
      liveEnabled, chat, onFallbackSubmit, selectedNode, selectedEdge, nodesById,
      resolvedModelId, setHasInteracted, setPanelOpen,
    ],
  );

  const stop = useCallback(() => {
    const sid = sessionIdRef.current;
    if (liveEnabled && chat && sid) chat.stop(sid);
  }, [chat, liveEnabled, sessionIdRef]);

  return { openPanel, closePanel, togglePanel, send, stop };
}

export function useClusterAssistantChat(opts: UseClusterAssistantChatOptions) {
  const { auth, chat, models, modelId, user, agent, fallbackBusy = false, onShowToast } = opts;
  const liveEnabled = Boolean(auth && chat);
  const effectiveAgentId = agent?.id?.trim() || "main";
  const resolvedModelId = useMemo(() => resolveAssistantModelId(modelId, models), [modelId, models]);
  const userId = user?.id ?? null;

  const [panelOpen, setPanelOpen] = useState(false);
  const [hasInteracted, setHasInteracted] = useState(false);
  useEffect(() => {
    void auth;
    void userId;
    setHasInteracted(false);
  }, [auth, userId]);

  const primary = usePrimarySessionEnsurer({ auth, chat, userId, effectiveAgentId, onShowToast });
  const snap = useAssistantChatSnapshot({ liveEnabled, chat, sessionId: primary.sessionId, fallbackBusy });
  const { cardCallbacks, onRespondPermission } = useAssistantCardCallbacks({
    liveEnabled, chat, sessionId: primary.sessionId,
    sessionIdRef: primary.sessionIdRef, agentIdRef: primary.agentIdRef,
  });
  const actions = useAssistantActions({
    liveEnabled, chat, resolvedModelId,
    selectedNode: opts.selectedNode, selectedEdge: opts.selectedEdge, nodesById: opts.nodesById,
    onFallbackSubmit: opts.onFallbackSubmit, isStreaming: snap.isStreaming,
    primary, setPanelOpen, setHasInteracted,
  });

  const showCollapsedPill =
    !panelOpen &&
    liveEnabled &&
    (snap.isStreaming ||
      (hasInteracted && Boolean(snap.latestSummary || snap.activeToolLabel || primary.error)));

  return {
    liveEnabled,
    sessionId: primary.sessionId,
    panelOpen,
    preparing: primary.preparing,
    error: primary.error,
    ...snap,
    showCollapsedPill,
    cardCallbacks,
    onRespondPermission,
    ...actions,
  };
}

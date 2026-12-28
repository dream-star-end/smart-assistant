import type {AuthorizeSwitch} from './useModelSwitchCost';
import { sessionDevice } from "../lib/sessionExecution";
import { DESKTOP_REQUIRES_REMOTE_POOL_MODEL_MESSAGE, isModelIdRemotePool } from "../lib/modelExecutionEnv";
import { accountDraftKey, clearDraft, NEW_COMPOSER_DRAFT_KEY, writeDraft } from "../lib/composerDraft";
import {mintMsgId} from '../lib/chat/model';
import { canRunPersistent } from "../lib/persistentTurn";
import {
  ASSISTANT_PRIMARY_DEFAULT_EFFORT,
  ASSISTANT_PRIMARY_MODEL_PREFERENCE,
  isAssistantPrimarySessionId,
} from "@openclaude/protocol/browser";
import { formatMessageReplyPrompt } from "@openclaude/protocol/messageReplyTypes";
/**
 * Composer send pipeline: send, project start, media upload and image edit/comment actions
 *
 * Moved verbatim out of App() (App.tsx) — FINDINGS §10, OCV5-472. App calls this hook at the
 * exact position the statements had, so React hook order and every value are unchanged.
 */
import { useCallback, useState, useRef, useEffect, useMemo } from "react";
import type { MediaRef, InboundMessage } from "../lib/chat/frames";
import type { MessageReplyQuote } from "@openclaude/protocol/messageReplyTypes";
import type { RoundtableHandoffPayload } from "@openclaude/protocol/roundtableTypes";
import type { ServiceTier } from "@openclaude/protocol/serviceTiers";
import { cursorModelSupportsContextTier, isCodexEngineModel } from "@openclaude/protocol/engineModels";
import { parseSwarmSlashCommand } from "@openclaude/protocol/swarmTypes";
import { parseCollabSlashCommand } from "../lib/collabSlashCommand";
import { joinBuildModePrefix, splitBuildModePrefix } from "../lib/sessionBuildMode";
import { canBypassSameModelSwitchAuthorization } from "../lib/chat/socket/pureHelpers";
import { isAntigravityModelForUi } from "../lib/chat/swarmDetect";
import { sessionTitleFromText } from "../lib/sessionTitle";
import type { Message, Session } from "../lib/types";
import { findRewriteTarget } from "../lib/implicitFeedback";
async function runPrepareAdvisorSend(
  input: Parameters<typeof import("../lib/collaborationSend").prepareAdvisorSend>[0],
) {
  if (input.original.mode !== "advisor") return { state: input.original, recoveredAdvisor: false };
  const mod = await import("../lib/collaborationSend").catch(() => null);
  return mod ? mod.prepareAdvisorSend(input) : { state: input.original, recoveredAdvisor: false };
}

async function runSaveInitialCollaboration(
  ...args: Parameters<typeof import("../lib/collaborationSend").saveInitialCollaboration>
) {
  const { saveInitialCollaboration } = await import("../lib/collaborationSend");
  return saveInitialCollaboration(...args);
}

function runPersistRecoveredAdvisor(
  input: Parameters<typeof import("../lib/collaborationSend").persistRecoveredAdvisor>[0],
): void {
  void import("../lib/collaborationSend").then((m) => m.persistRecoveredAdvisor(input), () => {});
}
import { readSessionEffort, writeSessionEffort } from "../lib/sessionEffort";
import { writeContextTier } from "../lib/sessionContextTier";
import { writeSessionServiceTier } from "../lib/sessionServiceTier";
import {
  clearSessionSwarmMode,
  writeDefaultSwarmMode,
  writePendingSwarmDefaultFallback,
  writeSessionSwarmMode,
} from "../lib/sessionSwarmMode";
import {
  LEGACY_EXPERT_ADVISOR_UPGRADE_NOTICE,
  docToUiState,
  isLegacyMainOnlyCollabError,
  isLegacySwarmModeUnsupportedError,
  isTopLevelCollabAgent,
  keepCollabChoiceOnSaveFailure,
  sendCollabFields,
} from "../lib/collaborationConfig";
import type { ExpertTeamPreset } from "../lib/expertCatalog";
import { apiErrorMessage, api } from "../lib/api";
import { useComposerMediaUpload } from "./useComposerMediaUpload";
import { effortForModel, effectiveEffortModelId, sessionServiceTierFor } from "../lib/modelPreferences";
import type { ImageEditActions } from "./useImageEditActions";
import type { ImageEditSubmit, ImageCommentSubmit } from "../lib/imageViewerUtils";
import type { Agent } from "../lib/agents";
import type { CollabMode, CollabUiState, CollaborationConfigDoc } from "../lib/collaborationConfig";
import type { AuthSession, PublicConfig, PublicModel, User } from "../lib/types";
import type { PreferenceEffort, SessionEffort } from "../lib/modelPreferences";
import type { ProjectRoute } from "./useAppRoute";
import type { ImplicitTarget } from "../lib/implicitFeedback";
import type { ImplicitReason } from "./useResponseRatings";
import type { ChatError } from "../components/ErrorBanner";
import type { ImageAnnotationSource } from "../components/ImageAnnotationEditor";
import type { UseChatSocket } from "./useChatSocket";
import type { ToastFn } from "../components/ui/Toast";

export type ComposerSendInput = {
  assistantMode?: boolean;
  canSendInMode?: (sessionId: string) => boolean;
  activeExpertTeam?: ExpertTeamPreset | null;
  activeId: string | undefined;
  authorizeSwitch?: AuthorizeSwitch;
  agent: Agent;
  applyCollabDoc: (doc: CollaborationConfigDoc) => void;
  auth: AuthSession | null;
  authRef: React.RefObject<AuthSession>;
  boardOpen: boolean;
  collabAsDefault: boolean;
  collabEpochRef: React.RefObject<number>;
  collabUi: CollabUiState;
  contextTier: "300k" | "1m";
  demo: boolean;
  draftProjectId: string | null;
  draftProjectRef: React.RefObject<string | null>;
  draftSessionId: string;
  modelId: string | undefined;
  models: PublicModel[];
  newSessionInProject: (projectId: string) => void;
  preferenceEffort: PreferenceEffort | undefined;
  persistCollab?: (mode: CollabMode) => Promise<void> | void;
  projectHome: ProjectRoute | null;
  promoteDraftCollab: (sessionId: string, state?: CollabUiState, persist?: boolean) => void;
  publicCfg: PublicConfig | null;
  queueModelPatch: (sessId: string, modelId: string) => void;
  selectedSessionIdRef: React.RefObject<string | undefined>;
  sendImplicitRatingRef: React.RefObject<((target: ImplicitTarget, opts: { reason: ImplicitReason; }) => void) | null>;
  sendScrollRef?: React.RefObject<((messageId: string) => void) | null>;
  serviceTier: ServiceTier | null;
  sessionEffort: SessionEffort | null | undefined;
  sessions: Session[];
  setActiveId: React.Dispatch<React.SetStateAction<string | undefined>>;
  setBoardOpen: (open: boolean) => void;
  setBusy: React.Dispatch<React.SetStateAction<boolean>>;
  setChatError: React.Dispatch<React.SetStateAction<ChatError | null>>;
  setCollabSaveError: React.Dispatch<React.SetStateAction<string | null>>;
  setCollabUi: React.Dispatch<React.SetStateAction<CollabUiState>>;
  setDraftProject: (projectId: string | null) => void;
  setImageAnnotationSource: React.Dispatch<React.SetStateAction<ImageAnnotationSource | null>>;
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  setSessions: React.Dispatch<React.SetStateAction<Session[]>>;
  setStreamText: React.Dispatch<React.SetStateAction<string>>;
  sockRef: React.RefObject<UseChatSocket | null>;
  stopPreparing: () => void;
  stopRef: React.RefObject<boolean>;
  swarmMode?: boolean;
  swarmAllowCrossFamily?: boolean;
  promoteDraftSwarmFamily?: (sessionId: string) => void;
  /** Optional ref reader so callers can compute `useSwarmMode` after `useChatSocket` without first-frame lag. */
  getSwarmMode?: () => boolean;
  toast: ToastFn;
  user: User | null;
};

export function useComposerSend({
  assistantMode = false, canSendInMode, activeExpertTeam = null,
  activeId,
  authorizeSwitch,
  agent,
  applyCollabDoc,
  auth,
  authRef,
  boardOpen,
  collabAsDefault,
  collabEpochRef,
  collabUi,
  contextTier,
  demo,
  draftProjectId,
  draftProjectRef,
  draftSessionId,
  modelId,
  models,
  newSessionInProject,
  preferenceEffort,
  persistCollab,
  projectHome,
  promoteDraftCollab,
  publicCfg,
  queueModelPatch,
  selectedSessionIdRef,
  sendImplicitRatingRef,
  sendScrollRef,
  serviceTier,
  sessionEffort,
  sessions,
  setActiveId,
  setBoardOpen,
  setBusy,
  setChatError,
  setCollabSaveError,
  setCollabUi,
  setDraftProject,
  setImageAnnotationSource,
  setMessages,
  setSessions,
  setStreamText,
  sockRef,
  stopPreparing,
  stopRef,
  swarmMode = false,
  swarmAllowCrossFamily = false,
  promoteDraftSwarmFamily,
  getSwarmMode,
  toast,
  user,
}: ComposerSendInput) {
  const userRef = useRef(user);
  userRef.current = user;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const uploadMedia = useComposerMediaUpload(authRef, userRef, user?.id ?? null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps verbatim from App() (OCV5-472); authRef, collabEpochRef, draftProjectRef, selectedSessionIdRef, sendImplicitRatingRef, setBusy, setChatError, setCollabSaveError, setCollabUi, setMessages, setStreamText, sockRef, stopRef, userRef, sessionsRef are stable refs/setters
  const send = useCallback(
    async (
      text: string,
      media?: MediaRef[],
      imageEdit?: InboundMessage["content"]["imageEdit"],
      displayText?: string,
      replyTo?: MessageReplyQuote,
      target?: { sessionId: string; projectId?: string | null },
      roundtableHandoff?: RoundtableHandoffPayload,
      persistentTurn?: boolean,
    ) => {
      if (canSendInMode && !canSendInMode(target?.sessionId ?? activeId ?? draftSessionId)) return false;
      const route = sockRef.current?.execution;
      const sid = target?.sessionId ?? activeId ?? draftSessionId;
      // Resolve the model before any environment or billing guard. Personal
      // assistant sessions hide the model picker, so the render-time model can
      // briefly be the new assistant default while the persisted session still
      // owns another model. Authorizing that transient value would show a
      // model-switch charge card even though the user did not switch models.
      const persistedSessionModelId = sessionsRef.current.find((session) => session.id === sid)?.modelId;
      const isAssistantSend = assistantMode || isAssistantPrimarySessionId(sid);
      const persistedAssistantModelId = persistedSessionModelId &&
        (models.length === 0 || models.some((m) => m.id === persistedSessionModelId && m.degraded !== true))
        ? persistedSessionModelId
        : undefined;
      const effectiveModelId = isAssistantSend
        ? (persistedAssistantModelId ?? ASSISTANT_PRIMARY_MODEL_PREFERENCE.find((id) =>
            models.some((m) => m.id === id && m.degraded !== true),
          ) ?? modelId)
        : modelId;
      // A persisted session can still point at a model that the latest catalog
      // marked unavailable. Do not let that stale selection reach the bridge:
      // the user gets an immediate, actionable model-switch hint instead of a
      // billable-looking ANTIGRAVITY_UNAVAILABLE red card after Send.
      const activeModel = models.find(row => row.id === effectiveModelId);
      if (activeModel?.degraded === true) {
        toast("当前模型暂不可用，请切换其他模型后再发送。", "info");
        return false;
      }
      // Capture the environment shown when Send was pressed. A session can
      // move while collaboration/model authorization is still awaiting HTTP.
      // Focus changes are fine; a different destination needs a new send.
      const sameDestination = () => !route || sessionDevice(userRef.current?.id, sid) === route.deviceId;
      if (!demo && (!sameDestination() || sockRef.current?.matchesExecution?.(sid) === false)) {
        toast("此对话的运行位置已在其他窗口更改，请等当前任务结束。", "info");
        return false;
      }
      if (route?.switching) {
        toast("正在切换运行位置，请稍后再发送。", "info");
        return false;
      }
      if (route?.awaitingConfirmation || (route?.deviceId && !sockRef.current?.localReady?.(sid))) {
        toast(
          route?.localMessage ??
            "正在连接这台电脑，消息暂未发送，内容已为你保留。请稍后重试或切到云端继续。",
          "info",
        );
        return false;
      }
      if (route?.executionEnv === "desktop" && !isModelIdRemotePool(effectiveModelId, models)) {
        toast(DESKTOP_REQUIRES_REMOTE_POOL_MODEL_MESSAGE, "info");
        return false;
      }
      const normalizedTurnTier = sessionServiceTierFor(activeModel, serviceTier, route?.executionEnv);
      if (persistentTurn === true && route?.executionEnv === "desktop") {
        toast("本机对话暂不支持持续模式，切到云端后即可开启。", "info");
        return false;
      }
      if (persistentTurn === true && (
          !publicCfg?.featureCodexPersistent || demo || assistantMode || imageEdit || activeExpertTeam ||
          !isTopLevelCollabAgent(agent.id) ||
          !canRunPersistent(activeModel, collabUi.mode, normalizedTurnTier) ||
          (publicCfg.featureSessionGoals && sockRef.current?.getSession?.(sid)?.goalState?.status === "active"))) {
        toast("当前会话不能使用持续模式。请检查模型、速度和协作模式，消息未发送。", "info");
        return false;
      }
      setChatError(null);
      const collabBuildPrefix = splitBuildModePrefix(text);
      const collabSlash = !assistantMode && !imageEdit
        ? parseCollabSlashCommand(collabBuildPrefix ? collabBuildPrefix.body : text)
        : null;
      if (collabSlash && !collabSlash.restText && !media?.length) {
        if (!demo) {
          if (persistCollab) void persistCollab(collabSlash.mode);
          else setCollabUi((prev) => ({ ...prev, mode: collabSlash.mode }));
        }
        const label = collabSlash.mode === "advisor" ? "顾问模式" : collabSlash.mode === "team" ? "圆桌模式" : "单人模式";
        toast(`已切换为${label}`, "info");
        return true;
      }
      if (collabSlash) {
        text = joinBuildModePrefix(collabBuildPrefix?.marker, collabSlash.restText);
        if (!demo) {
          if (persistCollab) void persistCollab(collabSlash.mode);
          else setCollabUi((prev) => ({ ...prev, mode: collabSlash.mode }));
        }
      }
      const effectiveInitialCollab: CollabUiState = assistantMode ? { ...collabUi, mode: "solo" } : collabSlash
        ? { ...collabUi, mode: collabSlash.mode }
        : collabUi;
      const visibleText = displayText ?? text;
      const sessionTitle = sessionTitleFromText(visibleText);

      // demo：本地流式回放（无网络），仅用于离线预览设计。
      if (demo) {
        const userMsg: Message = {
          id: `tmp-${Date.now()}`,
          role: "user",
          content: visibleText,
          createdAt: new Date().toISOString(),
        };
        sendScrollRef?.current?.(userMsg.id);
        setMessages((m) => [...m, userMsg]);
        setBusy(true);
        setStreamText("");
        stopRef.current = false;
        const { demoReply } = await import("../lib/demo");
        const full = demoReply(text);
        for (let i = 0; i < full.length && !stopRef.current; i += 3) {
          setStreamText(full.slice(0, i + 3));
          await new Promise((r) => setTimeout(r, 12));
        }
        setMessages((m) => [
          ...m,
          { id: `a-${Date.now()}`, role: "assistant", content: full, createdAt: new Date().toISOString() },
        ]);
        setStreamText("");
        setBusy(false);
        return true;
      }

      const currentUser = userRef.current;
      if (!currentUser || !sockRef.current) {
        if (target) throw new Error("登录状态或会话连接不可用");
        return false;
      }
      const sendProjectId = target ? target.projectId : draftProjectRef.current;
      // 隐式负反馈：发送前检查当前会话 5min 内高相似改写重发。
      if (!target) {
        const rewriteTarget = findRewriteTarget(
          sockRef.current?.getMessages(activeId) ?? [],
          visibleText,
          Date.now(),
        );
        if (rewriteTarget) sendImplicitRatingRef.current?.(rewriteTarget, { reason: "改写重发" });
      }
      // 非 demo：经真实 WS 引擎发送（inbound.message）。确保有会话承载本轮（peer.id）。
      const originalSessionId = target?.sessionId ?? activeId;
      const sessionId = originalSessionId ?? draftSessionId;
      let createdSession: Session | null = null;
      const recoveryEpoch = collabEpochRef.current;
      const recoverySelection = selectedSessionIdRef.current;
      const authAtStart = authRef.current;
      const recoveryIdentity = auth?.snapshot().epoch;
      const recoveryIdentityIsCurrent = () =>
        authRef.current === authAtStart && auth?.snapshot().epoch === recoveryIdentity;
      const recoveryIsCurrent = () =>
        (selectedSessionIdRef.current === recoverySelection
          ? collabEpochRef.current === recoveryEpoch
          : !originalSessionId &&
            selectedSessionIdRef.current === sessionId &&
            collabEpochRef.current <= recoveryEpoch + 1) &&
        (!target || target.sessionId === recoverySelection) &&
        recoveryIdentityIsCurrent();
      if (!originalSessionId) stopPreparing();
      const recovery = activeExpertTeam
        ? { state: effectiveInitialCollab, recoveredAdvisor: false }
        : await runPrepareAdvisorSend({
            agentId: agent.id, original: effectiveInitialCollab, auth, sessionId: originalSessionId,
            parentEngine: activeModel?.engine ?? collabUi.parentEngine,
            isCurrent: recoveryIdentityIsCurrent,
            update: (state, recovered) => {
              if (!recoveryIsCurrent()) return false;
              setCollabUi(state);
              setCollabSaveError(null);
              if (recovered) toast("顾问暂不可用，已由当前主模型继续处理", "info");
            },
          });
      if (!recovery || !recoveryIdentityIsCurrent()) return false;
      let latestCollab = recovery.state;
      const recoveredAdvisor = recovery.recoveredAdvisor;
      let persistInitialCollab: (() => Promise<boolean>) | undefined;
      if (!originalSessionId) {
        createdSession = {
          id: sessionId,
          title: sessionTitle,
          ownerUserId: currentUser.id,
          updatedAt: new Date().toISOString(),
          messageCount: 0,
          // 项目下新建：草稿建行即归属目标项目，首发定格会话模型。
          ...(sendProjectId ? { projectId: sendProjectId } : {}),
          ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        };
        // 显式档位选择存在才落地(未选择 = 继续继承全局偏好,不写键)。
        if (sessionEffort !== undefined) writeSessionEffort(sessionId, sessionEffort);
        writeContextTier(sessionId, contextTier);
        writeSessionServiceTier(sessionId, normalizedTurnTier);
        sockRef.current?.ensureSession(sessionId, agent.id, sessionTitle);
        if (effectiveModelId) sockRef.current?.setSessionModel(sessionId, effectiveModelId);
        if (!assistantMode && auth && isTopLevelCollabAgent(agent.id) && !recoveredAdvisor && !activeExpertTeam) {
          const keepCollab = keepCollabChoiceOnSaveFailure(latestCollab.mode);
          persistInitialCollab = async () => {
            try {
              const ensured = await sockRef.current?.ensureServerSession(sessionId, agent.id, sessionTitle);
              if (!recoveryIdentityIsCurrent()) return false;
              if (!ensured) throw new Error("会话尚未创建成功，请检查网络后重试");
              const doc = await runSaveInitialCollaboration(auth, sessionId, latestCollab, collabAsDefault, recoveryIdentity!);
              if (!doc || !recoveryIdentityIsCurrent()) return false;
              clearSessionSwarmMode(sessionId);
              if (collabAsDefault && currentUser?.id) {
                writeDefaultSwarmMode(currentUser.id, undefined);
                writePendingSwarmDefaultFallback(currentUser.id, false);
              }
              if (recoveryIsCurrent()) applyCollabDoc(doc);
              latestCollab = docToUiState(doc);
              return true;
            } catch (err) {
              if (!recoveryIdentityIsCurrent()) return false;
              const isSwarmSkew =
                latestCollab.mode === "swarm" && isLegacySwarmModeUnsupportedError(err);
              const isExpertSkew =
                agent.id !== "main" && isLegacyMainOnlyCollabError(err);
              if (isSwarmSkew || isExpertSkew) {
                if (latestCollab.mode === "swarm") {
                  writeSessionSwarmMode(sessionId, true);
                  if (collabAsDefault && currentUser?.id) {
                    writeDefaultSwarmMode(currentUser.id, true);
                    writePendingSwarmDefaultFallback(currentUser.id, true);
                  }
                }
                if (keepCollab) {
                  if (recoveryIsCurrent()) setCollabSaveError(null);
                  return true;
                }
                if (recoveryIsCurrent()) setCollabSaveError(LEGACY_EXPERT_ADVISOR_UPGRADE_NOTICE);
                toast(LEGACY_EXPERT_ADVISOR_UPGRADE_NOTICE, "error");
                return false;
              }
              const msg = apiErrorMessage(err, "协作配置保存失败，请重新选择后重试", "toast");
              if (recoveryIsCurrent()) setCollabSaveError(msg);
              toast(msg, "error");
              return keepCollab;
            }
          };
          if (!keepCollab && !(await persistInitialCollab())) return false;
        }
      }
      const swarmBuildPrefix = splitBuildModePrefix(text);
      const slashSwarm = assistantMode
        ? null
        : parseSwarmSlashCommand(swarmBuildPrefix ? swarmBuildPrefix.body : text);
      const modelIsAntigravity = isAntigravityModelForUi(effectiveModelId, models);
      if (slashSwarm?.matched && !modelIsAntigravity) {
        toast("蜂群模式仅支持 Antigravity 模型，请先在输入框底部切换至 Gemini 4 / Antigravity 模型", "info");
        return false;
      }
      if (slashSwarm?.matched && swarmBuildPrefix) {
        text = joinBuildModePrefix(swarmBuildPrefix.marker, slashSwarm.task);
      }
      const sendCollab = sendCollabFields({
        ...latestCollab,
        agentId: agent.id,
        parentEngine: activeModel?.engine ?? latestCollab.parentEngine,
        expertTeam: assistantMode ? null : activeExpertTeam,
        swarmSupported: modelIsAntigravity,
      });
      if (sendCollab.blockedReason) {
        toast(sendCollab.blockedReason, "error");
        return false;
      }
      const activeSwarmMode = !assistantMode && (getSwarmMode ? getSwarmMode() : swarmMode);
      const effectiveCollabMode: CollabMode =
        slashSwarm?.matched && modelIsAntigravity
          ? "swarm"
          : sendCollab.collabMode === "solo" &&
              !sendCollab.swarmFallbackToSolo &&
              modelIsAntigravity &&
              activeSwarmMode
            ? "swarm"
            : sendCollab.collabMode;
      const teamLeaderTurn = effectiveCollabMode === "team";
      const effectiveSwarmMode = effectiveCollabMode === "swarm";
      const promptForTurn = formatMessageReplyPrompt(text,replyTo);
      const effectiveTurnTier =
        normalizedTurnTier &&
        isTopLevelCollabAgent(agent.id) &&
        effectiveCollabMode === "advisor" &&
        Boolean(sendCollab.advisorModel?.trim())
          ? await import("../lib/modelSwitchCostClient")
              .then((m) =>
                m.resolveEffectiveTurnServiceTier({
                  model: effectiveModelId,
                  serviceTier: normalizedTurnTier,
                  agentId: agent.id,
                  collabMode: effectiveCollabMode,
                  advisorModel: sendCollab.advisorModel,
                  text: promptForTurn,
                }),
              )
              .catch(() => null)
          : normalizedTurnTier;
      if (!recoveryIdentityIsCurrent()) return false;
      if (isAssistantPrimarySessionId(sessionId) && !sockRef.current?.getSession?.(sessionId)) {
        sockRef.current?.ensureSession(sessionId, agent.id, "个人助理");
      }
      const existingSessionForSwitchAuth = originalSessionId
        ? sockRef.current?.getSession?.(originalSessionId)
        : undefined;
      const bypassSwitchAuth =
        !imageEdit &&
        Boolean(effectiveModelId) &&
        canBypassSameModelSwitchAuthorization(existingSessionForSwitchAuth, {
          model: effectiveModelId,
          agentId: agent.id,
          teamMode: teamLeaderTurn,
          swarmMode: effectiveSwarmMode,
          collabMode: effectiveCollabMode,
          ...(effectiveCollabMode === "advisor" && sendCollab.advisorModel
            ? { advisorModel: sendCollab.advisorModel }
            : {}),
          ...(cursorModelSupportsContextTier(effectiveModelId) ? { contextTier } : {}),
          ...(effectiveTurnTier ? { serviceTier: effectiveTurnTier } : {}),
        });
      const authorization =
        !imageEdit && effectiveModelId && authorizeSwitch && !bypassSwitchAuth
          ? await authorizeSwitch(
              {
                sessionId,
                requestId: mintMsgId(),
                targetModel: effectiveModelId,
                agentId: agent.id,
                teamMode: teamLeaderTurn,
                collabMode: effectiveCollabMode,
                ...(effectiveCollabMode === "advisor" && sendCollab.advisorModel
                  ? { advisorModel: sendCollab.advisorModel }
                  : {}),
                text: promptForTurn,
                mediaCount: media?.length ?? 0,
                ...(cursorModelSupportsContextTier(effectiveModelId) ? { contextTier } : {}),
                ...(effectiveTurnTier ? { serviceTier: effectiveTurnTier } : {}),
              },
              {
                useCachedRequestId: true,
                allowOfflineQueue: true,
                canPrompt: recoveryIsCurrent,
                isCurrent: () =>
                  recoveryIdentityIsCurrent() &&
                  (!originalSessionId || !!sockRef.current?.getSession(sessionId)),
              },
            )
          : undefined;
      if (!imageEdit && effectiveModelId && authorizeSwitch && !bypassSwitchAuth && !authorization) {
        return false;
      }
      if (!recoveryIdentityIsCurrent() || (canSendInMode && !canSendInMode(sessionId))) return false;
      if (!sameDestination()) {
        toast("运行位置已更改，消息未发送。请确认目标后重试。", "info");
        return false;
      }
      const downgradedSwarmToSolo = Boolean(sendCollab.swarmFallbackToSolo && !slashSwarm?.matched);
      if (downgradedSwarmToSolo) {
        toast("当前模型暂不支持蜂群模式，本次已按单人模式发送", "info");
        latestCollab = {
          ...latestCollab,
          mode: "solo",
          advisorModel: null,
          configVersion: "",
        };
        if (recoveryIsCurrent()) {
          setCollabUi(latestCollab);
          setCollabSaveError(null);
        }
      }
      if (persistInitialCollab && keepCollabChoiceOnSaveFailure(latestCollab.mode)) void persistInitialCollab();
      const currentSessions = sessionsRef.current;
      const isAssistantPrimary = isAssistantPrimarySessionId(sessionId);
      const materializedDraft = !isAssistantPrimary && (
        !createdSession && (
          currentSessions.some((session) => session.id === sessionId && session.messageCount === 0) ||
          (!!target && (sockRef.current?.getMessages(sessionId).length ?? 0) === 0)
        )
      );
      // 项目草稿被首轮前操作（Goal / GitHub 绑定）物化成会话行的场景：归属同样在首发落定。
      if (materializedDraft && sendProjectId) {
        const draftPid = sendProjectId;
        setSessions((c) =>
          c.map((x) => (x.id === sessionId && !x.projectId ? { ...x, projectId: draftPid } : x)),
        );
      }
      sockRef.current?.ensureSession(sessionId, agent.id, isAssistantPrimary ? "个人助理" : sessionTitle);
      if (materializedDraft) {
        // Goal/GitHub 可在首条消息前物化服务端行。首发时须同步收敛真正标题；否则
        // 后端幂等 INSERT 不更新既有行，刷新后 listSessions 会把「新对话」盖回来。
        sockRef.current?.renameSession(sessionId, sessionTitle);
        if (recoveryIdentityIsCurrent()) {
          void api.patchSessionTitle(authAtStart, sessionId, sessionTitle).catch(() => {
            // 行尚未建时 PATCH 可 404；随后 send 的幂等 PUT 会使用上面已更新的 socket 标题。
          });
        }
      }
      const existingSessionModelId = currentSessions.find((session) => session.id === sessionId)?.modelId;
      const isAssistantSession = isAssistantSend;
      const existingHasModel = Boolean(existingSessionModelId);
      if ((materializedDraft || (!createdSession && !existingHasModel)) && effectiveModelId) {
        sockRef.current?.setSessionModel(sessionId, effectiveModelId);
        // 与 selectModel 共用 queueModelPatch 同会话单飞队列/水位，避免首发在途 PATCH 后落库覆盖用户随后的显式换模。
        if (!demo) queueModelPatch(sessionId, effectiveModelId);
      }
      // model / effortLevel / media / teamMode 随 inbound.message 发送（仅 main 队长启用 teamMode）。
      const selectedEffort = target && target.sessionId !== (activeId ?? draftSessionId)
        ? readSessionEffort(target.sessionId) : sessionEffort;
      const effectiveEffort = isAssistantSession
        ? ASSISTANT_PRIMARY_DEFAULT_EFFORT
        : (selectedEffort !== undefined ? selectedEffort : preferenceEffort);
      const sent=await sockRef.current?.send({
        onLocalUser: (messageId) => {
          if (sessionId === selectedSessionIdRef.current && recoveryIdentityIsCurrent()) {
            sendScrollRef?.current?.(messageId);
          }
        },
        ...(authorization?{switchAuthorization:authorization}:{}),
        sessId: sessionId,
        agentId: agent.id,
        text,
        ...(displayText !== undefined && displayText !== text ? { displayText } : {}),
        model: effectiveModelId,
        effortLevel: persistentTurn ? "persistent" : effortForModel(
          models,
          effectiveEffortModelId(effectiveModelId, teamLeaderTurn),
          effectiveEffort,
          {
            enabled: publicCfg?.featureCodexUltraOnce === true && !demo && !assistantMode &&
              !imageEdit && route?.executionEnv !== "desktop",
            serviceTier: effectiveTurnTier, mode: effectiveCollabMode,
          },
        ),
        media,
        imageEdit,
        replyTo,
        teamMode: teamLeaderTurn,
        ...(effectiveSwarmMode ? { swarmMode: true } : {}),
        ...(effectiveSwarmMode && swarmAllowCrossFamily && sessionId === (activeId ?? draftSessionId)
          ? { swarmAllowCrossFamily: true } : {}),
        collabMode: effectiveCollabMode,
        ...(sendCollab.expertTeam ? { expertTeam: sendCollab.expertTeam } : {}),
        ...(!assistantMode && roundtableHandoff ? { roundtableHandoff } : {}),
        ...(effectiveCollabMode === "advisor"
          ? {
              advisorModel: sendCollab.advisorModel,
              collabConfigVersion: sendCollab.collabConfigVersion,
            }
          : {}),
        // Cursor Opus/Fable 上下文档位:只在当前模型支持分档时随帧发送;其它模型不带该字段
        // (master 对非分档模型本就忽略,但不发送可以让路由快照/日志更干净)。
        ...(cursorModelSupportsContextTier(effectiveModelId) ? { contextTier } : {}),
        // OCV5-434 GPT Fast:只在当前模型支持且用户开着时随帧发送;不带 = 标准。
        ...(effectiveTurnTier ? { serviceTier: effectiveTurnTier } : {}),
      });
      if(sent===false || !recoveryIdentityIsCurrent())return false;
      if (createdSession) promoteDraftSwarmFamily?.(sessionId);
      // Fee confirmation keeps ownership of the draft until the send is accepted.
      if (createdSession && recoveryIsCurrent()) {
        promoteDraftCollab(sessionId, latestCollab, false);
        setActiveId(sessionId);
      }
      if (recoveredAdvisor && auth) runPersistRecoveredAdvisor({
        auth, sessionId, rev: latestCollab.rev, isCurrent: recoveryIsCurrent,
        ensureSession: (recoverySession) => sockRef.current?.ensureServerSession(recoverySession, agent.id, sessionTitle),
      });
      if (
        downgradedSwarmToSolo &&
        originalSessionId &&
        !assistantMode &&
        auth &&
        isTopLevelCollabAgent(agent.id) &&
        !activeExpertTeam
      ) {
        clearSessionSwarmMode(sessionId);
        void runSaveInitialCollaboration(auth, sessionId, latestCollab, false, recoveryIdentity!)
          .then((doc) => {
            if (doc && recoveryIsCurrent()) applyCollabDoc(doc);
          })
          .catch(() => {});
      }
      // 侧栏：提到顶 + 更新标题/时间/计数/模型（专属助理主会话始终隐藏于工程侧栏）。
      const execDevice = sessionDevice(userRef.current?.id, sessionId!);
      if (!isAssistantPrimary) {
        const sentAtMs = Date.now();
        setSessions((c) => {
          const sid = sessionId!;
          const found = c.find((s) => s.id === sid);
          const base = found ?? createdSession ?? ({ ownerUserId: currentUser.id } as Session);
          const updated: Session = {
            ...base,
            id: sid,
            title: found?.title && found.messageCount > 0 ? found.title : sessionTitle,
            lastAt: sentAtMs,
            updatedAt: new Date(sentAtMs).toISOString(),
            messageCount: (found?.messageCount ?? 0) + 1,
            ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
            ...(execDevice ? { executionDeviceId: execDevice } : {}),
          };
          return [updated, ...c.filter((s) => s.id !== sid)];
        });
      }
      // 首发收尾：把「项目下新建」的归属落到服务端 canonical。行由 WS 受理 / 幂等 PUT 建立，
      // PATCH 可能在建行前到达（404），补一次延迟重试；仍失败则放弃——本地归属已正确，
      // 用户可手动移动，下次 listSessions server-wins 会盖回，不阻塞首发。
      if (!isAssistantPrimary && sendProjectId && sessionId) {
        const draftPid = sendProjectId;
        if (createdSession || materializedDraft) {
          if (
            draftProjectRef.current === draftPid &&
            (!target || selectedSessionIdRef.current === sessionId)
          ) setDraftProject(null);
          const applyProject = (retries: number) => {
            if (!recoveryIdentityIsCurrent()) return;
            api.patchSessionMeta(authAtStart, sessionId!, { projectId: draftPid }).catch((e: unknown) => {
              if (!recoveryIdentityIsCurrent()) return;
              if (retries > 0) window.setTimeout(() => applyProject(retries - 1), 1500);
              else console.warn("patchSessionMeta(projectId) failed", e);
            });
          };
          applyProject(1);
        }
      }
      // 首发收尾：本机对话的运行位置落到服务端，其它设备与浏览器据此在同一台电脑上继续。
      // 建行前到达（404）补一次延迟重试；仍失败由下次 listSessions 对账时补传。
      if (!isAssistantPrimary && execDevice && sessionId && (createdSession || materializedDraft)) {
        const applyDevice = (retries: number) => {
          if (!recoveryIdentityIsCurrent()) return;
          api.patchSessionMeta(authAtStart, sessionId!, { executionDeviceId: execDevice }).catch(() => {
            if (retries > 0 && recoveryIdentityIsCurrent()) window.setTimeout(() => applyDevice(retries - 1), 1500);
          });
        };
        applyDevice(1);
      }
      return true;
    },
    // teamMode 不再入依赖:自 08326136f 起 send 只从 collabUi/collabMode 取模式(sendCollabFields),
    // 不读 teamMode 本身(OCV5-376)。user / sessions 经 ref 读取以稳定 send 与下游 cardCallbacks 引用。
    [
      assistantMode, canSendInMode, activeExpertTeam, activeId, authorizeSwitch, draftSessionId, stopPreparing, auth, demo,
      agent, modelId, swarmMode, swarmAllowCrossFamily, promoteDraftSwarmFamily, models, preferenceEffort, persistCollab, sessionEffort,
      contextTier, serviceTier, publicCfg?.featureCodexUltraOnce, publicCfg?.featureCodexPersistent, publicCfg?.featureSessionGoals, collabUi, collabAsDefault, setSessions, setActiveId,
      applyCollabDoc, promoteDraftCollab, queueModelPatch, toast, setDraftProject,
    ],
  );

  // 项目主页快捷开始：先进入该项目空白草稿，等 activeId 重置后再发送首条消息，避免沿用旧会话模型配置。
  // 进入草稿前先写入新会话草稿槽：发送真正接受后才清空；若因本机握手未就绪、设备离线或模型受限被拦截，
  // 用户输入完整保留在草稿输入框里，绝不吞字。
  const [pendingProjectStart, setPendingProjectStart] = useState<
    { projectId: string; text: string; media?: MediaRef[]; nonce: number; armed: boolean; draftKey: string | null } | null
  >(null);
  const consumedProjectStartRef = useRef(0);
  const startInProject = useCallback(
    (projectId: string, text: string, media?: MediaRef[]) => {
      const t = text.trim();
      const hasMedia = Boolean(media && media.length > 0);
      if (!t && !hasMedia) return;
      const draftKey = demo ? null : accountDraftKey(NEW_COMPOSER_DRAFT_KEY, userRef.current?.id);
      if (draftKey && t) writeDraft(draftKey, t);
      setBoardOpen(false);
      newSessionInProject(projectId);
      setPendingProjectStart({
        projectId,
        text: t,
        ...(hasMedia ? { media } : {}),
        nonce: Date.now() + Math.random(),
        armed: false,
        draftKey,
      });
    },
    [demo, setBoardOpen, newSessionInProject],
  );
  useEffect(() => {
    const p = pendingProjectStart;
    if (!p || consumedProjectStartRef.current === p.nonce) return;
    // demo 的 newSession 会立即建一条本地会话并选中，所以 demo 不要求 activeId 为空。
    const draftReady =
      (demo || activeId === undefined) &&
      !boardOpen &&
      !projectHome &&
      draftProjectId === p.projectId;
    if (!draftReady) {
      consumedProjectStartRef.current = p.nonce;
      setPendingProjectStart(null);
      return;
    }
    if (!p.armed) {
      if (demo && activeId) {
        // demo 的 send 不建会话也不落项目：把刚建的本地会话直接归入项目，侧栏与主页才看得到。
        const title = p.text.slice(0, 40);
        setSessions((c) =>
          c.map((x) =>
            x.id === activeId ? { ...x, projectId: p.projectId, title, messageCount: 1 } : x,
          ),
        );
      }
      setPendingProjectStart({ ...p, armed: true });
      return;
    }
    const route = sockRef.current?.execution;
    const waitingLocalHandshake = Boolean(
      !demo &&
        route?.deviceId &&
        !route.awaitingConfirmation &&
        sockRef.current?.localReady &&
        !sockRef.current.localReady(draftSessionId),
    );
    let cancelled = false;
    const fire = async () => {
      if (waitingLocalHandshake) {
        const deadline = Date.now() + 2_500;
        while (!cancelled && Date.now() < deadline) {
          const curRoute = sockRef.current?.execution;
          if (!curRoute?.deviceId || curRoute.awaitingConfirmation || sockRef.current?.localReady?.(draftSessionId)) {
            break;
          }
          await new Promise((r) => window.setTimeout(r, 120));
        }
      }
      if (cancelled) return;
      consumedProjectStartRef.current = p.nonce;
      setPendingProjectStart(null);
      const ok = await send(p.text, p.media);
      if (ok && p.draftKey) {
        clearDraft(p.draftKey);
      } else if (!ok && p.draftKey) {
        writeDraft(p.draftKey, p.text);
      }
    };
    void fire();
    return () => {
      cancelled = true;
    };
  }, [pendingProjectStart, activeId, boardOpen, projectHome, draftProjectId, draftSessionId, send, demo, setSessions, sockRef]);

  // 统一图片编辑提交 handler（需求 B/§5）：编辑/评论/调整大小三态联合 → 进主对话生成。
  // 复用 send()→乐观 user 行 + 生成占位卡（socket 注入）。持久化天然满足（guide 非 hidden、
  // 结果走 recordExternalTurn）。ImageAnnotationEditor.onSubmit（无 mode 的 ImageAnnotationExport）
  // 天然落 annotated 分支，向后兼容。
  const submitImageEdit = useCallback(
    async (value: ImageEditSubmit) => {
      const base = { clientJobId: value.clientJobId, sourceIndex: 0, width: value.width, height: value.height };
      if (value.mode === "resize") {
        const [sourceMedia, guideMedia] = await Promise.all([uploadMedia(value.source), uploadMedia(value.guide)]);
        await send(value.prompt, [{ ...sourceMedia, hidden: true }, guideMedia], {
          ...base, mode: "outpaint", targetAspect: value.targetAspect, guideIndex: 1,
        });
        toast("已提交调整大小，成功生成后扣 50 积分", "success");
        return;
      }
      const [sourceMedia, maskMedia, guideMedia] = await Promise.all([
        uploadMedia(value.source), uploadMedia(value.mask), uploadMedia(value.guide),
      ]);
      await send(value.prompt, [{ ...sourceMedia, hidden: true }, { ...maskMedia, hidden: true }, guideMedia], {
        ...base, mode: "annotated", maskIndex: 1, guideIndex: 2,
      });
      toast("已提交精确修改，成功生成后扣 50 积分", "success");
    },
    [send, toast, uploadMedia],
  );

  // 评论模式提交（ChatGPT 同款「模型驱动精确修改」）：不再合成 mask/guide,而是一条**普通对话
  // 消息** —— media=[原图(可见)] + text=固定前导 + 每锚点百分比坐标行。原图能复用持久
  // /api/media 引用就直接复用(reuseUrl),否则用 ImageCommentMode 取到的字节(sourceFile)上传
  // 一次。由 GPT 看图+坐标调它自己的原生 imagegen 完成精确修改。
  const submitImageComment = useCallback(
    async (value: ImageCommentSubmit) => {
      const ref: MediaRef = value.reuseUrl
        ? { kind: "image", url: value.reuseUrl }
        : await uploadMedia(value.sourceFile as File);
      await send(value.text, [ref]);
      toast("已提交标注修改，模型将按坐标精确修改", "success");
    },
    [send, uploadMedia, toast],
  );

  // 图片编辑可用性(image2 门控):image2 特性开放 + 当前模型是 GPT 引擎时才可编辑。
  // **单一权威**:注入 submitImageEdit / annotate 与否即"可否编辑"的唯一判定,聊天缩略图
  // 「编辑」浮钮、全屏查看器动作、composer 附件编辑按钮全部据此显隐/禁用。
  // 可编辑判定的**确定性**收口(image r4 §5b):publicCfg / modelId 都是刷新后 async 加载,
  // 若「未知即不可编辑」,编辑入口会在加载完成的一瞬从无到有——刷新后「编辑按钮时有时无」
  // 的抖动根因。改为:**加载未知期乐观视为可用**(不闪),仅在**确定**关闭时才收起——
  //   · featureOff  = publicCfg 已到且 featureImage2 !== true(平台维护/未开放)
  //   · modelKnownUnsupported = modelId 已到且非 GPT 引擎模型
  // 真实提交仍受下游 image2 门控兜底;错判窗口仅存在于首帧加载的数百 ms,且只影响罕见的
  // 非 GPT 会话(GPT 会话——商业版绝大多数——从首帧起即稳定显示,消除 boss 复现的闪烁)。
  const image2FeatureOff = publicCfg != null && publicCfg.featureImage2 !== true;
  const modelKnownUnsupported = !!modelId && !isCodexEngineModel(modelId);
  const image2Available = !demo && !image2FeatureOff && !modelKnownUnsupported;
  const image2UnavailableReason = image2Available
    ? undefined
    : image2FeatureOff
      ? "Image 2 暂未开放或正在维护"
      : "当前模型不支持 Image 2 圈选修改，请切换到 GPT 模型";
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps verbatim from App() (OCV5-472); setImageAnnotationSource is App useState setter/useRef passed in, stable
  const imageEditActions = useMemo<ImageEditActions>(
    () => ({
      submitImageEdit: image2Available ? submitImageEdit : undefined,
      submitImageComment: image2Available ? submitImageComment : undefined,
      annotate: image2Available ? setImageAnnotationSource : undefined,
      annotateUnavailableReason: image2UnavailableReason,
    }),
    [image2Available, submitImageEdit, submitImageComment, image2UnavailableReason],
  );

  return {
    image2Available,
    imageEditActions,
    send,
    startInProject,
    submitImageEdit,
    uploadMedia,
  };
}

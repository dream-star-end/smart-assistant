import { userFacingError } from "../lib/userErrorView";
import { cursorModelSupportsContextTier } from "@openclaude/protocol/engineModels";
import type { ServiceTier } from "@openclaude/protocol/serviceTiers";
import {SWITCH_COST_WARNING,type AuthorizeSwitch} from './useModelSwitchCost';
import {mintMsgId} from '../lib/chat/model';
import { isAssistantPrimarySessionId, type ModelSwitchCostRequest } from '@openclaude/protocol/browser';
/**
 * Active session model switching and collaboration mode (solo/team/advisor): selection, persistence and doc sync
 *
 * Moved verbatim out of App() (App.tsx) — FINDINGS §10, OCV5-472. App calls this hook at the
 * exact position the statements had, so React hook order and every value are unchanged.
 */
import { useEffect, useRef, useCallback, useState } from "react";
import { FORCED_UNATTENDED_SWITCH_SUFFIX, isForcedUnattendedModel } from "../lib/engineCapabilityHints";
import type { ExecutionEnv } from "../lib/modelExecutionEnv";
import { resolveAssistantPrimaryModel, resolveNewSessionModel, resolveSessionModel, sessionServiceTierFor } from "../lib/modelPreferences";
import { useDesktopModelAutoAdapt } from "./useDesktopExecutionEnv";
import { freshSessionRequiredForSwitch, freshSessionSwitchNotice, modelSwitchCompactionReason } from "../lib/modelSwitch";
import {
  beginModelSwitchQuoting,
  estimateSessionContextTokens,
  useModelSwitchQuoting,
} from "./sessionModelSwitchHelpers";
import { readSessionServiceTier, writeSessionServiceTier } from "../lib/sessionServiceTier";
import {
  clearSessionSwarmMode,
  hasMigratedLegacySwarmDefault,
  hasPendingSwarmDefaultFallback,
  markMigratedLegacySwarmDefault,
  readDefaultSwarmMode,
  readSessionSwarmMode,
  writeDefaultSwarmMode,
  writePendingSwarmDefaultFallback,
  writeSessionSwarmMode,
} from "../lib/sessionSwarmMode";
import { isAntigravityModelForUi } from "../lib/chat/swarmDetect";
import { MODEL_SWITCH_CANCELLED_MESSAGE } from "../lib/chat/modelSwitchCostDispatch";
import {
  type CollabUiState,
  EMPTY_COLLAB_UI,
  docToUiState,
  type CollabMode,
  type CollaborationConfigDoc,
  advisorParentCapabilityAllowed,
  ADVISOR_PARENT_BLOCK_REASON,
  LEGACY_EXPERT_ADVISOR_UPGRADE_NOTICE,
  SWARM_UNSUPPORTED_REASON,
  isLegacyMainOnlyCollabError,
  isLegacySwarmModeUnsupportedError,
  isTopLevelCollabAgent,
  recommendedAdvisorModel,
  keepCollabChoiceOnSaveFailure,
  collaborationPutBody,
} from "../lib/collaborationConfig";
import { api, ApiError, apiErrorMessage } from "../lib/api";
import type { Agent } from "../lib/agents";
import type { AuthSession, PublicModel, Session } from "../lib/types";
import type { ConfirmChoice, ConfirmOpts } from "../components/ui/ConfirmDialog";
import type { PrefsView } from "../lib/modelPreferences";
import type { UseChatSocket } from "./useChatSocket";
import type { ToastFn } from "../components/ui/Toast";

export type SessionModelAndCollabInput = {
  activeId: string | undefined;
  beginOptionsRead?: () => ((options: CollaborationConfigDoc["engineOptions"]) => void) | undefined;
  authorizeSwitch?: AuthorizeSwitch;
  getSwitchOptions?:()=>Partial<Pick<ModelSwitchCostRequest,'teamMode'|'collabMode'|'advisorModel'|'contextTier'|'serviceTier'>>;
  agent: Agent;
  auth: AuthSession | null;
  confirmDialog: (opts: ConfirmOpts) => Promise<ConfirmChoice>;
  demo: boolean;
  handleNew: () => void;
  modelId: string | undefined;
  modelPrefs: PrefsView;
  modelSwitchPreparing: boolean;
  models: PublicModel[];
  queueModelPatch: (sessId: string, modelId: string) => void;
  resetSessionList: () => void;
  sessions: Session[];
  sessionsResetRef: React.RefObject<() => void>;
  serviceTier?: ServiceTier | null;
  setServiceTier?: (tier: ServiceTier | null) => void;
  swarmMode?: boolean;
  swarmRunning?: boolean;
  onAutoDisableSwarm?: () => void;
  /** 动态读取最新蜂群态（供调用方 hook 声明晚于本 hook 时避免首帧陈旧闭包）。 */
  getSwarmState?: () => { swarmMode: boolean; swarmRunning: boolean; disableSwarm?: () => void };
  /** 当前登录用户 id（用于一次性迁移旧账号级蜂群默认开关到 /api/collaboration-config）。 */
  userId?: string;
  /** 旧版 user_preferences.default_swarm_mode，用于一次性平滑迁移。 */
  legacyDefaultSwarmMode?: boolean;
  /** 当前执行环境：desktop 仅允许远程服务池模型，仅自动映射同型号的远程版本。 */
  executionEnv?: ExecutionEnv;
  setModelId: React.Dispatch<React.SetStateAction<string | undefined>>;
  setModelSwitchPreparing: React.Dispatch<React.SetStateAction<boolean>>;
  setSessions: React.Dispatch<React.SetStateAction<Session[]>>;
  sockRef: React.RefObject<UseChatSocket | null>;
  toast: ToastFn;
};

export function useSessionModelAndCollab({
  activeId,
  beginOptionsRead,
  authorizeSwitch,
  getSwitchOptions,
  agent,
  auth,
  confirmDialog,
  demo,
  handleNew,
  modelId,
  modelPrefs,
  modelSwitchPreparing,
  models,
  queueModelPatch,
  resetSessionList,
  sessions,
  sessionsResetRef,
  serviceTier = null,
  setServiceTier,
  swarmMode = false,
  swarmRunning = false,
  onAutoDisableSwarm,
  getSwarmState,
  userId,
  legacyDefaultSwarmMode,
  executionEnv = "cloud",
  setModelId,
  setModelSwitchPreparing,
  setSessions,
  sockRef,
  toast,
}: SessionModelAndCollabInput) {
  // ── per-session 模型选择(会话间互不影响,持久化恢复)────────────────────────
  //
  // 选择器的值 = 活动会话的有效模型:会话自己的持久化选择优先(须仍可见且健康,
  // 否则回落),其次 default_model 偏好,再回落首个健康模型(resolveSessionModel)。
  // 数据流:侧栏 Session.modelId(IndexedDB 注水 + listSessions server-wins + 选择写通)
  // 是本 effect 的读源;显式选择经 selectModel 写通三持有方(侧栏 + WS service/IndexedDB +
  // 服务端 PATCH,与 rename 同款收口)。空会话态(无 activeId)解析结果 = 纯默认,作为
  // "下一个新会话"的初始意图;空态显式选择只改 modelId state,不进本 effect 依赖,不被覆盖。
  const activeSessionModelId =
    !demo && activeId ? sessions.find((s) => s.id === activeId)?.modelId : undefined;
  const fallbackNotice = useRef<string | undefined>(undefined);
  const nextSessionModelRef = useRef<string | undefined>(undefined);
  const draftExplicitModelRef = useRef<string | undefined>(undefined);
  const prevDraftContextRef = useRef({
    activeId,
    auth,
    defaultModelUpdatedAt: modelPrefs.default_model_updated_at,
  });
  if (
    prevDraftContextRef.current.activeId !== activeId ||
    prevDraftContextRef.current.auth !== auth ||
    prevDraftContextRef.current.defaultModelUpdatedAt !== modelPrefs.default_model_updated_at
  ) {
    prevDraftContextRef.current = {
      activeId,
      auth,
      defaultModelUpdatedAt: modelPrefs.default_model_updated_at,
    };
    draftExplicitModelRef.current = undefined;
  }
  const { applyResolvedForEnv } = useDesktopModelAutoAdapt({
    executionEnv, models, setModelId, toast,
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps verbatim from App() (OCV5-472); setModelId is App useState setter/useRef passed in, stable
  useEffect(() => {
    if (demo || models.length === 0 || !activeId) return;
    const resolved = isAssistantPrimarySessionId(activeId)
      ? resolveAssistantPrimaryModel(models, activeSessionModelId, modelPrefs)
      : resolveSessionModel(models, activeSessionModelId, modelPrefs);
    const fallback = activeSessionModelId && resolved && resolved !== activeSessionModelId &&
      !isAssistantPrimarySessionId(activeId) ? `${activeId}:${activeSessionModelId}:${resolved}` : undefined;
    if (fallback && fallbackNotice.current !== fallback && executionEnv === "cloud") {
      const display = models.find(row => row.id === resolved)?.display_name ?? resolved;
      toast(`本对话原模型 ${activeSessionModelId} 暂不可用，当前显示 ${display}。发送前可重新选择。`, "info");
    }
    fallbackNotice.current = fallback;
    applyResolvedForEnv(resolved, activeId);
  }, [demo, models, activeId, activeSessionModelId, modelPrefs, applyResolvedForEnv]);
  const newSessionDefaultModel = resolveNewSessionModel(
    models,
    modelPrefs,
    demo ? [] : sessions,
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps verbatim from App() (OCV5-472); setModelId is App useState setter/useRef passed in, stable
  useEffect(() => {
    if (demo || models.length === 0 || activeId !== undefined) return;
    const pinned = nextSessionModelRef.current;
    nextSessionModelRef.current = undefined;
    if (pinned && models.some((m) => m.id === pinned)) {
      draftExplicitModelRef.current = pinned;
    }
    // A late session-list refresh must not reapply the explicit draft pick.
    if (draftExplicitModelRef.current && !models.some(m => m.id === draftExplicitModelRef.current && !m.degraded)) {
      draftExplicitModelRef.current = undefined;
      toast("草稿所选模型已不可用，发送前请确认当前模型。", "info");
    }
    if (draftExplicitModelRef.current && executionEnv === "cloud" && modelId === draftExplicitModelRef.current) return;
    // Preserve the actual draft selection, not the temporary desktop twin.
    applyResolvedForEnv(draftExplicitModelRef.current ?? newSessionDefaultModel, undefined);
  }, [
    demo, models, activeId, newSessionDefaultModel,
    modelPrefs.default_model, modelPrefs.default_model_updated_at, applyResolvedForEnv,
  ]);

  // 显式选择模型:活动会话存在则写通三持有方(服务端经 queueModelPatch:选择即挂 pending
  // 意图压制一切在途旧载荷 + 单飞串行合并 PATCH,同时消掉「旧响应迟到盖回」与「连选
  // PATCH 倒序落库」两类竞态)。失败契约:服务端存有**旧值**时下次 listSessions
  // server-wins 盖回,重选即重试;服务端从未有值(NULL=从未显式选择,无"清除"流)则缺席
  // 不表态,本地意图保留 —— 两种失败面都可自愈。新会话行未建 404 同吞,由建行 PUT/建行后
  // 收敛 PATCH 落地。无活动会话(空会话态)仅更新选择器,作为下一会话意图。
  const modelSelectionEpochRef=useRef(0);
  const activeQuoteReleaseRef = useRef<(() => void) | null>(null);
  const modelSwitchQuoting = useModelSwitchQuoting(activeId);
  useEffect(() => () => { activeQuoteReleaseRef.current?.(); activeQuoteReleaseRef.current = null; }, []);
  const modelSwitchSessionRef = useRef<string | undefined>(undefined);
  const activeModelSwitchSessionRef = useRef(activeId);
  activeModelSwitchSessionRef.current = activeId;
  const latestServiceTierRef = useRef(serviceTier);
  latestServiceTierRef.current = serviceTier;
  const setServiceTierRef = useRef(setServiceTier);
  setServiceTierRef.current = setServiceTier;
  const latestSwarmModeRef = useRef(swarmMode);
  latestSwarmModeRef.current = swarmMode;
  const latestSwarmRunningRef = useRef(swarmRunning);
  latestSwarmRunningRef.current = swarmRunning;
  const onAutoDisableSwarmRef = useRef(onAutoDisableSwarm);
  onAutoDisableSwarmRef.current = onAutoDisableSwarm;
  const getSwarmStateRef = useRef(getSwarmState);
  getSwarmStateRef.current = getSwarmState;
  const latestCollabModeRef = useRef<CollabMode>("solo");
  const persistCollabRef = useRef<
    ((mode: CollabMode, opts?: { advisorModel?: string | null; asDefault?: boolean }) => Promise<void>) | null
  >(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps verbatim from App() (OCV5-472); setModelId, setModelSwitchPreparing, sockRef are App useState setter/useRef passed in, stable
  const trySelectModel = useCallback(
    async (id: string, swarmHandoffCurrent?: () => boolean) => {
      if (id === modelId || modelSwitchPreparing) return;
      const sid = activeId;
      const selectionEpoch=++modelSelectionEpochRef.current;
      const isCurrent = () => activeModelSwitchSessionRef.current === sid &&
        modelSelectionEpochRef.current === selectionEpoch && (swarmHandoffCurrent?.() ?? true);
      const sourceRow = models.find((m) => m.id === modelId);
      const targetRow = models.find((m) => m.id === id);
      const commit = (modelSwitchId?: string) => {
        if (!isCurrent()) return;
        if (!sid) draftExplicitModelRef.current = id;
        setModelId(id);
        const currentTier = latestServiceTierRef.current !== undefined ? latestServiceTierRef.current : readSessionServiceTier(sid);
        const visibleTier = sessionServiceTierFor(sourceRow, currentTier, executionEnv);
        const nextTier = sessionServiceTierFor(targetRow, visibleTier, executionEnv);
        if (sid && nextTier === null) writeSessionServiceTier(sid, null);
        if (setServiceTierRef.current && nextTier !== (latestServiceTierRef.current ?? null)) {
          setServiceTierRef.current(nextTier);
        }
        const liveSwarm = getSwarmStateRef.current?.();
        const wasSwarmActive = liveSwarm
          ? liveSwarm.swarmMode
          : Boolean(latestSwarmModeRef.current) ||
            (latestCollabModeRef.current === "swarm" && isAntigravityModelForUi(modelId, models));
        const hasResidualSwarmCollab = latestCollabModeRef.current === "swarm";
        const targetSupportsSwarm = isAntigravityModelForUi(id, models);
        const wasSwarmRunning = liveSwarm ? liveSwarm.swarmRunning : Boolean(latestSwarmRunningRef.current);
        const disableSwarm = liveSwarm?.disableSwarm ?? onAutoDisableSwarmRef.current;
        const autoDisabledSwarm = wasSwarmActive && !targetSupportsSwarm;
        const shouldClearSwarmCollab = (wasSwarmActive || hasResidualSwarmCollab) && !targetSupportsSwarm;
        if (shouldClearSwarmCollab) {
          if (disableSwarm) {
            disableSwarm();
          } else if (hasResidualSwarmCollab && persistCollabRef.current) {
            void persistCollabRef.current("solo", { asDefault: false });
          } else if (!demo && sid) {
            writeSessionSwarmMode(sid, false);
          }
        }
        // 成功反馈只挂用户主动切换路径:boot 恢复模型偏好走上方 resolveSessionModel 的
        // setModelId,不经过 commit,不会误报。失败面已有 toast(压缩失败)或 server-wins
        // 盖回,成功此前静默;压缩切换(prepareModelSwitch)带明确等待,给压缩语义文案。
        const enteredForcedUnattended =
          Boolean(modelId) &&
          !isForcedUnattendedModel(sourceRow, modelId) &&
          isForcedUnattendedModel(targetRow, id);
        const displayName = targetRow?.display_name ?? id;
        const baseToast = modelSwitchId
          ? `已压缩上下文并切换到 ${displayName}`
          : `已切换到 ${displayName}`;
        const toastText = autoDisabledSwarm
          ? wasSwarmRunning
            ? `${baseToast}（当前蜂群仍在后台运行，新消息将以单人模式发送）`
            : `${baseToast}（已自动关闭蜂群模式）`
          : enteredForcedUnattended
            ? `${baseToast}${FORCED_UNATTENDED_SWITCH_SUFFIX}`
            : baseToast;
        toast(toastText, "success");
        if (demo || !sid) return true;
        setSessions((c) => c.map((s) => (s.id === sid ? { ...s, modelId: id } : s)));
        sockRef.current?.setSessionModel(sid, id, modelSwitchId);
        queueModelPatch(sid, id);
        return true;
      };
      if (demo || !activeId) return commit();
      const currentSession = sockRef.current?.getSession?.(activeId);
      const currentMessages = sockRef.current?.getMessages(activeId) ?? [];
      const activeMeta = sessions.find((session) => session.id === activeId);
      const hasContent = (activeMeta?.messageCount ?? 0) > 0 ||
        currentMessages.some((message) =>
          message.role === "user" || message.role === "assistant" ||
          message.role === "tool" || message.role === "agent-group");
      const estimatedContextTokens = hasContent
        ? estimateSessionContextTokens(currentSession, currentMessages, activeMeta)
        : 0;
      // Opus / Fable 仅在上下文超出安全水位时拦截并给「新建会话」快捷入口（1 句话短对话直接放行）。
      if (freshSessionRequiredForSwitch(modelId, id, hasContent, { estimatedContextTokens, models })) {
        const targetName = models.find((m) => m.id === id)?.display_name;
        const notice = freshSessionSwitchNotice(id, typeof targetName === "string" ? targetName : undefined);
        const go = await confirmDialog({
          title: notice.title,
          body: <div className="space-y-2 text-sm text-muted" data-testid="fresh-session-switch-notice">
            <p>{SWITCH_COST_WARNING}</p>
            {notice.paragraphs.map((text) => <p key={text}>{text}</p>)}
          </div>,
          confirmText: notice.confirmText,
          cancelText: notice.cancelText,
        });
        if (go !== true || !isCurrent()) return;
        nextSessionModelRef.current = id;
        handleNew();
        return;
      }
      const reason = modelSwitchCompactionReason(models, modelId, id, hasContent, { estimatedContextTokens });
      const details = [
        reason?.visionDowngrade ? "目标模型不支持当前会话的多模态上下文，图片等内容将转换为文字交接。" : null,
        reason?.contextDowngrade ? "目标模型的上下文窗口更短，需要先压缩当前会话。" : null,
      ].filter((detail): detail is string => detail !== null);
      const notice:ConfirmOpts|undefined=reason&&modelId?{
        title:"切换模型？",
        body:<div className="space-y-2 text-sm text-muted">
          {details.map(detail=><p key={detail}>{detail}</p>)}
          <p>压缩并切换会用当前模型生成交接内容，原始记录不会删除。直接切换沿用原来的方式，不压缩，新模型可能看不到完整上下文。</p>
        </div>,confirmText:"压缩并切换",altText:"直接切换",
      }:undefined;
      const options = swarmHandoffCurrent
        ? { ...getSwitchOptions?.(), collabMode: "swarm" as const, teamMode: false, advisorModel: undefined }
        : getSwitchOptions?.();
      activeQuoteReleaseRef.current?.();
      const releaseQuoting = authorizeSwitch ? beginModelSwitchQuoting(activeId) : null;
      activeQuoteReleaseRef.current = releaseQuoting;
      let authorization: Awaited<ReturnType<AuthorizeSwitch>> | undefined;
      try {
        authorization=authorizeSwitch?await authorizeSwitch({sessionId:activeId,requestId:mintMsgId(),targetModel:id,agentId:agent.id,teamMode:options?.teamMode,
          ...(options?.collabMode?{collabMode:options.collabMode}:{}),
          ...(options?.advisorModel?{advisorModel:options.advisorModel}:{}),
          ...(cursorModelSupportsContextTier(id)&&options?.contextTier?{contextTier:options.contextTier}:{}),
          ...(() => { const st = sessionServiceTierFor(targetRow, options?.serviceTier, executionEnv); return st ? { serviceTier: st } : {}; })()},
          {notice,primeNextTurn:true,isCurrent}):undefined;
      } finally {
        releaseQuoting?.();
        if (activeQuoteReleaseRef.current === releaseQuoting) activeQuoteReleaseRef.current = null;
      }
      const confirmed=authorizeSwitch?authorization?.choice??false:notice?await confirmDialog({...notice,body:<>{SWITCH_COST_WARNING}{notice.body}</>}):true;
      if (confirmed === false || !isCurrent()) return;
      if (!reason || !modelId || confirmed === 'alt') return commit();
      setModelSwitchPreparing(true);
      modelSwitchSessionRef.current = activeId;
      try {
        const switchId = await sockRef.current?.prepareModelSwitch(activeId, modelId, id);
        if (!switchId) throw new Error("模型切换准备失败");
        return commit(switchId);
      } catch (error) {
        const message = userFacingError(error, "未能完成切换，仍保留原模型");
        toast(message, message === MODEL_SWITCH_CANCELLED_MESSAGE ? "info" : "error");
      } finally {
        modelSwitchSessionRef.current = undefined;
        setModelSwitchPreparing(false);
      }
    },
    [authorizeSwitch,getSwitchOptions,agent.id,demo, executionEnv, activeId, modelId, modelSwitchPreparing, models, sessions, setSessions, queueModelPatch, confirmDialog, toast, handleNew],
  );
  const selectModel = useCallback(async (id: string): Promise<void> => {
    await trySelectModel(id);
  }, [trySelectModel]);
  // 回填给 useAuth 的 chat 域收尾（onClearAuth/onLoginSuccess 经 sessionsResetRef 调用）。
  sessionsResetRef.current = resetSessionList;

  // Defaults belong to the authenticated server config. Legacy device keys are
  // unscoped across accounts and must never activate a more expensive mode.
  const [collabUi, setCollabUi] = useState<CollabUiState>(() => ({ ...EMPTY_COLLAB_UI }));
  const collabMode = collabUi.mode;
  latestCollabModeRef.current = collabMode;
  const collabEpochRef = useRef(0);
  const [collabAsDefault, setDefaultChecked] = useState(false);
  const optionsReadRef = useRef(beginOptionsRead);
  optionsReadRef.current = beginOptionsRead;
  const unsavedCollab = useRef(false);
  const latestCollab = useRef(collabUi);
  latestCollab.current = collabUi;
  const [collabSaveError, setCollabSaveError] = useState<string | null>(null);
  const latestUserIdRef = useRef(userId);
  latestUserIdRef.current = userId;
  const latestAgentIdRef = useRef(agent.id);
  latestAgentIdRef.current = agent.id;
  const latestLegacyDefaultSwarmRef = useRef(legacyDefaultSwarmMode);
  latestLegacyDefaultSwarmRef.current = legacyDefaultSwarmMode;
  const latestModelIdRef = useRef(modelId);
  latestModelIdRef.current = modelId;
  const latestModelsRef = useRef(models);
  latestModelsRef.current = models;
  const applyCollabDoc = useCallback((doc: Parameters<typeof docToUiState>[0]) => {
    unsavedCollab.current = false;
    const next = docToUiState(doc);
    setCollabUi(next);
    setCollabSaveError(null);
  }, []);
  // A draft becomes a session through send, Goal, or GitHub. Carry the same
  // authenticated intent across that identity change before a default GET runs.
  const promotedCollabRef = useRef<{
    sessionId: string; auth: AuthSession; identityEpoch: number;
    state: CollabUiState; asDefault: boolean; persist: boolean;
  } | null>(null);
  const promoteDraftCollab = useCallback((sessionId: string, state = collabUi, persist = true) => {
    if (!auth || !isTopLevelCollabAgent(agent.id)) return;
    promotedCollabRef.current = { sessionId, auth, identityEpoch: auth.snapshot().epoch,
      state, asDefault: collabAsDefault, persist };
  }, [agent.id, auth, collabAsDefault, collabUi]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps verbatim from App() (OCV5-472); sockRef is App useState setter/useRef passed in, stable
  const persistCollab = useCallback(
    async (mode: CollabMode, opts?: {
      advisorModel?: string | null;
      asDefault?: boolean;
      swarmModelId?: string;
      onApplied?: () => void;
    }) => {
      // Hidden system roles never own user collaboration preferences; all user-visible
      // top-level experts follow OCV5-1053 4-state collabMode.
      if (!isTopLevelCollabAgent(agent.id)) return;
      const epoch = ++collabEpochRef.current;
      const previous = collabUi;
      const parentEngineForGate =
        models.find((row) => row.id === modelId)?.engine ?? collabUi.parentEngine;
      if (
        mode === "advisor" &&
        !advisorParentCapabilityAllowed({
          parentEngine: parentEngineForGate,
          advisorConsultParents: collabUi.advisorConsultParents,
          advisorConsultAllowed: collabUi.advisorConsultAllowed,
        })
      ) {
        const msg = collabUi.advisorConsultParentReason || ADVISOR_PARENT_BLOCK_REASON;
        setCollabSaveError(msg);
        toast(msg, "error");
        return;
      }
      const swarmModel = opts?.swarmModelId ?? modelId;
      if (
        mode === "swarm" &&
        swarmModel &&
        models.length > 0 &&
        !isAntigravityModelForUi(swarmModel, models)
      ) {
        setCollabSaveError(SWARM_UNSUPPORTED_REASON);
        toast(SWARM_UNSUPPORTED_REASON, "info");
        return;
      }
      const advisorModel =
        mode === "advisor"
          ? (opts?.advisorModel ?? collabUi.advisorModel ?? recommendedAdvisorModel(collabUi))
          : null;
      const asDefault = opts?.asDefault === true;
      // Leaving team/swarm must not wait on model-switch cost consent (OCV5-623 / UX C01).
      const leavingElevated =
        (collabUi.mode === "team" && mode !== "team") ||
        (collabUi.mode === "swarm" && mode === "solo");
      if (mode === "swarm" && swarmModel && swarmModel !== modelId) {
        // One switch and one quote for the real target. Cancellation must not prefill a team turn.
        const identity = auth?.snapshot().epoch;
        const current = () => epoch === collabEpochRef.current &&
          auth?.snapshot().epoch === identity && latestAgentIdRef.current === agent.id;
        if (!(await trySelectModel(swarmModel, current)) || !current()) return;
      } else if (
        !demo &&
        auth &&
        activeId &&
        modelId &&
        mode !== collabUi.mode &&
        authorizeSwitch &&
        !leavingElevated
      ) {
        const authorization = await authorizeSwitch(
          {
            sessionId: activeId,
            requestId: mintMsgId(),
            targetModel: modelId,
            agentId: agent.id,
            ...(cursorModelSupportsContextTier(modelId) && getSwitchOptions?.().contextTier
              ? { contextTier: getSwitchOptions!().contextTier }
              : {}),
            ...(() => { const st = sessionServiceTierFor(models.find(m => m.id === modelId), getSwitchOptions?.().serviceTier, executionEnv); return st ? { serviceTier: st } : {}; })(),
            collabMode: mode,
            ...(advisorModel ? { advisorModel } : {}),
            teamMode: mode === "team",
          },
          {
            primeNextTurn: true,
            isCurrent: () =>
              activeModelSwitchSessionRef.current === activeId &&
              collabEpochRef.current === epoch,
          },
        );
        if (!authorization) return;
      }
      unsavedCollab.current = true;
      // Optimistic mode only; configVersion stays empty until the server returns it.
      setCollabUi((cur) => ({ ...cur, mode, advisorModel, configVersion: "" }));
      setCollabSaveError(null);
      opts?.onApplied?.();
      const clearLocalSwarmMirrors = () => {
        if (activeId) clearSessionSwarmMode(activeId);
        if (asDefault && latestUserIdRef.current) {
          markMigratedLegacySwarmDefault(latestUserIdRef.current);
          writeDefaultSwarmMode(latestUserIdRef.current, undefined);
          writePendingSwarmDefaultFallback(latestUserIdRef.current, false);
        }
      };
      // Non-swarm choices clear local legacy swarm mirrors immediately; swarm waits until
      // server PUT succeeds so a pre-OCV5-1053 container rejecting mode="swarm" never wipes fallback.
      if (mode !== "swarm") clearLocalSwarmMirrors();
      // useAuth.auth is null until authed; authRef always holds MemoryAuthSession.
      if (demo || !auth) return;
      const collabAuth = auth;
      const identityEpoch = collabAuth.snapshot().epoch;
      const isCurrent = () => epoch === collabEpochRef.current && collabAuth.snapshot().epoch === identityEpoch;
      // Empty composer has no sessionId. Skipping PUT avoids the old asDefault/!sessionId
      // default-write path; first send persists against the minted session id.
      if (!activeId && !asDefault) return;
      // Solo/team/swarm keep the user's pick on a failed save (see keepCollabChoiceOnSaveFailure);
      // only advisor rolls back, so a failing save can never pin the session to advisor.
      // Inline error only (cleared on the next save): an error toast never auto-dismisses.
      const failSave = (msg: string) => {
        if (asDefault) setDefaultChecked(false);
        if (!keepCollabChoiceOnSaveFailure(mode)) {
          unsavedCollab.current = !previous.configVersion;
          setCollabUi(previous);
        }
        setCollabSaveError(msg);
      };
      if (activeId && sockRef.current) {
        const title =
          sessions.find((session) => session.id === activeId)?.title || "新对话";
        const ensured = await sockRef.current.ensureServerSession(activeId, agent.id, title);
        if (!isCurrent()) return;
        if (!ensured) {
          failSave("会话尚未创建成功，请检查网络后重试");
          return;
        }
      }
      try {
        const doc = await api.putCollaborationConfig(
          collabAuth,
          collaborationPutBody({
            sessionId: activeId,
            mode,
            advisorModel,
            expectedRev: collabUi.rev,
            asDefault,
          }),
        );
        if (!isCurrent()) return;
        clearLocalSwarmMirrors();
        applyCollabDoc(doc);
      } catch (err) {
        if (!isCurrent()) return;
        const uid = latestUserIdRef.current;
        if (mode === "swarm" && isLegacySwarmModeUnsupportedError(err)) {
          if (activeId) writeSessionSwarmMode(activeId, true);
          if (asDefault && uid) {
            writeDefaultSwarmMode(uid, true);
            writePendingSwarmDefaultFallback(uid, true);
          }
          setCollabSaveError(null);
          if (previous.mode === "team" || previous.mode === "advisor" || asDefault) {
            void api
              .putCollaborationConfig(
                collabAuth,
                collaborationPutBody({
                  sessionId: activeId,
                  mode: "solo",
                  advisorModel: null,
                  expectedRev: previous.rev,
                  asDefault,
                }),
              )
              .then((downgraded) => {
                if (!isCurrent()) return;
                setCollabUi((cur) =>
                  cur.mode === "swarm"
                    ? { ...docToUiState(downgraded), mode: "swarm", advisorModel: null, configVersion: "" }
                    : docToUiState(downgraded),
                );
              })
              .catch(() => {
                /* Best-effort reset of old container team/advisor state; local swarm fallback active. */
              });
          }
          return;
        }
        if (agent.id !== "main" && isLegacyMainOnlyCollabError(err)) {
          if (mode === "swarm") {
            if (activeId) writeSessionSwarmMode(activeId, true);
            if (asDefault && uid) {
              writeDefaultSwarmMode(uid, true);
              writePendingSwarmDefaultFallback(uid, true);
            }
          }
          if (keepCollabChoiceOnSaveFailure(mode)) setCollabSaveError(null);
          else failSave(LEGACY_EXPERT_ADVISOR_UPGRADE_NOTICE);
          return;
        }
        if (err instanceof ApiError && err.status === 409) {
          try {
            const fresh = await api.getCollaborationConfig(collabAuth, activeId);
            if (!isCurrent()) return;
            if (keepCollabChoiceOnSaveFailure(mode)) {
              setCollabUi({ ...docToUiState(fresh), mode, advisorModel: null, configVersion: "" });
              const saved = await api.putCollaborationConfig(collabAuth, collaborationPutBody({
                sessionId: activeId, mode, advisorModel: null, expectedRev: fresh.rev, asDefault,
              }));
              if (!isCurrent()) return;
              clearLocalSwarmMirrors();
              applyCollabDoc(saved);
            } else applyCollabDoc(fresh);
            return;
          } catch (rereadErr) {
            if (!isCurrent()) return;
            failSave(apiErrorMessage(rereadErr, "协作配置更新后保存失败"));
            return;
          }
        }
        failSave(apiErrorMessage(err, "协作配置保存失败"));
      }
    },
    [authorizeSwitch,getSwitchOptions,activeId, executionEnv, agent.id, applyCollabDoc, auth, collabUi, demo, modelId, models, trySelectModel, sessions, toast],
  );
  persistCollabRef.current = persistCollab;
  // Selecting first, then ticking "also use for new chats" must commit without a second click.
  // When a non-Antigravity model is in swarm-fallback solo, ticking saves solo as the new default.
  const setCollabAsDefault = useCallback<React.Dispatch<React.SetStateAction<boolean>>>((action) => {
    const checked = typeof action === "function" ? action(collabAsDefault) : action;
    if (checked === collabAsDefault) return;
    const isSwarmOnNonSwarmModel =
      collabUi.mode === "swarm" && !isAntigravityModelForUi(modelId, models);
    if (checked && isSwarmOnNonSwarmModel && !modelId) return;
    setDefaultChecked(checked);
    if (checked) {
      const targetMode: CollabMode = isSwarmOnNonSwarmModel ? "solo" : collabUi.mode;
      void persistCollab(targetMode, {
        advisorModel: targetMode === "advisor" ? collabUi.advisorModel : null,
        asDefault: true,
      });
    }
  }, [collabAsDefault, collabUi, modelId, models, persistCollab]);
  const setCollabMode = useCallback(
    (mode: CollabMode) => {
      void persistCollab(mode, { asDefault: collabAsDefault });
    },
    [collabAsDefault, persistCollab],
  );
  const setTeamMode = useCallback(
    (enabled: boolean) => setCollabMode(enabled ? "team" : "solo"),
    [setCollabMode],
  );
  // 切会话:服务端配置为权威。epoch 让慢 GET 不能覆盖后来的会话或用户点击。
  // biome-ignore lint/correctness/useExhaustiveDependencies: persistCollab captures the promoted draft on this session change; later picker/model changes must not reload collaboration
  useEffect(() => {
    const epoch = ++collabEpochRef.current;
    const promoted = promotedCollabRef.current;
    promotedCollabRef.current = null;
    const intent = promoted && promoted.sessionId === activeId && promoted.auth === auth
      && promoted.identityEpoch === auth?.snapshot().epoch ? promoted : null;
    unsavedCollab.current = Boolean(intent && !intent.state.configVersion);
    setCollabUi((cur) => (intent?.state ?? {
      ...EMPTY_COLLAB_UI,
      advisorModels: cur.advisorModels,
      advisorUnavailableReason: cur.advisorUnavailableReason,
      advisorConsultParents: cur.advisorConsultParents,
      advisorConsultParentReason: cur.advisorConsultParentReason,
    }));
    setDefaultChecked(false);
    setCollabSaveError(null);
    // auth is null until login/boot getMe (useAuth). authRef always holds the
    // MemoryAuthSession, including the anonymous epoch-0 object — do not GET on it.
    if (demo || !auth) return;
    const collabAuth = auth;
    const identityEpoch = collabAuth.snapshot().epoch;
    const isCurrent = () => epoch === collabEpochRef.current && collabAuth.snapshot().epoch === identityEpoch;
    if (intent) {
      // First send already attempted persistence. Do not replace its frozen
      // choice with an inherited default, including after a failed save.
      if (!intent.persist) return;
      // This render still holds the promoted draft state. Use the same CAS,
      // ensure-session, failure and identity handling as an explicit picker click.
      void persistCollab(intent.state.mode, {
        advisorModel: intent.state.advisorModel, asDefault: intent.asDefault,
      });
      return;
    }
    const applyOptions = optionsReadRef.current?.();
    void api
      .getCollaborationConfig(collabAuth, activeId)
      .then((doc: CollaborationConfigDoc) => {
        applyOptions?.(doc.engineOptions);
        if (!isCurrent() || latestCollab.current.rev > doc.rev) return;
        const canMigrateLegacySessionSwarm =
          Boolean(activeId) &&
          doc.session.mode === "solo" &&
          readSessionSwarmMode(activeId) === true;
        if (canMigrateLegacySessionSwarm && activeId) {
          clearSessionSwarmMode(activeId);
          const currentModelId = latestModelIdRef.current;
          const currentModels = latestModelsRef.current;
          if (!currentModelId || currentModels.length === 0 || isAntigravityModelForUi(currentModelId, currentModels)) {
            applyCollabDoc({
              ...doc,
              session: { ...doc.session, mode: "swarm", advisorModel: null },
            });
            void api
              .putCollaborationConfig(
                collabAuth,
                collaborationPutBody({
                  sessionId: activeId,
                  mode: "swarm",
                  advisorModel: null,
                  expectedRev: doc.rev,
                }),
              )
              .then((saved) => {
                if (isCurrent()) applyCollabDoc(saved);
              })
              .catch((putErr) => {
                // Keep local fallback across reloads while container is still pre-OCV5-1053.
                if (
                  isCurrent() &&
                  (isLegacySwarmModeUnsupportedError(putErr) || isLegacyMainOnlyCollabError(putErr))
                ) {
                  writeSessionSwarmMode(activeId, true);
                }
              });
            return;
          }
        }
        const uid = latestUserIdRef.current;
        const pendingDefaultSkew = Boolean(uid) && hasPendingSwarmDefaultFallback(uid);
        const canMigrateLegacyDefaultSwarm =
          (doc.rev === 0 || pendingDefaultSkew) &&
          doc.defaultMode === "solo" &&
          doc.session.source === "default" &&
          doc.session.mode === "solo" &&
          Boolean(uid) &&
          (pendingDefaultSkew || !hasMigratedLegacySwarmDefault(uid)) &&
          (readDefaultSwarmMode(uid) === true || latestLegacyDefaultSwarmRef.current === true);
        if (canMigrateLegacyDefaultSwarm && uid) {
          markMigratedLegacySwarmDefault(uid);
          writeDefaultSwarmMode(uid, undefined);
          writePendingSwarmDefaultFallback(uid, false);
          applyCollabDoc({
            ...doc,
            defaultMode: "swarm",
            session: { ...doc.session, mode: "swarm", advisorModel: null },
          });
          void api
            .putCollaborationConfig(
              collabAuth,
              collaborationPutBody({
                ...(activeId ? { sessionId: activeId } : {}),
                mode: "swarm",
                advisorModel: null,
                expectedRev: doc.rev,
                asDefault: true,
              }),
            )
            .then((saved) => {
              if (isCurrent()) applyCollabDoc(saved);
            })
            .catch((putErr) => {
              if (
                isCurrent() &&
                (isLegacySwarmModeUnsupportedError(putErr) || isLegacyMainOnlyCollabError(putErr))
              ) {
                writeDefaultSwarmMode(uid, true);
                writePendingSwarmDefaultFallback(uid, true);
              }
            });
          return;
        }
        applyCollabDoc(doc);
      })
      .catch((err) => {
        if (!isCurrent()) return;
        if (activeId && latestAgentIdRef.current !== "main" && isLegacyMainOnlyCollabError(err)) {
          void api
            .getCollaborationConfig(collabAuth, undefined)
            .then((fallbackDoc) => {
              if (!isCurrent()) return;
              const localSwarm = readSessionSwarmMode(activeId) === true;
              const currentModelId = latestModelIdRef.current;
              const currentModels = latestModelsRef.current;
              const swarmAllowed =
                !currentModelId ||
                currentModels.length === 0 ||
                isAntigravityModelForUi(currentModelId, currentModels);
              applyCollabDoc(
                localSwarm && swarmAllowed
                  ? {
                      ...fallbackDoc,
                      session: {
                        ...fallbackDoc.session,
                        mode: "swarm",
                        advisorModel: null,
                        configVersion: "",
                        source: "session",
                      },
                    }
                  : fallbackDoc,
              );
            })
            .catch(() => {
              if (!isCurrent()) return;
              setCollabSaveError(null);
            });
          return;
        }
        setCollabSaveError(apiErrorMessage(err, "协作配置读取失败"));
      });
  }, [activeId, applyCollabDoc, auth, demo]);

  // Another device can change a session without changing its model/list timestamp.
  // Keep the visible selection while refreshing. Never replace an unsaved local mode.
  useEffect(() => {
    if (!auth || demo) return;
    const identity = auth.snapshot().epoch;
    let cancelled = false;
    let loading = false;
    const refresh = async () => {
      if (document.visibilityState === "hidden" || loading || auth.snapshot().epoch !== identity) return;
      loading = true;
      const epoch = collabEpochRef.current;
      const before = latestCollab.current;
      const applyOptions = optionsReadRef.current?.();
      try {
        const doc = await api.getCollaborationConfig(auth, activeId);
        if (cancelled || auth.snapshot().epoch !== identity) return;
        applyOptions?.(doc.engineOptions);
        if (epoch !== collabEpochRef.current || latestCollab.current !== before ||
            unsavedCollab.current ||
            doc.rev < before.rev) return;
        if (doc.rev > before.rev || !before.configVersion) {
          if (doc.session.mode !== before.mode || doc.session.advisorModel !== before.advisorModel) {
            setDefaultChecked(false);
          }
          applyCollabDoc(doc);
        }
      } catch {
        // A background refresh failure is not a user-initiated save failure.
      } finally {
        loading = false;
      }
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [activeId, auth, demo, applyCollabDoc]);

  const cancelModelSwitch = useCallback(() => {
    const sid = modelSwitchSessionRef.current;
    if (sid) sockRef.current?.cancelPendingModelSwitches(sid);
  }, [sockRef]);

  return {
    applyCollabDoc,
    cancelModelSwitch,
    collabAsDefault,
    collabEpochRef,
    collabMode,
    collabSaveError,
    collabUi,
    modelSwitchQuoting,
    persistCollab,
    promoteDraftCollab,
    selectModel,
    setCollabAsDefault,
    setCollabMode,
    setCollabSaveError,
    setCollabUi,
    setTeamMode,
    teamMode: collabMode === "team",
  };
}

import type { MessageReplyQuote, RoundtableHandoffPayload } from "@openclaude/protocol/browser";
import { usePersistentTurn } from "./composer/persistentTurn";
import { useSystemActionReply } from "./composer/useSystemActionReply";
import type { GoalStateSnapshot } from "@openclaude/protocol/goalState";
import { Paperclip, X } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useComposerDraft } from "../hooks/useComposerDraft";
import { type DesktopComputerOwner, useDesktopComputerInput } from "../hooks/useDesktopComputerInput";
import { useOptionalAuth } from "../hooks/useProjectScope";
import type { VoiceState } from "../hooks/useVoiceInput";
import type { Agent } from "../lib/agents";
import { appUpdate } from "../lib/appUpdate";
import { BRAND } from "../lib/brand";
import type { MediaRef } from "../lib/chat/frames";
import type { SessionContextPressureState } from "../lib/chat/model";
import {
  getComposerAttachEpoch,
  nextComposerAttachId,
  type OwnedAttach,
} from "../lib/composerAttachments";
import { draftExceedsStorage } from "../lib/composerDraft";
import { useDeveloperMode } from "../lib/developerMode";
import type { ExpertTeamPreset } from "../lib/expertCatalog";
import { visibleGoalOf, type GoalSetInput } from "../lib/goalPresentation";
import type { InputPrediction } from "../lib/inputCompletion";
import { PRODUCT_CAPABILITIES } from "../lib/productCapabilities";
import type { PublicModel, RepoSelection } from "../lib/types";
import { cn } from "../lib/utils";
import { LazyBoundary } from "./ChunkErrorBoundary";
import {
  ComposerPlusMenu,
  type ComposerActivePluginSummary,
  type ComposerAuthInput,
  type ComposerLibraryFileRef,
  type ComposerRecentSession,
  type ComposerSkillRef,
} from "./ComposerPlusMenu";
import { ComposerStatusStrip } from "./chat/ComposerSteeringBars";
import {
  isImeComposing,
  isVoiceRecordingSupported,
  tryRunLocalComposerSlashCommand,
} from "./chat/composerSteeringHelper";
import {
  COMPOSER_TRAY_PRIORITY,
  resolveComposerTrayItems,
  type ComposerTrayItem,
} from "./chat/composerTray";
import { useImageEditActions } from "./chat/imageEditActions";
import {
  EnvironmentPrepBar,
  renderAttachList,
  renderContextChips,
  renderExpertGoalRow,
  renderReplyQuote,
  renderSlashMenu,
  renderTrayShell,
  renderVoiceAndLightbox,
  type ComposerActiveExpert,
} from "./composer/ComposerBlocks";
import { ImageCapabilityNotice } from "./composer/ImageCapabilityNotice";
import {
  CIRCLE_TOOL_BTN_CLASS,
  renderComposerBottomToolbar,
} from "./composer/ComposerBottomToolbar";
import type { ComposerGoalCardMode } from "./composer/ComposerGoalCard";
import {
  buildComposerContextLines,
  clearAfterAcceptedSubmit,
  resolveGoalSubmitInput,
  runGoalSubmitFlow,
  trackOwnerRevision,
  type OwnerRevisionRecord,
  type SubmitSnapshot,
} from "./composer/composerSubmitHelpers";
import { useComposerAttachments } from "./composer/useComposerAttachments";
import { useComposerPaste } from "./composer/useComposerPaste";
import {
  handleComposerKeyDown,
  useComposerPrediction,
  useComposerPrefill,
  useComposerSlashMenu,
  type ComposerEditingInfo,
  type ComposerPrefill,
} from "./composer/useComposerSlashAndPrefill";
import { IconButton, useToast } from "./ui";
import { useComposerBuildMode } from "./composer/useComposerBuildMode";
import type { BuildModeMessageLike } from "../lib/sessionBuildMode";
import { createRetryableLazy } from "./ui/retryableLazy";

export {
  moveComposerAttachments,
  resetComposerAttachmentCache,
  type Attach,
} from "../lib/composerAttachments";
export { ENV_PREP_EXPECTED_MS, type ComposerActiveExpert } from "./composer/ComposerBlocks";
export type { ComposerPrefill } from "./composer/useComposerSlashAndPrefill";

/** 语音错误提示的常驻时长(C-19):3s 来不及读完,改 6s 且下一次点麦克风即清除。 */
export const VOICE_MSG_TTL_MS = 6_000;
export const WEBSITE_MODE_PLACEHOLDER = "描述你想构建的网站，功能、风格或参考…";
export const GOAL_DRAFT_PLACEHOLDER = "描述这次会话要持续推进的目标，发送即生效…";
/** 蜂群模式紧凑单行占位文案（375–390px 手机不折出孤立省略号）。 */
export const SWARM_PLACEHOLDER = "输入蜂群协作任务，或用 /swarm 编排…";

const NoPrediction: typeof import("./ComposerPrediction").default = () => null;
const RepoPill = createRetryableLazy(() =>
  import("./github/RepoPill").then((m) => ({ default: m.RepoPill })),
);
const ComposerPrediction = createRetryableLazy(() =>
  import("./ComposerPrediction").catch(() => ({ default: NoPrediction })),
);

const toggleByKey = <T,>(prev: T[], item: T, keyOf: (x: T) => string): T[] => {
  const k = keyOf(item);
  return prev.some((x) => keyOf(x) === k) ? prev.filter((x) => keyOf(x) !== k) : [...prev, item];
};

type CachedComposerContext = {
  epoch: number;
  mountedSkills: ComposerSkillRef[];
  mountedPlugins: ComposerActivePluginSummary[];
  mountedTasks: ComposerRecentSession[];
  mountedLibraryFiles: ComposerLibraryFileRef[];
  handoffDraft: RoundtableHandoffPayload | null;
  editingInfo: ComposerEditingInfo | null;
  editingRestore: { value: string; attachments: OwnedAttach[] } | null;
};

const composerContextCache = new Map<string, CachedComposerContext>();

function readCachedComposerContext(key: string | undefined): CachedComposerContext | null {
  if (!key) return null;
  const entry = composerContextCache.get(key);
  if (!entry) return null;
  if (entry.epoch !== getComposerAttachEpoch()) {
    composerContextCache.delete(key);
    return null;
  }
  return entry;
}

function writeCachedComposerContext(
  key: string | undefined,
  ctx: Omit<CachedComposerContext, "epoch">,
): void {
  if (!key) return;
  const isEmpty =
    ctx.mountedSkills.length === 0 &&
    ctx.mountedPlugins.length === 0 &&
    ctx.mountedTasks.length === 0 &&
    ctx.mountedLibraryFiles.length === 0 &&
    ctx.handoffDraft === null &&
    ctx.editingInfo === null &&
    ctx.editingRestore === null;
  if (isEmpty) {
    composerContextCache.delete(key);
    return;
  }
  composerContextCache.set(key, { ...ctx, epoch: getComposerAttachEpoch() });
}

export function resetComposerContextCache(): void {
  composerContextCache.clear();
}

export type ComposerProps = {
  computerInput?: DesktopComputerOwner | null;
  assistantMode?: boolean;
  /** 发送：当前正文 + 可选已上传媒体 + 可选精确引用快照 + 可选物化目标会话。 */
  onSend: (
    text: string,
    media?: MediaRef[],
    replyTo?: MessageReplyQuote,
    target?: { sessionId: string; projectId?: string | null },
    roundtableHandoff?: RoundtableHandoffPayload,
    persistentTurn?: boolean,
    receiptProposalId?: string,
  ) => unknown;
  persistentAvailable?: boolean;
  busy?: boolean;
  /** The same send/stop control is settling an acknowledged Stop. */
  stopping?: boolean;
  onStop?: () => void;
  disabled?: boolean;
  /** Selected, account-owned draft only. No dispatch, queueing or implicit confirmation. */
  draftOnly?: boolean;
  banner?: ReactNode;
  placeholder?: string;
  onUpload?: (file: File, onProgress?: (sent: number, total: number) => void) => Promise<MediaRef>;
  getVoiceToken?: () => string | null;
  prefill?: ComposerPrefill | null;
  repoSelection?: RepoSelection | null;
  onOpenRepo?: () => void;
  goal?: GoalStateSnapshot | null;
  onSetGoal?: (input: GoalSetInput) => Promise<unknown>;
  onGoalAction?: (action: "pause" | "resume" | "complete" | "clear") => Promise<void>;
  replyTo?: MessageReplyQuote | null;
  onCancelReply?: () => void;
  environmentPreparing?: boolean;
  sendKey?: "enter" | "mod-enter";
  fontSize?: "default" | "large";
  lastUserText?: string;
  draftKey?: string;
  goalIntentRequest?: number;
  onConsumeGoalIntent?: () => void;
  trayItems?: readonly (ComposerTrayItem | null | undefined | false)[];
  projectSlot?: ReactNode;
  modelSlot?: ReactNode;
  prediction?: InputPrediction | null;
  onQuickAskCommand?: (question: string) => void;
  swarmSupported?: boolean;
  swarmMode?: boolean;
  onToggleSwarmMode?: () => void;
  contextPressure?: SessionContextPressureState | null;
  contextCompactBusy?: boolean;
  hasActiveSession?: boolean;
  onCompactCommand?: (instructions?: string) => void;
  onOpenContextHealth?: () => void;
  onStartNewSession?: () => void;
  recentSessions?: ComposerRecentSession[];
  auth?: ComposerAuthInput;
  buildModeKey?: string;
  sessionMessages?: readonly BuildModeMessageLike[] | null;
  systemActionSessionId?: string;
  websiteMode?: boolean;
  onToggleWebsiteMode?: () => void;
  activeExpert?: ComposerActiveExpert | null;
  onClickExpertPill?: () => void;
  onClearExpert?: () => void;
  activePlugins?: readonly ComposerActivePluginSummary[];
  studioEligible?: boolean;
  onOpenPluginsManage?: () => void;
  knownAgents?: readonly Agent[];
  currentAgentId?: string;
  activeExpertTeamId?: string | null;
  onSelectExpert?: (agent: Agent) => void;
  onSelectExpertTeam?: (team: ExpertTeamPreset, leadAgent?: Agent) => void;
  onOpenExperts?: () => void;
  onOpenPluginAuth?: (agent: Agent) => void;
  onInputFocus?: () => void;
  onInputFirstChar?: () => void;
  activeModel?: Pick<PublicModel, "id" | "engine" | "supports_vision"> | null;
  activeModelId?: string | null;
  onOpenModelPicker?: () => void;
};

export const Composer = memo(function Composer(props: ComposerProps) {
  const {
    onSend, busy, stopping, onStop, disabled, banner, placeholder, onUpload, getVoiceToken,
    prefill, repoSelection, onOpenRepo, goal, onSetGoal, onGoalAction, replyTo, onCancelReply,
    environmentPreparing, fontSize = "default", draftKey, goalIntentRequest, onConsumeGoalIntent,
    trayItems, projectSlot, modelSlot, prediction, onQuickAskCommand, swarmSupported = false,
    swarmMode = false, onCompactCommand, onOpenContextHealth, recentSessions, auth, websiteMode,
    onToggleWebsiteMode, activeExpert, onClickExpertPill, onClearExpert, activePlugins,
    onOpenPluginsManage, knownAgents, currentAgentId, activeExpertTeamId, onSelectExpert,
    onSelectExpertTeam, onOpenExperts, onOpenPluginAuth, onInputFocus, onInputFirstChar,
  } = props;

  const assistantMode = props.assistantMode === true;
  const [developerMode] = useDeveloperMode();
  const toast = useToast();
  const persistent = usePersistentTurn(draftKey ?? "", props.activeModelId ?? "", !!props.persistentAvailable, toast);
  const { annotate, annotateUnavailableReason } = useImageEditActions();
  const contextAuth = useOptionalAuth();
  const effectiveAuth = auth ?? contextAuth;
  const initialCachedCtx = useRef<CachedComposerContext | null | undefined>(undefined);
  if (initialCachedCtx.current === undefined) {
    initialCachedCtx.current = readCachedComposerContext(draftKey);
  }
  const [mountedSkills, setMountedSkills] = useState<ComposerSkillRef[]>(
    () => initialCachedCtx.current?.mountedSkills ?? [],
  );
  const [pluginDraft, setMountedPlugins] = useState<ComposerActivePluginSummary[]>(
    () => initialCachedCtx.current?.mountedPlugins ?? [],
  );
  // Do not send native selections to an incompatible model after a route change.
  const mountedPlugins = useMemo(
    () => props.studioEligible ? pluginDraft : pluginDraft.filter((p) => !p.id.startsWith("native:")),
    [props.studioEligible, pluginDraft],
  );
  const [mountedTasks, setMountedTasks] = useState<ComposerRecentSession[]>(
    () => initialCachedCtx.current?.mountedTasks ?? [],
  );
  const [mountedLibraryFiles, setMountedLibraryFiles] = useState<ComposerLibraryFileRef[]>(
    () => initialCachedCtx.current?.mountedLibraryFiles ?? [],
  );
  const [handoffDraft, setRoundtableHandoff] = useState<RoundtableHandoffPayload | null>(
    () => initialCachedCtx.current?.handoffDraft ?? null,
  );
  const [editingInfo, setEditingInfo] = useState<ComposerEditingInfo | null>(
    () => initialCachedCtx.current?.editingInfo ?? null,
  );
  const editingRestoreRef = useRef<{ value: string; attachments: OwnedAttach[] } | null>(
    initialCachedCtx.current?.editingRestore ?? null,
  );
  const mountedContextRef = useRef({
    mountedSkills,
    mountedPlugins,
    mountedTasks,
    mountedLibraryFiles,
    handoffDraft,
    editingInfo,
  });
  mountedContextRef.current = {
    mountedSkills,
    mountedPlugins,
    mountedTasks,
    mountedLibraryFiles,
    handoffDraft,
    editingInfo,
  };
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;
  const roundtableHandoff = assistantMode ? null : handoffDraft;
  const skillNames = useMemo(() => new Set(mountedSkills.map((s) => s.name)), [mountedSkills]);
  const pluginIds = useMemo(() => new Set(mountedPlugins.map((p) => p.id)), [mountedPlugins]);
  const taskIds = useMemo(() => new Set(mountedTasks.map((t) => t.id)), [mountedTasks]);
  const libraryIds = useMemo(() => new Set(mountedLibraryFiles.map((f) => f.id)), [mountedLibraryFiles]);
  const hasMountedContext = !assistantMode && (
    mountedSkills.length > 0 || mountedPlugins.length > 0 || mountedTasks.length > 0 || mountedLibraryFiles.length > 0);
  const toggleSkill = useCallback((s: ComposerSkillRef) => setMountedSkills((p) => toggleByKey(p, s, (x) => x.name)), []);
  const addSkill = useCallback((s: ComposerSkillRef) => {
    setMountedSkills((p) =>
      p.some((x) => x.name === s.name) ? p.map((x) => (x.name === s.name ? { ...x, ...s } : x)) : [...p, s],
    );
  }, []);
  const togglePlugin = useCallback((pl: ComposerActivePluginSummary) => setMountedPlugins((p) => toggleByKey(p, pl, (x) => x.id)), []);
  const toggleTask = useCallback((t: ComposerRecentSession) => setMountedTasks((p) => toggleByKey(p, t, (x) => x.id)), []);
  const mergeTasks = useCallback((tasks: ComposerRecentSession[]) => {
    setMountedTasks((prev) => {
      const ids = new Set(prev.map((t) => t.id));
      const next = [...prev];
      for (const task of tasks) {
        if (!ids.has(task.id)) {
          ids.add(task.id);
          next.push(task);
        }
      }
      return next;
    });
  }, []);
  const toggleLibraryFile = useCallback((f: ComposerLibraryFileRef) => setMountedLibraryFiles((p) => toggleByKey(p, f, (x) => x.id)), []);
  const mergeLibraryFiles = useCallback((files: ComposerLibraryFileRef[]) => {
    setMountedLibraryFiles((prev) => {
      const ids = new Set(prev.map((f) => f.id));
      const next = [...prev];
      for (const file of files) {
        if (!ids.has(file.id)) {
          ids.add(file.id);
          next.push(file);
        }
      }
      return next;
    });
  }, []);
  const clearMountedContext = useCallback(() => {
    setMountedSkills([]);
    setMountedPlugins([]);
    setMountedTasks([]);
    setMountedLibraryFiles([]);
    setRoundtableHandoff(null);
    setEditingInfo(null);
    editingRestoreRef.current = null;
    if (draftKeyRef.current) composerContextCache.delete(draftKeyRef.current);
  }, []);

  const [value, setValue] = useComposerDraft(draftKey);
  const appendAppDraft = useCallback((brief: string) => {
    setValue((old) => old.trim() ? `${old}\n\n${brief}` : brief);
  }, [setValue]);
  const [coarsePointer] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(pointer: coarse)").matches,
  );
  const ref = useRef<HTMLTextAreaElement>(null);
  const build = useComposerBuildMode(
    props.buildModeKey ?? draftKey ?? "", assistantMode, ref, websiteMode, onToggleWebsiteMode, props.sessionMessages,
  );
  const canGoal = !assistantMode && !!onSetGoal && !!onGoalAction;
  const [plusOpen, setPlusOpen] = useState(false);

  const att = useComposerAttachments(draftKey, disabled, onUpload);
  const [
    attachments, attachSettled, setAttachments, revokePreview, , , onFiles, , fileInputId, , , preview,
    setPreview, setAttachNotice, overTotal, limitMsg, uploading, attachFailed, , doneMedia,
  ] = att;

  const visibleGoal = visibleGoalOf(goal);
  const [goalDraftArmed, setGoalDraftArmed] = useState(false);
  const [goalCardMode, setGoalCardMode] = useState<ComposerGoalCardMode>("collapsed");
  const [goalEditFocusNonce, setGoalEditFocusNonce] = useState(0);
  const goalDraftActive = Boolean(goalDraftArmed && canGoal && !visibleGoal);
  const triggerGoalIntent = useCallback(() => {
    if (!canGoal || disabled) return;
    if (visibleGoal) {
      setGoalDraftArmed(false);
      setGoalCardMode("edit");
      setGoalEditFocusNonce((n) => n + 1);
      return;
    }
    setGoalDraftArmed(true);
    requestAnimationFrame(() => ref.current?.focus());
  }, [canGoal, disabled, visibleGoal]);
  const lastGoalIntentRef = useRef(0);
  useEffect(() => {
    const req = goalIntentRequest ?? 0;
    if (req <= 0) {
      lastGoalIntentRef.current = 0;
      return;
    }
    if (req === lastGoalIntentRef.current) return;
    lastGoalIntentRef.current = req;
    triggerGoalIntent();
    onConsumeGoalIntent?.();
  }, [goalIntentRequest, onConsumeGoalIntent, triggerGoalIntent]);
  useEffect(() => {
    if (visibleGoal) setGoalDraftArmed(false);
    else setGoalCardMode("collapsed");
  }, [visibleGoal]);

  const [voiceMsg, setVoiceMsg] = useState<string | null>(null);
  const [voiceState, setVoiceState] = useState<VoiceState>("idle");
  const [voiceToggleNonce, setVoiceToggleNonce] = useState(0);
  const voiceMsgTimerRef = useRef<number | null>(null);
  const clearVoiceMsg = useCallback(() => {
    setVoiceMsg(null);
    if (voiceMsgTimerRef.current !== null) {
      window.clearTimeout(voiceMsgTimerRef.current);
      voiceMsgTimerRef.current = null;
    }
  }, []);
  const actionReplyArmRef = useRef<(next: string) => void>(() => {});
  const onVoiceText = useCallback((text: string) => {
    setVoiceMsg(null);
    const nextValue = valueRef.current.trim() ? `${valueRef.current.trim()} ${text}` : text;
    actionReplyArmRef.current(nextValue);
    setValue(nextValue);
    setTimeout(() => ref.current?.focus(), 0);
  }, [setValue]);
  const onVoiceErr = useCallback((m: string) => {
    const isPermissionError = m.includes("权限");
    const displayMsg = isPermissionError
      ? "无法访问麦克风，请点击浏览器地址栏左侧图标允许麦克风权限"
      : m;
    setVoiceMsg(displayMsg);
    if (voiceMsgTimerRef.current !== null) {
      window.clearTimeout(voiceMsgTimerRef.current);
      voiceMsgTimerRef.current = null;
    }
    if (!isPermissionError) {
      voiceMsgTimerRef.current = window.setTimeout(() => {
        voiceMsgTimerRef.current = null;
        setVoiceMsg(null);
      }, VOICE_MSG_TTL_MS);
    }
  }, []);
  useEffect(() => () => {
    if (voiceMsgTimerRef.current !== null) window.clearTimeout(voiceMsgTimerRef.current);
  }, []);
  const voiceSupported = isVoiceRecordingSupported();
  const voiceEnabled = voiceSupported && !!getVoiceToken;
  const voiceUnavailableReason = !voiceSupported
    ? "当前浏览器不支持语音输入，请用 HTTPS 打开并允许使用麦克风"
    : !getVoiceToken
      ? "语音输入需登录后在正式会话中使用"
      : null;
  const handleVoiceClick = () => {
    if (voiceUnavailableReason) {
      toast(voiceUnavailableReason, "info");
      return;
    }
    if (voiceState === "connecting" || voiceState === "transcribing") {
      return;
    }
    clearVoiceMsg();
    setVoiceToggleNonce((n) => n + 1);
  };

  const pred = useComposerPrediction(
    value, draftKey, prediction, disabled, busy, goalDraftActive,
    attachments.length > 0, Boolean(replyTo), ref, setValue,
  );
  const [
    predHintId, predScrollTop, setPredScrollTop, composing, setPredComposing, setPredCaretAtEnd,
    setPredDismissed, setPredDeletedTo, predGhostRest, predSendable, onPredShown, acceptPred,
  ] = pred;
  const paste = useComposerPaste(props, ref, value, setValue, composing, onFiles);
  const slash = useComposerSlashMenu(
    value, disabled || assistantMode, effectiveAuth, canGoal, Boolean(swarmSupported),
    Boolean(onQuickAskCommand), Boolean(onCompactCommand), Boolean(onOpenContextHealth),
    ref, setValue, addSkill, triggerGoalIntent, Boolean(modelSlot), !!props.persistentAvailable,
  );
  const [slashMenuId, , slashOpen, slashActiveIndex, setSlashIndex, setSlashDismissedFor] = slash;
  const valueRef = useRef(value);
  valueRef.current = value;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const handleStartEditing = useCallback((info: ComposerEditingInfo) => {
    if (!editingRestoreRef.current) {
      editingRestoreRef.current = { value: valueRef.current, attachments: attachmentsRef.current };
    }
    setEditingInfo(info);
  }, []);
  const handleRestorePrefillMedia = useCallback(
    (mediaList: MediaRef[]) => {
      const owner = { key: draftKey, epoch: getComposerAttachEpoch() };
      const restored: OwnedAttach[] = mediaList.map((m, idx) => {
        const fallbackName =
          m.kind === "image"
            ? `图片 ${idx + 1}`
            : m.kind === "audio"
              ? `音频 ${idx + 1}`
              : m.kind === "video"
                ? `视频 ${idx + 1}`
                : `附件 ${idx + 1}`;
        const directPreview =
          m.kind === "image"
            ? (m.localSrc || (m.url && /^(https?:|data:|blob:)/.test(m.url) ? m.url : undefined))
            : undefined;
        return {
          id: nextComposerAttachId(),
          owner,
          name: m.filename?.trim() || fallbackName,
          size: 0,
          kind: m.kind,
          status: "done",
          media: m,
          previewUrl: directPreview,
        };
      });
      setAttachments(restored);
    },
    [draftKey, setAttachments],
  );
  const cancelEditing = useCallback(() => {
    const prev = editingRestoreRef.current;
    editingRestoreRef.current = null;
    setEditingInfo(null);
    if (prev) {
      setValue(prev.value);
      setAttachments(prev.attachments);
    } else {
      setValue("");
      setAttachments([]);
    }
    requestAnimationFrame(() => ref.current?.focus());
  }, [setValue, setAttachments]);
  const prevDraftKeyRef = useRef(draftKey);
  useLayoutEffect(() => {
    const prev = prevDraftKeyRef.current;
    if (prev === draftKey) return;
    prevDraftKeyRef.current = draftKey;
    const isMaterializing = prev === "new" || (typeof prev === "string" && prev.endsWith(":new"));
    const prevSnapshot = {
      ...mountedContextRef.current,
      editingRestore: editingRestoreRef.current,
    };
    setAttachNotice(null);
    if (isMaterializing) {
      if (prev) composerContextCache.delete(prev);
      writeCachedComposerContext(draftKey, prevSnapshot);
    } else {
      writeCachedComposerContext(prev, prevSnapshot);
      setGoalDraftArmed(false);
      setGoalCardMode("collapsed");
      const restored = readCachedComposerContext(draftKey);
      setMountedSkills(restored?.mountedSkills ?? []);
      setMountedPlugins(restored?.mountedPlugins ?? []);
      setMountedTasks(restored?.mountedTasks ?? []);
      setMountedLibraryFiles(restored?.mountedLibraryFiles ?? []);
      setRoundtableHandoff(restored?.handoffDraft ?? null);
      setEditingInfo(restored?.editingInfo ?? null);
      editingRestoreRef.current = restored?.editingRestore ?? null;
    }
    setPlusOpen(false);
    setPreview(null);
    clearVoiceMsg();
    setSlashDismissedFor(null);
    setPredDismissed(null);
  }, [
    draftKey, setAttachNotice, setPreview, clearVoiceMsg,
    setSlashDismissedFor, setPredDismissed,
  ]);
  useEffect(() => {
    if (prevDraftKeyRef.current !== draftKey) return;
    writeCachedComposerContext(draftKey, {
      mountedSkills,
      mountedPlugins,
      mountedTasks,
      mountedLibraryFiles,
      handoffDraft,
      editingInfo,
      editingRestore: editingRestoreRef.current,
    });
  }, [
    draftKey,
    mountedSkills,
    mountedPlugins,
    mountedTasks,
    mountedLibraryFiles,
    handoffDraft,
    editingInfo,
  ]);
  useComposerPrefill(
    prefill,
    replyTo,
    ref,
    setValue,
    mergeLibraryFiles,
    setRoundtableHandoff,
    build.restoreMode,
    handleRestorePrefillMedia,
    handleStartEditing,
  );
  const appendModePrefillRef = useRef<ComposerPrefill | null>(null);
  useEffect(() => {
    if (!prefill || prefill.mode !== "append" || appendModePrefillRef.current === prefill) return;
    if (!prefill.appMode && !prefill.websiteMode) return;
    appendModePrefillRef.current = prefill;
    build.restoreMode(prefill.appMode ? "app" : "website");
  }, [prefill, build.restoreMode]);
  const appliedTaskPrefillRef = useRef<WeakSet<ComposerPrefill>>(new WeakSet());
  useEffect(() => {
    if (assistantMode || !prefill?.mountedTasks?.length) return;
    if (appliedTaskPrefillRef.current.has(prefill)) return;
    appliedTaskPrefillRef.current.add(prefill);
    mergeTasks(prefill.mountedTasks);
  }, [assistantMode, prefill, mergeTasks]);

  const draftBusyRef = useRef(false);
  const hasText = value.trim().length > 0;
  draftBusyRef.current = hasText || attachments.length > 0 || !!replyTo;
  useEffect(() => appUpdate.registerBusyProbe(() => draftBusyRef.current), []);

  const hasRunningDraft = hasText || attachments.length > 0 || hasMountedContext;
  const showRunningSend = Boolean(busy && !stopping && hasRunningDraft);
  const showPrimaryStop = Boolean(busy && !stopping && !hasRunningDraft);
  const canSend =
    !props.draftOnly &&
    (hasText || doneMedia.length > 0 || hasMountedContext) &&
    !uploading &&
    !attachFailed &&
    !overTotal;
  const draftVolatile = useMemo(() => !!draftKey && draftExceedsStorage(value), [draftKey, value]);

  const submitOwnerKey = draftKey ?? "__default__";
  const submittingKeysRef = useRef<Set<string>>(new Set());
  const [submittingKeys, setSubmittingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const submitting = submittingKeys.has(submitOwnerKey);
  const ownerRevisionsRef = useRef<Map<string, OwnerRevisionRecord>>(new Map());
  const revision = trackOwnerRevision(
    ownerRevisionsRef.current, submitOwnerKey, attachSettled, value, attachments, replyTo,
  );
  const latestSubmitRef = useRef<SubmitSnapshot>([value, attachments, draftKey, replyTo, submitOwnerKey, revision]);
  latestSubmitRef.current = [value, attachments, draftKey, replyTo, submitOwnerKey, revision];
  const actionReply = useSystemActionReply(
    props.systemActionSessionId, currentAgentId, props.sessionMessages, value,
    !disabled && !props.draftOnly && !assistantMode && !busy && !stopping && !submitting &&
      !swarmMode && !goalDraftActive && !editingInfo && !roundtableHandoff && !hasMountedContext &&
      !replyTo && !attachments.length && !build.app && !build.website,
  );
  actionReplyArmRef.current = actionReply.armText;

  useDesktopComputerInput({
    owner: props.computerInput,
    disabled: Boolean(disabled || props.draftOnly || stopping || submitting || actionReply.pending || voiceState !== "idle" || composing),
    occupied: Boolean(value || attachments.length || replyTo || hasMountedContext ||
      goalDraftActive || editingInfo || roundtableHandoff || build.app || build.website),
    busy: Boolean(busy),
    send: onSend,
    stage: (text) => {
      setValue((old) => old || text);
      ref.current?.focus();
    },
  });

  // Handle the explicit browser gesture locally, never via queued or reconstructed chat.
  const submitFromUser = (trusted: boolean, prediction = false) => {
    if (actionReply.pending) return;
    const candidateText = value.trim() ? value : (prediction ? (predSendable ?? "") : "");
    const canConfirmDirect = trusted && !composing && canSend && actionReply.canSendText(candidateText);
    if (!actionReply.armed && !canConfirmDirect) return submit(prediction);
    if (!trusted || composing || !canSend) return;
    const snapshot = latestSubmitRef.current;
    const submittedText = value.trim() ? value : candidateText;
    void actionReply.send(trusted, (id, sessionId) =>
      onSend(submittedText, undefined, undefined, { sessionId }, undefined, undefined, id),
      candidateText,
    ).then((accepted) => {
      if (!accepted) {
        toast("请核对确认卡状态，勿重复提交。", "info");
        return;
      }
      clearAfterAcceptedSubmit(
        draftKey, onCancelReply, attachments, setAttachments, revokePreview, clearMountedContext,
        predSendable, setPredDismissed, setValue, snapshot, latestSubmitRef.current,
        ownerRevisionsRef.current, Boolean(value.trim()), false,
      );
    });
  };

  const submit = (sendPrediction = false, onAccepted?: () => void, goalOnly = false) => {
    if (disabled || !canSend || submittingKeysRef.current.has(submitOwnerKey)) return;
    const typed = hasText || doneMedia.length > 0 || hasMountedContext;
    if (!typed && !sendPrediction) return;
    const rawText = typed ? value.trim() : (predSendable ?? "").trim();
    // An obsolete shortcut must not turn into an unintended, billable chat send.
    if (!canGoal && /^\/goal(?:\s|$)/i.test(rawText)) {
      toast("此命令不可用，请去掉 /goal 后直接发送任务。", "info");
      return;
    }
    const slashRan = !assistantMode && tryRunLocalComposerSlashCommand({
      typed, text: rawText, hasAttachments: attachments.length > 0, draftKey,
      clearInput: () => setValue(""),
      onAttachmentBlocked: () => toast("快问小窗暂不支持携带附件，请先移除附件", "info"),
      onQuickAskCommand, onCompactCommand, onOpenContextHealth,
      onGoalSlashCommand: canGoal ? triggerGoalIntent : undefined,
    });
    if (slashRan) return;
    const resolved = resolveGoalSubmitInput(canGoal, visibleGoal, goalDraftActive, typed, rawText, ref, toast);
    if (!resolved[0]) return;
    const [, isGoalSubmit, effectiveRawText] = resolved;
    const request = persistent.prepare(effectiveRawText, isGoalSubmit || goal?.status === "active", doneMedia.length > 0, () => setValue(""));
    if (!request) return;
    const ctxLines = assistantMode ? [] : buildComposerContextLines(build.website, mountedSkills, mountedPlugins, mountedTasks, mountedLibraryFiles, build.app);
    const text = ctxLines.length === 0 ? request.text : request.text ? `${ctxLines.join("\n")}\n\n${request.text}` : ctxLines.join("\n");
    const snapshot = latestSubmitRef.current;
    submittingKeysRef.current.add(submitOwnerKey);
    const addKey = () => setSubmittingKeys((p) => (p.has(submitOwnerKey) ? p : new Set(p).add(submitOwnerKey)));
    const resetSubmit = () => {
      if (!submittingKeysRef.current.delete(submitOwnerKey)) return;
      setSubmittingKeys((p) => {
        if (!p.has(submitOwnerKey)) return p;
        const next = new Set(p);
        next.delete(submitOwnerKey);
        return next;
      });
    };
    const clearSubmittedDraft = (clearContextAndMedia: boolean) =>
      clearAfterAcceptedSubmit(
        draftKey, onCancelReply, attachments, setAttachments, revokePreview, clearMountedContext,
        predSendable, setPredDismissed, setValue, snapshot, latestSubmitRef.current,
        ownerRevisionsRef.current, typed, clearContextAndMedia,
      );
    const finish = (sent: unknown) => {
      resetSubmit();
      if (sent === false) return;
      if (request.persistent) persistent.accepted();
      onAccepted?.();
      clearSubmittedDraft(true);
    };
    if (isGoalSubmit && onSetGoal) {
      addKey();
      void runGoalSubmitFlow(
        goal, replyTo, onSend, doneMedia, setGoalDraftArmed, onSetGoal,
        effectiveRawText, text, goalOnly, toast, resetSubmit, clearSubmittedDraft, finish, roundtableHandoff,
      );
      return;
    }
    try {
      const mediaArg = doneMedia.length ? doneMedia : undefined;
      const replyArg = replyTo ?? undefined;
      const sent = request.persistent
        ? onSend(text, mediaArg, replyArg, undefined, roundtableHandoff ?? undefined, true)
        : roundtableHandoff
        ? onSend(text, mediaArg, replyArg, undefined, roundtableHandoff)
        : onSend(text, mediaArg, replyArg);
      if (sent && typeof (sent as Promise<unknown>).then === "function") {
        addKey();
        void (sent as Promise<unknown>).then(finish, resetSubmit);
      } else {
        finish(sent);
      }
    } catch {
      resetSubmit();
    }
  };

  const submitRunningQueue = () => {
    if (disabled || !canSend || stopping || !hasRunningDraft) return;
    submit(false, () => toast("已加入队列，本轮结束后发送", "info"), true);
  };

  const handleStopTurn = () => {
    if (stopping || disabled) return;
    onStop?.();
  };

  const hasBoundRepo = Boolean(onOpenRepo && repoSelection?.selected);
  const effectivePlaceholder = resolveEffectivePlaceholder(
    goalDraftActive, build.app, build.website, placeholder, swarmMode,
  );

  const resolvedTrayItems = useMemo(
    () => buildBuiltinTrayItems(build.tray, projectSlot, hasBoundRepo, onOpenRepo, repoSelection, trayItems),
    [build.tray, hasBoundRepo, onOpenRepo, projectSlot, repoSelection, trayItems],
  );

  const hasGoalCard = Boolean(visibleGoal && canGoal);
  const hasTray = resolvedTrayItems.length > 0 || hasGoalCard;
  const hasGuaranteedTrayItems = resolvedTrayItems.some((item) => item.id !== "project");
  const hasGuaranteedTray = hasGoalCard || hasGuaranteedTrayItems;
  const [trayExpanded, setTrayExpanded] = useState(false);
  const trayHiddenCount = Math.max(0, resolvedTrayItems.length - 1);
  const trayStackDepth =
    !trayExpanded && trayHiddenCount > 0 && hasGuaranteedTrayItems ? Math.min(2, trayHiddenCount) : 0;
  useEffect(() => {
    if (trayHiddenCount === 0 && trayExpanded) setTrayExpanded(false);
  }, [trayHiddenCount, trayExpanded]);

  const plusSlot = assistantMode ? null : (
    <ComposerPlusMenu
      open={plusOpen}
      onOpenChange={setPlusOpen}
      disabled={disabled}
      canGoal={canGoal}
      visibleGoal={visibleGoal}
      goalDraftArmed={goalDraftActive}
      onOpenGoal={triggerGoalIntent}
      onOpenRepo={onOpenRepo}
      repoSelection={repoSelection}
      auth={effectiveAuth}
      recentSessions={recentSessions}
      selectedSkillNames={skillNames}
      selectedPluginIds={pluginIds}
      selectedTaskIds={taskIds}
      selectedLibraryIds={libraryIds}
      onSelectSkill={toggleSkill}
      onSelectPlugin={togglePlugin}
      onOpenPluginsManage={onOpenPluginsManage}
      onSelectRecentSession={toggleTask}
      onSelectLibraryFile={toggleLibraryFile}
      websiteMode={build.website}
      onToggleWebsiteMode={build.toggleWebsite}
      appMode={build.app}
      onToggleAppMode={build.toggleApp}
      appDraftKey={props.buildModeKey ?? draftKey}
      onAppDraft={appendAppDraft}
      activePlugins={activePlugins}
      studioEligible={props.studioEligible}
      knownAgents={knownAgents}
      currentAgentId={currentAgentId ?? activeExpert?.slug}
      activeExpertName={activeExpert?.name ?? null}
      activeExpertIsTeam={Boolean(activeExpert?.isTeam)}
      activeExpertTeamId={activeExpertTeamId ?? (activeExpert?.isTeam ? activeExpert.slug : null)}
      onSelectExpert={onSelectExpert}
      onSelectExpertTeam={onSelectExpertTeam}
      onOpenExperts={onOpenExperts}
      onOpenPluginAuth={onOpenPluginAuth}
    />
  );

  const attachSlot = onUpload ? (
    <label
      htmlFor={fileInputId} aria-label="添加附件" title="添加附件" role="button"
      tabIndex={disabled ? -1 : 0} aria-disabled={disabled || undefined}
      data-product-feature={PRODUCT_CAPABILITIES.files.id}
      onKeyDown={(e) => handleAttachLabelKeyDown(e, disabled)}
      className={cn(CIRCLE_TOOL_BTN_CLASS, "cursor-pointer", disabled && "pointer-events-none opacity-50")}
    >
      <Paperclip size={15} strokeWidth={1.65} />
    </label>
  ) : undefined;

  const dockBody = (
    <>
      {actionReply.banner}
      {environmentPreparing && <EnvironmentPrepBar />}
      <ComposerUploadLimitNotice limitMsg={limitMsg} />
      {replyTo && renderReplyQuote(replyTo, onCancelReply)}
      {attachments.length > 0 && renderAttachList(att, annotate, annotateUnavailableReason)}
      <ImageCapabilityNotice attachments={attachments} model={props.activeModel} modelId={props.activeModelId} onSwitchModel={props.onOpenModelPicker} />
      {hasMountedContext &&
        renderContextChips(
          mountedSkills, mountedPlugins, mountedTasks, mountedLibraryFiles,
          toggleSkill, togglePlugin, toggleTask, toggleLibraryFile, developerMode,
        )}
      <ComposerStatusStrip
        stopping={stopping}
        attachFailed={attachFailed}
        uploading={uploading}
        draftVolatile={draftVolatile}
        valueLength={value.length}
      />
      <div
        className="px-2.5 pb-2.5 pt-3 min-[380px]:px-3 sm:px-4 sm:pt-3.5"
        data-product-entry-scope="composer-primary"
        data-product-feature={PRODUCT_CAPABILITIES.chatBasics.id}
      >
        {(activeExpert || goalDraftActive || roundtableHandoff) &&
          renderExpertGoalRow(
            activeExpert, goalDraftActive, disabled, onClickExpertPill, onClearExpert,
            () => {
              setGoalDraftArmed(false);
              requestAnimationFrame(() => ref.current?.focus());
            },
            roundtableHandoff,
            () => {
              setRoundtableHandoff(null);
              requestAnimationFrame(() => ref.current?.focus());
            },
          )}
        <ComposerInputRow
          textareaRef={ref}
          value={value}
          disabled={disabled && !props.draftOnly}
          editingInfo={editingInfo}
          slashOpen={slashOpen}
          slashMenuId={slashMenuId}
          slashActiveIndex={slashActiveIndex}
          predGhostRest={predGhostRest}
          predHintId={predHintId}
          predScrollTop={predScrollTop}
          coarsePointer={coarsePointer}
          fontSize={fontSize}
          effectivePlaceholder={effectivePlaceholder}
          onFocus={() => onInputFocus?.()}
          onChange={(e) => {
            paste.confirm(e);
            const nextValue = e.target.value;
            actionReply.onInput(e.nativeEvent as InputEvent, nextValue);
            if (value.trim().length === 0 && nextValue.trim().length > 0) onInputFirstChar?.();
            setValue(nextValue);
            setSlashIndex(0);
            setSlashDismissedFor(null);
            setPredCaretAtEnd(e.target.selectionEnd === nextValue.length);
            const inputType = (e.nativeEvent as InputEvent).inputType ?? "";
            setPredDeletedTo(inputType.startsWith("delete") ? { key: draftKey, value: nextValue } : null);
          }}
          onScroll={(e) => setPredScrollTop(e.currentTarget.scrollTop)}
          onSelect={(e) => {
            const el = e.currentTarget;
            setPredCaretAtEnd(el.selectionStart === el.selectionEnd && el.selectionEnd === el.value.length);
          }}
          onCompositionStart={() => setPredComposing(true)}
          onCompositionEnd={() => setPredComposing(false)}
          onPaste={paste.onPaste}
          onKeyDown={(e) => {
            if (e.key === "Escape" && editingInfo && !slashOpen && !replyTo && !isImeComposing(e, composing)) {
              e.preventDefault();
              e.stopPropagation();
              cancelEditing();
              return;
            }
            handleComposerKeyDown(
              e, props, slash, pred, goalDraftActive, setGoalDraftArmed, value, setValue, ref,
              coarsePointer, hasRunningDraft, submitRunningQueue, () => submitFromUser(e.isTrusted),
            );
          }}
          onPredShown={onPredShown}
          onAcceptPred={() => {
            if (predGhostRest) actionReply.armText(value + predGhostRest);
            acceptPred();
          }}
          onCancelEditing={cancelEditing}
        />
        {paste.tableAction}
        {renderComposerBottomToolbar(
          disabled, busy, stopping, swarmMode, persistent.wrap(modelSlot), att, pred, voiceState,
          voiceUnavailableReason, handleVoiceClick, plusSlot, attachSlot, submitting || actionReply.pending, canSend,
          showRunningSend, showPrimaryStop, handleStopTurn, (event) => {
            if (showPrimaryStop) return handleStopTurn();
            if (showRunningSend) return submitRunningQueue();
            if (!busy) submitFromUser(event.isTrusted, false);
          },
          actionReply.armed,
          actionReply.high,
        )}
      </div>
    </>
  );

  return (
    <div className="mx-auto w-full max-w-3xl px-3 sm:px-4">
      {banner}
      <div className="relative">
        {slashOpen && renderSlashMenu(slash, skillNames)}
        {renderTrayShell(
          disabled, swarmMode, onSetGoal, onGoalAction, att, visibleGoal, goalCardMode,
          setGoalCardMode, goalEditFocusNonce, resolvedTrayItems, trayExpanded, setTrayExpanded,
          hasTray, hasGuaranteedTray, hasGuaranteedTrayItems, trayStackDepth, dockBody,
        )}
      </div>
      {renderVoiceAndLightbox(
        voiceEnabled, voiceMsg, voiceState, setVoiceState, voiceToggleNonce,
        onVoiceText, onVoiceErr, preview, setPreview, getVoiceToken, clearVoiceMsg,
      )}
    </div>
  );
});

function buildBuiltinTrayItems(
  buildTray: ComposerTrayItem | null,
  projectSlot: ReactNode,
  hasBoundRepo: boolean,
  onOpenRepo: (() => void) | undefined,
  repoSelection: ComposerProps["repoSelection"],
  trayItems: readonly (ComposerTrayItem | null | undefined | false)[] | undefined,
): ComposerTrayItem[] {
  const builtinTrayItems: (ComposerTrayItem | null)[] = [
    buildTray,
    projectSlot
      ? {
          id: "project",
          priority: COMPOSER_TRAY_PRIORITY.CONTEXT + 5,
          label: "项目",
          render: () => (
            <span
              className="inline-flex min-w-0 max-w-full items-center empty:hidden"
              data-testid="composer-project-slot"
            >
              {projectSlot}
            </span>
          ),
        }
      : null,
    hasBoundRepo && onOpenRepo
      ? {
          id: "repo",
          priority: COMPOSER_TRAY_PRIORITY.CONTEXT,
          label: "GitHub 仓库",
          render: () => (
            <span className="inline-flex min-w-0 max-w-full items-center" data-testid="composer-repo-slot">
              <LazyBoundary fallback={null}>
                <RepoPill selection={repoSelection ?? null} onClick={onOpenRepo} compact />
              </LazyBoundary>
            </span>
          ),
        }
      : null,
  ];
  return resolveComposerTrayItems(builtinTrayItems, trayItems);
}

function ComposerUploadLimitNotice({ limitMsg }: { limitMsg: string | null }) {
  if (!limitMsg) return null;
  return (
    <output
      data-testid="composer-upload-total-limit"
      className="mx-3 mt-3 block text-caption text-danger sm:mx-4"
      aria-live="polite"
    >
      {limitMsg}
    </output>
  );
}

function handleAttachLabelKeyDown(
  e: React.KeyboardEvent<HTMLLabelElement>,
  disabled: boolean | undefined,
) {
  if (disabled) return;
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    e.currentTarget.click();
  }
}

function resolveEffectivePlaceholder(
  goalDraftActive: boolean,
  appMode: boolean,
  websiteMode: boolean,
  placeholder: string | undefined,
  swarmMode: boolean,
): string {
  if (goalDraftActive) return GOAL_DRAFT_PLACEHOLDER;
  if (appMode) return "想做什么应用，或想改哪里？";
  if (websiteMode) return WEBSITE_MODE_PLACEHOLDER;
  return placeholder ?? (swarmMode ? SWARM_PLACEHOLDER : `给${BRAND.name}发消息…`);
}

type ComposerInputRowProps = {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  value: string;
  disabled?: boolean;
  editingInfo: ComposerEditingInfo | null;
  slashOpen: boolean;
  slashMenuId: string;
  slashActiveIndex: number;
  predGhostRest: string | null;
  predHintId: string;
  predScrollTop: number;
  coarsePointer: boolean;
  fontSize?: "default" | "large";
  effectivePlaceholder: string;
  onFocus: () => void;
  onChange: React.ChangeEventHandler<HTMLTextAreaElement>;
  onScroll: React.UIEventHandler<HTMLTextAreaElement>;
  onSelect: React.ReactEventHandler<HTMLTextAreaElement>;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  onPaste: React.ClipboardEventHandler<HTMLTextAreaElement>;
  onKeyDown: React.KeyboardEventHandler<HTMLTextAreaElement>;
  onPredShown: (rest: string, px: number) => void;
  onAcceptPred: () => void;
  onCancelEditing: () => void;
};

function ComposerInputRow({
  textareaRef, value, disabled, editingInfo, slashOpen, slashMenuId, slashActiveIndex,
  predGhostRest, predHintId, predScrollTop, coarsePointer, fontSize, effectivePlaceholder,
  onFocus, onChange, onScroll, onSelect, onCompositionStart, onCompositionEnd,
  onPaste, onKeyDown, onPredShown, onAcceptPred, onCancelEditing,
}: ComposerInputRowProps) {
  return (
    <div
      className={cn("relative flex", editingInfo && "mr-8 max-sm:mr-12 [@media(hover:none)]:mr-12")}
      data-testid="composer-input-row"
    >
      <textarea
        data-product-feature={PRODUCT_CAPABILITIES.chatBasics.id}
        ref={textareaRef}
        rows={1}
        value={value}
        disabled={disabled}
        role={slashOpen ? "combobox" : undefined}
        aria-label="消息输入框"
        aria-autocomplete="list"
        aria-expanded={slashOpen ? true : undefined}
        aria-controls={slashOpen ? slashMenuId : undefined}
        aria-activedescendant={slashOpen ? `${slashMenuId}-opt-${slashActiveIndex}` : undefined}
        aria-describedby={predGhostRest ? predHintId : undefined}
        onFocus={onFocus}
        onChange={onChange}
        onScroll={onScroll}
        onSelect={onSelect}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={onCompositionEnd}
        onPaste={onPaste}
        onKeyDown={onKeyDown}
        enterKeyHint={coarsePointer ? "enter" : "send"}
        placeholder={value === "" && predGhostRest ? "" : effectivePlaceholder}
        className={cn(
          "max-h-[min(140px,28dvh,calc(var(--oc-visual-height,100dvh)*0.28))] min-h-[28px] w-full flex-1 resize-none bg-transparent py-0.5 leading-relaxed text-fg outline-none placeholder:text-faint disabled:opacity-50 sm:max-h-[min(240px,34dvh,calc(var(--oc-visual-height,100dvh)*0.34))]",
          fontSize === "large" ? "text-lg" : "text-base md:text-sm",
        )}
      />
      {predGhostRest && (
        <LazyBoundary fallback={null}>
          <ComposerPrediction
            value={value}
            rest={predGhostRest}
            large={fontSize === "large"}
            hintId={predHintId}
            scrollTop={predScrollTop}
            coarsePointer={coarsePointer}
            onShown={onPredShown}
            onAccept={onAcceptPred}
          />
        </LazyBoundary>
      )}
      {editingInfo && (
        <IconButton
          data-product-control
          aria-label="取消编辑"
          title="取消编辑并恢复原草稿"
          size="sm"
          onClick={onCancelEditing}
          className="absolute left-full top-0 ml-1 max-sm:-top-2 [@media(hover:none)]:-top-2"
        >
          <X size={15} strokeWidth={1.75} aria-hidden />
        </IconButton>
      )}
    </div>
  );
}

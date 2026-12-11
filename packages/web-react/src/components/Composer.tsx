import type { MessageReplyQuote, RoundtableHandoffPayload } from "@openclaude/protocol/browser";
import type { GoalStateSnapshot } from "@openclaude/protocol/goalState";
import { Check, Paperclip } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useComposerDraft } from "../hooks/useComposerDraft";
import { useOptionalAuth } from "../hooks/useProjectScope";
import type { VoiceState } from "../hooks/useVoiceInput";
import type { Agent } from "../lib/agents";
import { appUpdate } from "../lib/appUpdate";
import { BRAND } from "../lib/brand";
import type { MediaRef } from "../lib/chat/frames";
import type { SessionContextPressureState } from "../lib/chat/model";
import { draftExceedsStorage } from "../lib/composerDraft";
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
  clipboardFiles,
  isVoiceRecordingSupported,
  tryRunLocalComposerSlashCommand,
} from "./chat/composerSteeringHelper";
import {
  COMPOSER_TRAY_PRIORITY,
  resolveComposerTrayItems,
  type ComposerTrayItem,
} from "./chat/composerTray";
import { useImageEditActions } from "./chat/imageEditActions";
import { EnvironmentPrepBar, renderAttachList, renderContextChips, renderExpertGoalRow, renderReplyQuote, renderTrayShell, renderVoiceAndLightbox, type ComposerActiveExpert } from "./composer/ComposerBlocks";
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
import {
  handleComposerKeyDown,
  useComposerPrediction,
  useComposerPrefill,
  useComposerSlashMenu,
  type ComposerPrefill,
  type ComposerSlashMenuState,
} from "./composer/useComposerSlashAndPrefill";
import { useToast } from "./ui";
import { SolarIcon } from "./ui/SolarIcons";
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

export type ComposerProps = {
  /** 发送：当前正文 + 可选已上传媒体 + 可选精确引用快照 + 可选物化目标会话。 */
  onSend: (
    text: string,
    media?: MediaRef[],
    replyTo?: MessageReplyQuote,
    target?: { sessionId: string; projectId?: string | null },
    roundtableHandoff?: RoundtableHandoffPayload,
  ) => unknown;
  busy?: boolean;
  /** The same send/stop control is settling an acknowledged Stop. */
  stopping?: boolean;
  onStop?: () => void;
  disabled?: boolean;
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
  websiteMode?: boolean;
  onToggleWebsiteMode?: () => void;
  activeExpert?: ComposerActiveExpert | null;
  onClickExpertPill?: () => void;
  onClearExpert?: () => void;
  activePlugins?: readonly ComposerActivePluginSummary[];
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

function renderSlashMenu(slash: ComposerSlashMenuState, selectedSkillNames: ReadonlySet<string>) {
  const [menuId, matches, , activeIndex, setIndex, , applyItem] = slash;
  return (
    <div
      id={menuId}
      role="listbox"
      tabIndex={-1}
      aria-label="快捷指令与技能"
      data-testid="composer-slash-menu"
      className="oc-surface-popover absolute inset-x-0 bottom-full z-[var(--z-popover-inline)] mb-2 max-h-72 overflow-y-auto rounded-2xl p-1.5 animate-in"
    >
      {matches.map((item, idx) => {
        const active = idx === activeIndex;
        const isSkill = item.kind === "skill";
        return (
          <button
            key={isSkill ? `skill:${item.slug}` : `cmd:${item.cmd}`}
            id={`${menuId}-opt-${idx}`}
            type="button"
            role="option"
            aria-selected={active}
            data-slash-cmd={item.cmd}
            data-slash-skill={isSkill ? item.slug : undefined}
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => setIndex(idx)}
            onClick={() => applyItem(item)}
            className={cn(
              "flex min-h-9 w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-meta transition-colors [@media(hover:none)]:min-h-11",
              active ? "bg-hover text-fg" : "text-muted hover:bg-hover/70 hover:text-fg",
            )}
          >
            {isSkill ? (
              <>
                <span
                  aria-hidden
                  className={cn("oc-icon-badge size-6 shrink-0 rounded-md", active && "oc-icon-badge-accent")}
                >
                  <SolarIcon name="skills" size={14} tone={active ? "inherit" : "semantic"} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline gap-1.5">
                    <span className="truncate font-semibold text-fg">{item.title}</span>
                    <span className="shrink-0 font-mono text-caption text-accent">{item.cmd}</span>
                  </span>
                  {item.summary && (
                    <span className="mt-0.5 block truncate text-caption text-muted">{item.summary}</span>
                  )}
                </span>
                {selectedSkillNames.has(item.slug) && (
                  <Check size={13} strokeWidth={2} aria-hidden className="shrink-0 text-accent" />
                )}
              </>
            ) : (
              <>
                <span
                  aria-hidden
                  className={cn(
                    "oc-icon-badge size-6 rounded-md font-mono text-caption font-semibold",
                    active && "oc-icon-badge-accent",
                  )}
                >
                  /
                </span>
                <span className="shrink-0 font-mono font-semibold text-accent">{item.label}</span>
                <span className="min-w-0 flex-1 truncate text-caption text-muted">{item.desc}</span>
              </>
            )}
            {active && (
              <kbd aria-hidden className="oc-kbd hidden shrink-0 sm:inline-flex">
                ↵
              </kbd>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function Composer(props: ComposerProps) {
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

  const toast = useToast();
  const { annotate, annotateUnavailableReason } = useImageEditActions();
  const contextAuth = useOptionalAuth();
  const effectiveAuth = auth ?? contextAuth;
  const [internalWebsiteMode, setInternalWebsiteMode] = useState(false);
  const effectiveWebsiteMode = websiteMode ?? internalWebsiteMode;
  const handleToggleWebsiteMode = useCallback(() => {
    if (onToggleWebsiteMode) onToggleWebsiteMode();
    else setInternalWebsiteMode((v) => !v);
  }, [onToggleWebsiteMode]);

  const [mountedSkills, setMountedSkills] = useState<ComposerSkillRef[]>([]);
  const [mountedPlugins, setMountedPlugins] = useState<ComposerActivePluginSummary[]>([]);
  const [mountedTasks, setMountedTasks] = useState<ComposerRecentSession[]>([]);
  const [mountedLibraryFiles, setMountedLibraryFiles] = useState<ComposerLibraryFileRef[]>([]);
  const [roundtableHandoff, setRoundtableHandoff] = useState<RoundtableHandoffPayload | null>(null);
  const skillNames = useMemo(() => new Set(mountedSkills.map((s) => s.name)), [mountedSkills]);
  const pluginIds = useMemo(() => new Set(mountedPlugins.map((p) => p.id)), [mountedPlugins]);
  const taskIds = useMemo(() => new Set(mountedTasks.map((t) => t.id)), [mountedTasks]);
  const libraryIds = useMemo(() => new Set(mountedLibraryFiles.map((f) => f.id)), [mountedLibraryFiles]);
  const hasMountedContext =
    mountedSkills.length > 0 || mountedPlugins.length > 0 || mountedTasks.length > 0 || mountedLibraryFiles.length > 0;
  const toggleSkill = useCallback((s: ComposerSkillRef) => setMountedSkills((p) => toggleByKey(p, s, (x) => x.name)), []);
  const addSkill = useCallback((s: ComposerSkillRef) => {
    setMountedSkills((p) =>
      p.some((x) => x.name === s.name) ? p.map((x) => (x.name === s.name ? { ...x, ...s } : x)) : [...p, s],
    );
  }, []);
  const togglePlugin = useCallback((pl: ComposerActivePluginSummary) => setMountedPlugins((p) => toggleByKey(p, pl, (x) => x.id)), []);
  const toggleTask = useCallback((t: ComposerRecentSession) => setMountedTasks((p) => toggleByKey(p, t, (x) => x.id)), []);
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
  }, []);

  const [value, setValue] = useComposerDraft(draftKey);
  const [coarsePointer] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(pointer: coarse)").matches,
  );
  const ref = useRef<HTMLTextAreaElement>(null);
  const canGoal = !!onSetGoal && !!onGoalAction;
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
  const onVoiceText = useCallback((text: string) => {
    setVoiceMsg(null);
    setValue((v) => (v.trim() ? `${v.trim()} ${text}` : text));
    setTimeout(() => ref.current?.focus(), 0);
  }, [setValue]);
  const onVoiceErr = useCallback((m: string) => {
    setVoiceMsg(m);
    if (voiceMsgTimerRef.current !== null) window.clearTimeout(voiceMsgTimerRef.current);
    voiceMsgTimerRef.current = window.setTimeout(() => {
      voiceMsgTimerRef.current = null;
      setVoiceMsg(null);
    }, VOICE_MSG_TTL_MS);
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
    clearVoiceMsg();
    setVoiceToggleNonce((n) => n + 1);
  };

  const pred = useComposerPrediction(
    value, draftKey, prediction, disabled, busy, goalDraftActive,
    attachments.length > 0, Boolean(replyTo), ref, setValue,
  );
  const [
    predHintId, predScrollTop, setPredScrollTop, , setPredComposing, setPredCaretAtEnd,
    setPredDismissed, setPredDeletedTo, predGhostRest, predSendable, onPredShown,
  ] = pred;
  const slash = useComposerSlashMenu(
    value, disabled, effectiveAuth, canGoal, swarmSupported,
    Boolean(onQuickAskCommand), Boolean(onCompactCommand), Boolean(onOpenContextHealth),
    ref, setValue, addSkill, triggerGoalIntent,
  );
  const [slashMenuId, , slashOpen, slashActiveIndex, setSlashIndex, setSlashDismissedFor] = slash;
  useComposerPrefill(prefill, replyTo, ref, setValue, mergeLibraryFiles, setRoundtableHandoff);

  const prevDraftKeyRef = useRef(draftKey);
  useEffect(() => {
    const prev = prevDraftKeyRef.current;
    if (prev === draftKey) return;
    prevDraftKeyRef.current = draftKey;
    const isMaterializing = prev === "new" || (typeof prev === "string" && prev.endsWith(":new"));
    setAttachNotice(null);
    if (!isMaterializing) {
      setGoalDraftArmed(false);
      setGoalCardMode("collapsed");
      setInternalWebsiteMode(false);
      clearMountedContext();
    }
    setPlusOpen(false);
    setPreview(null);
    clearVoiceMsg();
    setSlashDismissedFor(null);
    setPredDismissed(null);
  }, [
    draftKey, setAttachNotice, setPreview, clearMountedContext, clearVoiceMsg,
    setSlashDismissedFor, setPredDismissed,
  ]);

  const draftBusyRef = useRef(false);
  draftBusyRef.current = value.trim().length > 0 || attachments.length > 0 || !!replyTo;
  useEffect(() => appUpdate.registerBusyProbe(() => draftBusyRef.current), []);

  const hasRunningDraft = Boolean(value.trim() || attachments.length > 0 || hasMountedContext);
  const showRunningSend = Boolean(busy && !stopping && hasRunningDraft);
  const showPrimaryStop = Boolean(busy && !stopping && !hasRunningDraft);
  const canSend =
    (value.trim().length > 0 || doneMedia.length > 0 || !!predSendable || hasMountedContext) &&
    !uploading &&
    !attachFailed &&
    !overTotal;
  const draftVolatile = !!draftKey && draftExceedsStorage(value);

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

  const submit = (sendPrediction = false, onAccepted?: () => void, goalOnly = false) => {
    if (disabled || !canSend || submittingKeysRef.current.has(submitOwnerKey)) return;
    const typed = value.trim().length > 0 || doneMedia.length > 0 || hasMountedContext;
    if (!typed && !sendPrediction) return;
    const rawText = typed ? value.trim() : (predSendable ?? "").trim();
    const slashRan = tryRunLocalComposerSlashCommand({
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
    const ctxLines = buildComposerContextLines(effectiveWebsiteMode, mountedSkills, mountedPlugins, mountedTasks, mountedLibraryFiles);
    const text = ctxLines.length === 0 ? effectiveRawText : effectiveRawText ? `${ctxLines.join("\n")}\n\n${effectiveRawText}` : ctxLines.join("\n");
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
      const sent = roundtableHandoff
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
  const effectivePlaceholder = goalDraftActive
    ? GOAL_DRAFT_PLACEHOLDER
    : (placeholder ??
      (swarmMode
        ? SWARM_PLACEHOLDER
        : effectiveWebsiteMode
          ? WEBSITE_MODE_PLACEHOLDER
          : `给${BRAND.name}发消息…`));

  const resolvedTrayItems = useMemo(() => {
    const builtinTrayItems: (ComposerTrayItem | null)[] = [
      effectiveWebsiteMode
        ? {
            id: "website-mode",
            priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE - 5,
            tone: "info",
            icon: <SolarIcon name="sites" size={14} />,
            label: "网站构建模式",
            detail: "按站点工程规范构建与预览",
            onDismiss: handleToggleWebsiteMode,
            dismissLabel: "关闭网站构建模式",
            testId: "composer-website-mode-tray",
          }
        : null,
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
  }, [effectiveWebsiteMode, handleToggleWebsiteMode, hasBoundRepo, onOpenRepo, projectSlot, repoSelection, trayItems]);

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

  const plusSlot = (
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
      websiteMode={effectiveWebsiteMode}
      onToggleWebsiteMode={handleToggleWebsiteMode}
      activePlugins={activePlugins}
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
      htmlFor={fileInputId}
      aria-label="添加附件"
      title="添加附件"
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled || undefined}
      data-product-feature={PRODUCT_CAPABILITIES.files.id}
      onKeyDown={(e) => {
        if (disabled) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.currentTarget.click();
        }
      }}
      className={cn(CIRCLE_TOOL_BTN_CLASS, "cursor-pointer", disabled && "pointer-events-none opacity-50")}
    >
      <Paperclip size={15} strokeWidth={1.65} />
    </label>
  ) : undefined;

  const dockBody = (
    <>
      {environmentPreparing && <EnvironmentPrepBar />}
      {limitMsg && (
        <output
          data-testid="composer-upload-total-limit"
          className="mx-3 mt-3 block text-caption text-danger sm:mx-4"
          aria-live="polite"
        >
          {limitMsg}
        </output>
      )}
      {replyTo && renderReplyQuote(replyTo, onCancelReply)}
      {attachments.length > 0 && renderAttachList(att, annotate, annotateUnavailableReason)}
      <ImageCapabilityNotice attachments={attachments} model={props.activeModel} modelId={props.activeModelId} onSwitchModel={props.onOpenModelPicker} />
      {hasMountedContext &&
        renderContextChips(
          mountedSkills, mountedPlugins, mountedTasks, mountedLibraryFiles,
          toggleSkill, togglePlugin, toggleTask, toggleLibraryFile,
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
        <div className="relative flex" data-testid="composer-input-row">
          <textarea
            data-product-feature={PRODUCT_CAPABILITIES.chatBasics.id}
            ref={ref}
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
            onFocus={() => onInputFocus?.()}
            onChange={(e) => {
              const wasEmpty = value.trim().length === 0;
              const nextValue = e.target.value;
              if (wasEmpty && nextValue.trim().length > 0) onInputFirstChar?.();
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
            onPaste={(e) => {
              if (!onUpload) return;
              const files = clipboardFiles(e.clipboardData);
              if (files.length === 0) return;
              e.preventDefault();
              void onFiles(files);
            }}
            onKeyDown={(e) =>
              handleComposerKeyDown(
                e, props, slash, pred, goalDraftActive, setGoalDraftArmed, value, setValue, ref,
                coarsePointer, hasRunningDraft, submitRunningQueue, submit,
              )
            }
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
                onShown={onPredShown}
              />
            </LazyBoundary>
          )}
        </div>
        {renderComposerBottomToolbar(
          disabled, busy, stopping, swarmMode, modelSlot, att, pred, voiceState,
          voiceUnavailableReason, handleVoiceClick, plusSlot, attachSlot, submitting, canSend,
          showRunningSend, showPrimaryStop, handleStopTurn, () => {
            if (showPrimaryStop) {
              handleStopTurn();
              return;
            }
            if (showRunningSend) {
              submitRunningQueue();
              return;
            }
            if (busy) return;
            submit(true);
          },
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
        onVoiceText, onVoiceErr, preview, setPreview, getVoiceToken,
      )}
    </div>
  );
}

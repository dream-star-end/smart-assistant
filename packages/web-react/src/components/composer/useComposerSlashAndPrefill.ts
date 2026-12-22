import type { BuildMode, MessageReplyQuote, RoundtableHandoffPayload } from "@openclaude/protocol/browser";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import type { MediaRef } from "../../lib/chat/frames";
import { useDeveloperMode } from "../../lib/developerMode";
import { completionFor, type InputPrediction } from "../../lib/inputCompletion";
import { findStarterPlaceholderRange } from "../../lib/starterPlaceholder";
import type { SkillSummary } from "../../lib/types";
import type {
  ComposerAuthInput,
  ComposerLibraryFileRef,
  ComposerRecentSession,
  ComposerSkillRef,
} from "../ComposerPlusMenu";
import { availableSlashCommands, isImeComposing } from "../chat/composerSteeringHelper";
import type { filterComposerSkills as FilterComposerSkillsFn } from "../../lib/composerSkillsHelper";

export type ComposerEditingInfo = {
  messageId: string;
};

// 已经盖进输入框的预填(按对象认,跨卸载重挂保留;见预填 effect)。
export type ComposerPrefill = {
  text: string;
  nonce: number;
  mode?: "replace" | "append";
  selectPlaceholder?: boolean;
  appMode?: boolean;
  websiteMode?: boolean;
  libraryFiles?: ComposerLibraryFileRef[];
  mountedTasks?: ComposerRecentSession[];
  media?: MediaRef[];
  editingInfo?: ComposerEditingInfo;
  roundtableHandoff?: RoundtableHandoffPayload;
};

const appliedPrefills = new WeakSet<ComposerPrefill>();

export type ComposerSlashItem =
  | { kind: "command"; cmd: string; title: string; label: string; desc: string; aliases?: readonly string[] }
  | { kind: "skill"; cmd: string; slug: string; title: string; summary: string; skill: SkillSummary };

export function useComposerPrefill(
  prefill: ComposerPrefill | null | undefined,
  replyTo: MessageReplyQuote | null | undefined,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  setValue: (next: SetStateAction<string>) => void,
  onMergeLibraryFiles: (files: ComposerLibraryFileRef[]) => void,
  onRoundtableHandoff?: (handoff: RoundtableHandoffPayload) => void,
  onRestoreBuildMode?: (mode: BuildMode) => void,
  onRestoreMedia?: (media: MediaRef[]) => void,
  onStartEditing?: (info: ComposerEditingInfo) => void,
) {
  useLayoutEffect(() => {
    if (!prefill || appliedPrefills.has(prefill)) return;
    appliedPrefills.add(prefill);
    if (prefill.editingInfo) {
      onStartEditing?.(prefill.editingInfo);
    }
    if (prefill.mode !== "append" && (prefill.appMode || prefill.websiteMode)) {
      onRestoreBuildMode?.(prefill.appMode ? "app" : "website");
    }
    if (prefill.roundtableHandoff) onRoundtableHandoff?.(prefill.roundtableHandoff);
    if (prefill.libraryFiles?.length) onMergeLibraryFiles(prefill.libraryFiles);
    if (prefill.media?.length) onRestoreMedia?.(prefill.media);
    if (prefill.mode === "append") {
      if (prefill.text) setValue((cur) => (cur.trim() ? `${cur}\n\n${prefill.text}` : prefill.text));
    } else if (prefill.text || (!prefill.libraryFiles?.length && !prefill.media?.length)) {
      setValue(prefill.text);
    }
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      if (prefill.selectPlaceholder && prefill.mode !== "append") {
        const range = findStarterPlaceholderRange(prefill.text);
        if (range) el.setSelectionRange(range[0], range[1]);
        else el.setSelectionRange(el.value.length, el.value.length);
      }
    });
  }, [
    prefill,
    setValue,
    onMergeLibraryFiles,
    onRoundtableHandoff,
    onRestoreBuildMode,
    onRestoreMedia,
    onStartEditing,
    textareaRef,
  ]);

  useEffect(() => {
    if (!replyTo) return;
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [replyTo, textareaRef]);
}

function useComposerSkillsCatalog(effectiveAuth: ComposerAuthInput, slashActive: boolean) {
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const loadedOnceRef = useRef(false);
  const reqIdRef = useRef(0);
  const prevSlashActiveRef = useRef(false);
  const filterSkillsRef = useRef<typeof FilterComposerSkillsFn | null>(null);

  const refresh = useCallback(() => {
    if (!effectiveAuth) {
      setSkills([]);
      setLoading(false);
      loadedOnceRef.current = false;
      return;
    }
    const reqId = ++reqIdRef.current;
    if (!loadedOnceRef.current) setLoading(true);
    void import("../../lib/composerSkillsHelper")
      .then(async (mod) => {
        filterSkillsRef.current = mod.filterComposerSkills;
        const list = await mod.fetchComposerSkillsWithAuth(effectiveAuth);
        if (reqIdRef.current !== reqId) return;
        loadedOnceRef.current = true;
        setSkills(list);
        setLoading(false);
      })
      .catch(() => {
        if (reqIdRef.current !== reqId) return;
        loadedOnceRef.current = true;
        setLoading(false);
      });
  }, [effectiveAuth]);

  useEffect(() => () => { reqIdRef.current += 1; }, []);
  useEffect(() => {
    if (!effectiveAuth) {
      setSkills([]);
      setLoading(false);
      loadedOnceRef.current = false;
      return;
    }
    if (slashActive && !prevSlashActiveRef.current) refresh();
    prevSlashActiveRef.current = slashActive;
  }, [effectiveAuth, slashActive, refresh]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handler = () => {
      if (effectiveAuth) refresh();
    };
    window.addEventListener("openclaude:skills-changed", handler);
    return () => window.removeEventListener("openclaude:skills-changed", handler);
  }, [effectiveAuth, refresh]);

  return [skills, filterSkillsRef, loading] as const;
}

function focusAtOffset(textareaRef: RefObject<HTMLTextAreaElement | null>, offset: number) {
  requestAnimationFrame(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(offset, offset);
  });
}

export function useComposerSlashMenu(
  value: string, disabled: boolean | undefined, effectiveAuth: ComposerAuthInput,
  canGoal: boolean, swarmSupported: boolean, hasQuickAsk: boolean, hasCompact: boolean,
  hasContextHealth: boolean, textareaRef: RefObject<HTMLTextAreaElement | null>,
  setValue: (next: SetStateAction<string>) => void, addSkill: (skill: ComposerSkillRef) => void,
  triggerGoalIntent: () => void, hasCollab = false, hasPersistent = false,
) {
  const [index, setIndex] = useState(0);
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  const [developerMode] = useDeveloperMode();
  const menuId = useId();
  const query =
    !disabled && value.startsWith("/") && !value.includes("\n") && !/\s/.test(value)
      ? value.toLowerCase()
      : null;
  const [composerSkills, filterSkillsRef, rawSkillsLoading] = useComposerSkillsCatalog(
    effectiveAuth,
    query !== null,
  );
  const dismissed = dismissedFor === value;
  const skillsLoading = Boolean(rawSkillsLoading && query !== null && !dismissed);

  const matches: ComposerSlashItem[] = useMemo(() => {
    if (query === null || dismissed) return [];
    const term = query.slice(1);
    const commands: ComposerSlashItem[] = availableSlashCommands({
      hasQuickAsk, swarmSupported, hasCompact, hasContextHealth, hasGoal: canGoal, hasCollab, hasPersistent,
      developerMode,
    })
      .filter(
        (item) =>
          item.cmd.startsWith(query) ||
          Boolean(item.aliases?.some((alias) => alias.startsWith(query))) ||
          (term.length > 0 && item.title.toLowerCase().includes(term)),
      )
      .map((item) => ({ kind: "command", ...item }));
    const skills: ComposerSlashItem[] = (
      filterSkillsRef.current ? filterSkillsRef.current(composerSkills, query, { onlyEnabled: true }) : []
    )
      .slice(0, 8)
      .map((item) => ({ kind: "skill", cmd: `/${item.slug}`, ...item }));
    return [...commands, ...skills];
  }, [
    query, dismissed, hasQuickAsk, swarmSupported, hasCompact, hasContextHealth, canGoal, hasCollab, hasPersistent,
    developerMode, composerSkills, filterSkillsRef,
  ]);

  const open = matches.length > 0 || skillsLoading;
  const activeIndex = matches.length > 0 ? Math.min(index, matches.length - 1) : 0;

  const applyItem = (item: ComposerSlashItem) => {
    setDismissedFor(null);
    if (item.kind === "skill") {
      addSkill({ name: item.slug, displayName: item.title, description: item.skill.description });
      setValue("");
      focusAtOffset(textareaRef, 0);
      return;
    }
    if (item.cmd === "/goal") {
      setValue("");
      triggerGoalIntent();
      return;
    }
    const next = `${item.cmd} `;
    setValue(next);
    focusAtOffset(textareaRef, next.length);
  };

  return [menuId, matches, open, activeIndex, setIndex, setDismissedFor, applyItem, skillsLoading] as const;
}

export type ComposerSlashMenuState = ReturnType<typeof useComposerSlashMenu>;

export function useComposerPrediction(
  value: string, draftKey: string | undefined, prediction: InputPrediction | null | undefined,
  disabled: boolean | undefined, busy: boolean | undefined, goalDraftActive: boolean,
  hasAttachments: boolean, hasReplyTo: boolean, textareaRef: RefObject<HTMLTextAreaElement | null>,
  setValue: (next: SetStateAction<string>) => void,
) {
  const [ghostShown, setGhostShown] = useState<{ rest: string; px: number } | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const hintId = useId();
  const [composing, setComposing] = useState(false);
  const [caretAtEnd, setCaretAtEnd] = useState(true);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [deletedTo, setDeletedTo] = useState<{ key: string | undefined; value: string } | null>(null);

  const afterDelete = deletedTo !== null && deletedTo.key === draftKey && deletedTo.value === value;
  const nextPrediction = prediction?.next?.text ?? null;
  const ghostRest =
    !prediction || disabled || composing || afterDelete || goalDraftActive || (value !== "" && !caretAtEnd)
      ? null
      : value === ""
        ? !busy && !hasAttachments && !hasReplyTo && nextPrediction && nextPrediction !== dismissed
          ? nextPrediction
          : null
        : completionFor(value, prediction.candidates);

  const sendable = value === "" && ghostRest && ghostShown?.rest === ghostRest ? ghostRest : null;
  const ghostShownRef = useRef(ghostShown);
  const onShown = useCallback((rest: string, px: number) => {
    const prev = ghostShownRef.current;
    if (prev && prev.rest === rest && prev.px === px) return;
    ghostShownRef.current = { rest, px };
    setGhostShown(ghostShownRef.current);
  }, []);

  const accept = () => {
    if (!ghostRest) return;
    const next = value + ghostRest;
    setValue(next);
    // 同步触发 focus，确保 iOS Safari 等移动端在用户点击手势栈内立即唤起软键盘，随后在 rAF 将光标置尾。
    textareaRef.current?.focus();
    focusAtOffset(textareaRef, next.length);
  };

  const minHeightHint = useRef<string | null>(null);
  useEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof value !== "string") return;
    // At the CSS minimum, setting height to zero cannot shrink the box.
    // A stale hint may skip the fast path, never the measurement. Verify
    // every potential hit against live CSS, without style reads on taller lines.
    const height = el.style.height;
    if (height && (!minHeightHint.current || height === minHeightHint.current)) {
      const min = el.ownerDocument.defaultView?.getComputedStyle(el).minHeight;
      minHeightHint.current = min?.endsWith("px") ? min : null;
    }
    const atMinimum = height === minHeightHint.current;
    if (!atMinimum) el.style.height = "0px";
    const ghostPx = ghostRest && ghostShown?.rest === ghostRest ? ghostShown.px : 0;
    const next = `${Math.min(Math.max(el.scrollHeight, ghostPx), 240)}px`;
    if (!atMinimum || height !== next) el.style.height = next;
  }, [value, ghostRest, ghostShown, textareaRef]);

  return [
    hintId, scrollTop, setScrollTop, composing, setComposing, setCaretAtEnd,
    setDismissed, setDeletedTo, ghostRest, sendable, onShown, accept,
  ] as const;
}

export type ComposerPredictionState = ReturnType<typeof useComposerPrediction>;

type KeyDownPropsSlice = {
  lastUserText?: string;
  replyTo?: MessageReplyQuote | null;
  onCancelReply?: () => void;
  busy?: boolean;
  stopping?: boolean;
  sendKey?: "enter" | "mod-enter";
};

function handleSlashKeyDown(
  e: KeyboardEvent<HTMLTextAreaElement>, slash: ComposerSlashMenuState, value: string,
): boolean {
  const [, matches, open, activeIndex, setIndex, setDismissedFor, applyItem] = slash;
  if (!open) return false;
  if ((e.key === "ArrowDown" || e.key === "ArrowUp") && matches.length > 0) {
    e.preventDefault();
    const step = e.key === "ArrowDown" ? 1 : -1;
    setIndex((i) => (i + step + matches.length) % matches.length);
    return true;
  }
  if (e.key === "Escape") {
    e.preventDefault();
    setDismissedFor(value);
    return true;
  }
  if ((e.key === "Tab" || e.key === "Enter") && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
    const hit = matches[activeIndex];
    if (hit && (hit.kind === "skill" || hit.cmd !== value.toLowerCase() || e.key === "Tab")) {
      e.preventDefault();
      applyItem(hit);
      return true;
    }
  }
  return false;
}

function handleEnterKey(
  e: KeyboardEvent<HTMLTextAreaElement>, p: KeyDownPropsSlice,
  coarsePointer: boolean, hasRunningDraft: boolean, submitRunningQueue: () => void, submit: () => void,
) {
  if (coarsePointer) return;
  const shouldSend =
    (p.sendKey ?? "enter") === "mod-enter"
      ? e.metaKey || e.ctrlKey
      : !e.shiftKey && !e.altKey;
  if (!shouldSend) return;
  e.preventDefault();
  if (p.busy) {
    if (!p.stopping && hasRunningDraft) submitRunningQueue();
  } else {
    submit();
  }
}

function handleDismissKey(
  e: KeyboardEvent<HTMLTextAreaElement>, props: KeyDownPropsSlice,
  pred: ComposerPredictionState, goalDraftActive: boolean, setGoalDraftArmed: (v: boolean) => void,
  value: string, noMod: boolean,
): boolean {
  if (e.key === "Escape" && props.replyTo && props.onCancelReply) {
    e.preventDefault();
    e.stopPropagation();
    props.onCancelReply();
    return true;
  }
  if (e.key === "Backspace" && value === "" && goalDraftActive && noMod) {
    e.preventDefault();
    setGoalDraftArmed(false);
    return true;
  }
  if ((e.key === "Escape" || e.key === "Backspace") && value === "" && pred[8]) {
    e.preventDefault();
    pred[6](pred[8]);
    return true;
  }
  return false;
}

export function handleComposerKeyDown(
  e: KeyboardEvent<HTMLTextAreaElement>, props: KeyDownPropsSlice, slash: ComposerSlashMenuState,
  pred: ComposerPredictionState, goalDraftActive: boolean, setGoalDraftArmed: (v: boolean) => void,
  value: string, setValue: (next: SetStateAction<string>) => void,
  textareaRef: RefObject<HTMLTextAreaElement | null>, coarsePointer: boolean,
  hasRunningDraft: boolean, submitRunningQueue: () => void, submit: () => void,
) {
  if (isImeComposing(e, pred[3]) || handleSlashKeyDown(e, slash, value)) return;
  const noMod = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;
  if (pred[8] && (e.key === "Tab" || e.key === "ArrowRight") && noMod) {
    e.preventDefault();
    pred[11]();
  } else if (e.key === "ArrowUp" && value === "" && props.lastUserText) {
    e.preventDefault();
    const last = props.lastUserText;
    setValue(last);
    requestAnimationFrame(() => textareaRef.current?.setSelectionRange(last.length, last.length));
  } else if (!handleDismissKey(e, props, pred, goalDraftActive, setGoalDraftArmed, value, noMod) && e.key === "Enter") {
    handleEnterKey(e, props, coarsePointer, hasRunningDraft, submitRunningQueue, submit);
  }
}

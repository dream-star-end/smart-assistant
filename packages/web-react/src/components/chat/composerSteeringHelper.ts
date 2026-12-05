/**
 * Pure helpers & session-scoped Stop-interrupt recovery state for
 * `Composer.tsx` (OCV5-933 / OCV5-943).
 *
 * When a user explicitly clicks Stop to interrupt an active turn, records
 * the interrupted turn's user requirement per session (`draftKey`) and
 * exposes a one-click capsule ("带入上轮未完要求") to merge it cleanly into
 * the current draft without losing prior context.
 */
import type { MediaRef } from "../../lib/chat/frames";
import { clearDraft } from "../../lib/composerDraft";
import { parseQuickAskSlashCommand } from "../../lib/quickAskSession";

export const COMPOSER_RECOVER_INTERRUPTED_LABEL = "带入上轮未完要求";

const MAX_TRACKED_OWNERS = 64;

interface OwnerSteeringSlot {
  activeTurnPrompt: string | null;
  interruptedPrompt: string | null;
}

const steeringByOwner = new Map<string, OwnerSteeringSlot>();

export function normalizeComposerOwnerKey(draftKey?: string): string {
  const trimmed = draftKey?.trim();
  return trimmed ? trimmed : "__default__";
}

function touchSlot(ownerKey: string): OwnerSteeringSlot {
  const existing = steeringByOwner.get(ownerKey);
  if (existing) {
    steeringByOwner.delete(ownerKey);
    steeringByOwner.set(ownerKey, existing);
    return existing;
  }
  const created: OwnerSteeringSlot = {
    activeTurnPrompt: null,
    interruptedPrompt: null,
  };
  steeringByOwner.set(ownerKey, created);
  while (steeringByOwner.size > MAX_TRACKED_OWNERS) {
    const oldest = steeringByOwner.keys().next().value;
    if (oldest === undefined) break;
    steeringByOwner.delete(oldest);
  }
  return created;
}

/**
 * Record the user prompt accepted for a turn. When `queuedWhileBusy` is true
 * and an active turn prompt already exists, keep the primary in-flight prompt
 * while appending the queued supplement so Stop captures the full intent.
 */
export function recordComposerSubmittedPrompt(
  draftKey: string | undefined,
  text: string,
  opts?: { queuedWhileBusy?: boolean },
): void {
  const clean = text.trim();
  if (!clean) return;
  const ownerKey = normalizeComposerOwnerKey(draftKey);
  const slot = touchSlot(ownerKey);
  if (opts?.queuedWhileBusy && slot.activeTurnPrompt) {
    if (!slot.activeTurnPrompt.includes(clean)) {
      slot.activeTurnPrompt = `${slot.activeTurnPrompt}\n${clean}`;
    }
    return;
  }
  slot.activeTurnPrompt = clean;
  slot.interruptedPrompt = null;
}

/**
 * Capture the interrupted turn's user prompt when the user actively clicks Stop.
 * Prefers the tracked active-turn submission for this `draftKey`, falling back
 * to `lastUserText` from the session timeline when the page reloaded mid-turn.
 */
export function captureInterruptedComposerPrompt(
  draftKey: string | undefined,
  fallbackLastUserText?: string,
): string | null {
  const ownerKey = normalizeComposerOwnerKey(draftKey);
  const slot = touchSlot(ownerKey);
  const candidate = (slot.activeTurnPrompt ?? fallbackLastUserText ?? "").trim();
  if (!candidate) return null;
  slot.interruptedPrompt = candidate;
  return candidate;
}

export function peekInterruptedComposerPrompt(draftKey?: string): string | null {
  const ownerKey = normalizeComposerOwnerKey(draftKey);
  return steeringByOwner.get(ownerKey)?.interruptedPrompt ?? null;
}

export function dismissInterruptedComposerPrompt(draftKey?: string): void {
  const ownerKey = normalizeComposerOwnerKey(draftKey);
  const slot = steeringByOwner.get(ownerKey);
  if (slot) slot.interruptedPrompt = null;
}

export function mergeInterruptedPromptIntoDraft(
  currentDraft: string,
  interruptedPrompt: string,
): string {
  const cleanInterrupted = interruptedPrompt.trim();
  if (!cleanInterrupted) return currentDraft;
  if (currentDraft.trim().length === 0) return cleanInterrupted;
  if (currentDraft.includes(cleanInterrupted)) return currentDraft;
  return `${cleanInterrupted}\n\n${currentDraft.trimStart()}`;
}

export function consumeInterruptedComposerPromptIntoDraft(
  draftKey: string | undefined,
  currentDraft: string,
): { mergedDraft: string; consumed: string | null } {
  const ownerKey = normalizeComposerOwnerKey(draftKey);
  const slot = steeringByOwner.get(ownerKey);
  const interrupted = slot?.interruptedPrompt?.trim() ?? "";
  if (!interrupted) {
    return { mergedDraft: currentDraft, consumed: null };
  }
  if (slot) slot.interruptedPrompt = null;
  return {
    mergedDraft: mergeInterruptedPromptIntoDraft(currentDraft, interrupted),
    consumed: interrupted,
  };
}

export function shouldShowInterruptedRecoveryPill(opts: {
  busy?: boolean;
  stopping?: boolean;
  disabled?: boolean;
  interruptedPrompt: string | null;
}): boolean {
  if (opts.disabled || !opts.interruptedPrompt) return false;
  return !opts.busy || Boolean(opts.stopping);
}

export interface ComposerSteeringView {
  interruptedPrompt: string | null;
  showInterruptedPill: boolean;
}

export function readComposerSteeringView(opts: {
  draftKey?: string;
  busy?: boolean;
  stopping?: boolean;
  disabled?: boolean;
}): ComposerSteeringView {
  const interruptedPrompt = peekInterruptedComposerPrompt(opts.draftKey);
  return {
    interruptedPrompt,
    showInterruptedPill: shouldShowInterruptedRecoveryPill({
      ...opts,
      interruptedPrompt,
    }),
  };
}

export function tryRunLocalComposerSlashCommand(opts: {
  typed: boolean;
  text: string;
  hasAttachments: boolean;
  draftKey?: string;
  clearInput: () => void;
  onAttachmentBlocked: () => void;
  onQuickAskCommand?: (question: string) => void;
  onCompactCommand?: (instructions?: string) => void;
  onOpenContextHealth?: () => void;
  onGoalSlashCommand?: (inlineObjective?: string) => void;
}): boolean {
  if (!opts.typed) return false;
  const qa = opts.onQuickAskCommand ? parseQuickAskSlashCommand(opts.text) : null;
  if (qa?.matched) {
    if (opts.hasAttachments) {
      opts.onAttachmentBlocked();
      return true;
    }
    opts.clearInput();
    if (opts.draftKey) clearDraft(opts.draftKey);
    opts.onQuickAskCommand?.(qa.question);
    return true;
  }
  if (opts.onCompactCommand && /^\/compact(?:\s+[\s\S]*)?$/i.test(opts.text)) {
    const instructions = opts.text.replace(/^\/compact\s*/i, "").trim();
    opts.clearInput();
    if (opts.draftKey) clearDraft(opts.draftKey);
    opts.onCompactCommand(instructions || undefined);
    return true;
  }
  if (opts.onOpenContextHealth && /^\/context\s*$/i.test(opts.text)) {
    opts.clearInput();
    if (opts.draftKey) clearDraft(opts.draftKey);
    opts.onOpenContextHealth();
    return true;
  }
  if (opts.onGoalSlashCommand && /^\/goal\s*$/i.test(opts.text)) {
    opts.clearInput();
    if (opts.draftKey) clearDraft(opts.draftKey);
    opts.onGoalSlashCommand();
    return true;
  }
  return false;
}

export function resetComposerSteeringStateForTests(): void {
  steeringByOwner.clear();
}

export type SlashCommandDef = {
  cmd: string;
  label: string;
  desc: string;
};

export function finiteAttachmentBytes(size: number): number {
  return Number.isFinite(size) && size > 0 ? size : 0;
}

export function isVoiceRecordingSupported(): boolean {
  if (
    typeof window === "undefined" ||
    !navigator.mediaDevices?.getUserMedia ||
    typeof window.MediaRecorder === "undefined" ||
    typeof window.WebSocket === "undefined"
  ) {
    return false;
  }
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
  return candidates.some((t) => {
    try {
      return MediaRecorder.isTypeSupported(t);
    } catch {
      return false;
    }
  });
}

export function isImeComposing(
  e: { nativeEvent: { isComposing?: boolean }; keyCode: number },
  composing: boolean,
): boolean {
  return composing || Boolean(e.nativeEvent.isComposing) || e.keyCode === 229;
}

export function availableSlashCommands(opts: {
  hasQuickAsk: boolean;
  swarmSupported: boolean;
  hasCompact: boolean;
  hasContextHealth: boolean;
  hasGoal?: boolean;
}): SlashCommandDef[] {
  const list: SlashCommandDef[] = [];
  if (opts.hasCompact) {
    list.push({ cmd: "/compact", label: "/compact", desc: "整理当前会话较早对话，完整记录仍保留" });
  }
  if (opts.hasContextHealth) {
    list.push({ cmd: "/context", label: "/context", desc: "查看当前对话空间使用情况" });
  }
  if (opts.hasGoal) {
    list.push({ cmd: "/goal", label: "/goal", desc: "设定或编辑本次会话的长期目标" });
  }
  if (opts.hasQuickAsk) {
    list.push(
      { cmd: "/btw", label: "/btw", desc: "在支线快问小窗快速提问，不打断主线" },
      { cmd: "/ask", label: "/ask", desc: "同 /btw，打开支线快问小窗" },
    );
  }
  if (opts.swarmSupported) {
    list.push(
      { cmd: "/swarm", label: "/swarm", desc: "以蜂群多智能体协作执行本轮" },
      { cmd: "/swarm-playbook", label: "/swarm-playbook", desc: "选择蜂群高阶剧本模板（并行实现/科研深审等）" },
    );
  }
  return list;
}

/**
 * 定位 `/swarm-playbook <id> [请填写...]` 首行的占位符区间，
 * 以便点选剧本填入后自动选中占位符、用户可直接键入覆盖。
 */
export function findPlaybookPlaceholderRange(draft: string): readonly [number, number] | null {
  const firstNl = draft.indexOf("\n");
  const firstLine = firstNl >= 0 ? draft.slice(0, firstNl) : draft;
  const match = /\[请填写[^\]]*\]/.exec(firstLine) ?? /^\/swarm-playbook\s+\S+\s+(\[[^\]]+\])/.exec(firstLine);
  if (!match) return null;
  if (match[1]) {
    const start = firstLine.indexOf(match[1]);
    return start >= 0 ? [start, start + match[1].length] : null;
  }
  return [match.index, match.index + match[0].length];
}

export function mediaKindOf(mime: string): MediaRef["kind"] {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  return "file";
}

export function clipboardFiles(data: DataTransfer): File[] {
  const fromItems = Array.from(data.items ?? [])
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => file != null);
  if (fromItems.length > 0) return fromItems;
  return Array.from(data.files ?? []);
}

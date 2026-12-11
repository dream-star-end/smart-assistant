/**
 * Pure helpers for `Composer.tsx` (slash commands, attachment/media parsing,
 * voice/IME detection, and playbook placeholder selection).
 */
import type { MediaRef } from "../../lib/chat/frames";
import { clearDraft } from "../../lib/composerDraft";
import { parseQuickAskSlashCommand } from "../../lib/quickAskSession";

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

export type CollabSlashMode = "advisor" | "team" | "solo";

export function parseCollabSlashCommand(
  rawText: string,
): { mode: CollabSlashMode; restText: string } | null {
  const match = /^\/(advisor|team|solo)(?:\s+([\s\S]*))?$/i.exec(rawText.trim());
  if (!match) return null;
  const mode = match[1]!.toLowerCase() as CollabSlashMode;
  return { mode, restText: (match[2] ?? "").trim() };
}

export function availableSlashCommands(opts: {
  hasQuickAsk: boolean;
  swarmSupported: boolean;
  hasCompact: boolean;
  hasContextHealth: boolean;
  hasGoal?: boolean;
  hasCollab?: boolean;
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
  if (opts.hasCollab) {
    list.push(
      { cmd: "/advisor", label: "/advisor", desc: "切换为顾问模式（或带问题以顾问协作发送）" },
      { cmd: "/team", label: "/team", desc: "切换为圆桌模式（多专家独立讨论收敛决议）" },
      { cmd: "/solo", label: "/solo", desc: "切回单人模式执行" },
    );
  }
  if (opts.swarmSupported) {
    list.push({ cmd: "/swarm", label: "/swarm", desc: "以蜂群多智能体协作执行本轮" });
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

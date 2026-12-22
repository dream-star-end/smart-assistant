/**
 * Pure helpers for `Composer.tsx` (slash commands, attachment/media parsing,
 * voice/IME detection, and playbook placeholder selection).
 */
import type { MediaRef } from "../../lib/chat/frames";
import { clearDraft } from "../../lib/composerDraft";
import { isDeveloperModeEnabled } from "../../lib/developerMode";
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
  /** 面向普通用户的中文功能名（主标题）。 */
  title: string;
  /** 英文斜杠快捷指令（弱化次级展示）。 */
  label: string;
  desc: string;
  /** 后台兼容别名（如 `/btw` 归并到 `/ask`），键入时仍可命中与执行。 */
  aliases?: readonly string[];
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

export { type CollabSlashMode, parseCollabSlashCommand } from "../../lib/collabSlashCommand";

export function availableSlashCommands(opts: {
  hasQuickAsk: boolean;
  swarmSupported: boolean;
  hasCompact: boolean;
  hasContextHealth: boolean;
  hasGoal?: boolean;
  hasCollab?: boolean;
  hasPersistent?: boolean;
  developerMode?: boolean;
}): SlashCommandDef[] {
  const devMode = opts.developerMode ?? isDeveloperModeEnabled();
  const list: SlashCommandDef[] = [];
  if (opts.hasQuickAsk) {
    list.push({
      cmd: "/ask",
      title: "快问小窗",
      label: "/ask",
      desc: "在支线快问小窗快速提问，不打断主线",
      aliases: ["/btw"],
    });
  }
  if (opts.hasGoal) {
    list.push({
      cmd: "/goal",
      title: "会话目标",
      label: "/goal",
      desc: "设定或编辑本次会话的长期目标",
    });
  }
  if (opts.hasCollab) {
    list.push(
      {
        cmd: "/advisor",
        title: "顾问模式",
        label: "/advisor",
        desc: "切换为顾问模式（或带问题以顾问协作发送）",
      },
      {
        cmd: "/team",
        title: "圆桌模式",
        label: "/team",
        desc: "切换为圆桌模式（多模型交叉核验形成决议）",
      },
      {
        cmd: "/solo",
        title: "单人模式",
        label: "/solo",
        desc: "切回单人模式执行",
      },
    );
  }
  if (opts.swarmSupported) {
    list.push({
      cmd: "/swarm",
      title: "蜂群协作",
      label: "/swarm",
      desc: "以蜂群多智能体协作执行本轮",
    });
  }
  if (devMode) {
    if (opts.hasCompact) {
      list.push({
        cmd: "/compact",
        title: "整理较早对话",
        label: "/compact",
        desc: "整理当前会话较早对话，完整记录仍保留",
      });
    }
    if (opts.hasContextHealth) {
      list.push({
        cmd: "/context",
        title: "对话空间状态",
        label: "/context",
        desc: "查看当前对话空间使用情况",
      });
    }
    if (opts.hasPersistent) {
      list.push({
        cmd: "/persistent",
        title: "单轮持续执行",
        label: "/persistent",
        desc: "仅本轮持续执行（无时长/额度上限），可随时停止",
      });
    }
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

import type { MessageReplyQuote, RoundtableHandoffPayload } from "@openclaude/protocol/browser";
import type { MediaRef } from "@openclaude/protocol/frames";
import type { GoalStateSnapshot } from "@openclaude/protocol/goalState";
import type { RefObject, SetStateAction } from "react";
import { APP_MODE_MARKER } from "../chat/userContextChips";
import { apiErrorMessage } from "../../lib/api";
import { composerAttachmentCache, type OwnedAttach } from "../../lib/composerAttachments";
import { clearDraft, readDraft } from "../../lib/composerDraft";
import type { GoalSaveResult, GoalSetInput } from "../../lib/goalPresentation";
import {
  formatPluginKindLabel,
  type ComposerActivePluginSummary,
  type ComposerLibraryFileRef,
  type ComposerRecentSession,
  type ComposerSkillRef,
} from "../ComposerPlusMenu";

const INLINE_GOAL_SLASH_RE = /^\/goal\s+([\s\S]+)$/i;
const MAX_GOAL_OBJECTIVE_CHARS = 8000;
const isNewDraftKey = (key: string | undefined) =>
  key === "new" || (typeof key === "string" && key.endsWith(":new"));

export type OwnerRevisionRecord = readonly [
  value: string,
  attachments: OwnedAttach[],
  replyTo: MessageReplyQuote | null | undefined,
  revision: number,
];

export type SubmitSnapshot = readonly [
  value: string,
  attachments: OwnedAttach[],
  draftKey: string | undefined,
  replyTo: MessageReplyQuote | null | undefined,
  ownerKey: string,
  revision: number,
];

type GoalToastFn = (message: string, tone?: "info" | "success" | "error") => void;

type GoalSendFn = (
  text: string,
  media?: MediaRef[],
  replyTo?: MessageReplyQuote,
  target?: { sessionId: string; projectId?: string | null },
  roundtableHandoff?: RoundtableHandoffPayload,
) => unknown;

export function buildComposerContextLines(
  websiteMode: boolean,
  skills: readonly ComposerSkillRef[],
  plugins: readonly ComposerActivePluginSummary[],
  tasks: readonly ComposerRecentSession[],
  libraryFiles: readonly ComposerLibraryFileRef[],
  appMode = false,
): string[] {
  const lines: string[] = [];
  if (appMode) {
    lines.push(APP_MODE_MARKER);
  } else if (websiteMode) {
    lines.push("[网站构建模式] 请以可预览、可发布的现代 Web 站点方式设计与实现以下需求。");
  }
  if (skills.length > 0) {
    lines.push(`[使用技能] ${skills.map((s) => `/${s.name}`).join("、")} — 请按对应技能规范执行。`);
  }
  if (plugins.length > 0) {
    lines.push(
      `[使用插件] ${plugins.map((p) => `${p.name} (${formatPluginKindLabel(p.kind)})`).join("、")} — 请优先使用上述插件工具完成本轮任务。`,
    );
  }
  if (tasks.length > 0) {
    lines.push(`[引用最近任务] ${tasks.map((t) => `《${t.title || "未命名会话"}》(id:${t.id})`).join("、")}`);
  }
  if (libraryFiles.length > 0) {
    lines.push(
      `[引用资料库文件] ${libraryFiles
        .map((f) => `${f.name}${f.containerPath ? ` (${f.containerPath})` : f.url ? ` (${f.url})` : ""}`)
        .join("、")}`,
    );
  }
  return lines;
}

export function trackOwnerRevision(
  ownerRevisions: Map<string, OwnerRevisionRecord>,
  ownerKey: string,
  settled: boolean,
  value: string,
  attachments: OwnedAttach[],
  replyTo: MessageReplyQuote | null | undefined,
): number {
  const prevOwner = ownerRevisions.get(ownerKey);
  if (!settled) return prevOwner?.[3] ?? 0;
  const attachmentsChanged =
    prevOwner !== undefined &&
    prevOwner[1] !== attachments &&
    (prevOwner[1].length > 0 || attachments.length > 0);
  const revision = prevOwner
    ? prevOwner[3] + (prevOwner[0] !== value || attachmentsChanged || prevOwner[2] !== replyTo ? 1 : 0)
    : 0;
  if (prevOwner) ownerRevisions.delete(ownerKey);
  ownerRevisions.set(ownerKey, [value, attachments, replyTo, revision]);
  while (ownerRevisions.size > 64) {
    const oldest = ownerRevisions.keys().next().value;
    if (oldest === undefined) break;
    ownerRevisions.delete(oldest);
  }
  return revision;
}

export function clearAfterAcceptedSubmit(
  draftKey: string | undefined, onCancelReply: (() => void) | undefined,
  attItems: OwnedAttach[], setAttItems: (next: SetStateAction<OwnedAttach[]>) => void,
  revoke: (u?: string) => void, clearCtx: () => void,
  sendablePrediction: string | null, setPredDismissed: (v: string | null) => void,
  setValue: (next: SetStateAction<string>) => void, snapshot: SubmitSnapshot, latest: SubmitSnapshot,
  ownerRevisions: Map<string, OwnerRevisionRecord>, typed: boolean, clearContextAndMedia: boolean,
) {
  const clearMedia = (items: OwnedAttach[]) => {
    clearCtx();
    for (const a of items) revoke(a.previewUrl);
    setAttItems([]);
    onCancelReply?.();
  };
  if (latest[2] !== snapshot[2]) {
    const k = snapshot[2];
    if (k && readDraft(k) === snapshot[0]) clearDraft(k);
    if (clearContextAndMedia && k && composerAttachmentCache.get(k) === snapshot[1]) {
      composerAttachmentCache.set(k, []);
      for (const a of snapshot[1]) revoke(a.previewUrl);
    }
    const curKey = latest[2];
    if (isNewDraftKey(k) && !isNewDraftKey(curKey) && latest[0] === snapshot[0]) {
      if (curKey) clearDraft(curKey);
      setValue("");
      if (clearContextAndMedia) clearMedia(latest[1]);
    }
    ownerRevisions.delete(snapshot[4]);
    return;
  }
  if (latest[5] !== snapshot[5]) return;
  if (clearContextAndMedia && !typed && sendablePrediction) setPredDismissed(sendablePrediction);
  setValue("");
  if (draftKey) clearDraft(draftKey);
  if (clearContextAndMedia) clearMedia(attItems);
  ownerRevisions.delete(snapshot[4]);
}

export function resolveGoalSubmitInput(
  canGoal: boolean, visibleGoal: GoalStateSnapshot | null, goalDraftActive: boolean,
  typed: boolean, rawText: string, textareaRef: RefObject<HTMLTextAreaElement | null>,
  toast: GoalToastFn,
): [false] | [true, boolean, string] {
  const inlineMatch = typed && canGoal && !visibleGoal ? INLINE_GOAL_SLASH_RE.exec(rawText) : null;
  const isGoalSubmit = Boolean((goalDraftActive || inlineMatch) && canGoal && !visibleGoal);
  const effectiveRawText = inlineMatch ? inlineMatch[1].trim() : rawText;
  if (isGoalSubmit) {
    if (!effectiveRawText) {
      toast("请输入会话目标内容后再发送", "info");
      requestAnimationFrame(() => textareaRef.current?.focus());
      return [false];
    }
    if (effectiveRawText.length > MAX_GOAL_OBJECTIVE_CHARS) {
      toast("会话目标最多 8000 字，请精简后再发送", "info");
      return [false];
    }
  }
  return [true, isGoalSubmit, effectiveRawText];
}

export async function runGoalSubmitFlow(
  goal: GoalStateSnapshot | null | undefined, replyTo: MessageReplyQuote | null | undefined,
  onSend: GoalSendFn, doneMedia: MediaRef[], setGoalDraftArmed: (armed: boolean) => void,
  saveGoal: (input: GoalSetInput) => Promise<unknown>, effectiveRawText: string, text: string,
  goalOnly: boolean, toast: GoalToastFn, resetSubmit: () => void,
  clearSubmittedDraft: (clearContextAndMedia: boolean) => void, finish: (sent: unknown) => void,
  roundtableHandoff?: RoundtableHandoffPayload | null,
) {
  let saved: unknown;
  try {
    saved = await saveGoal({
      objective: effectiveRawText,
      tokenBudget: null,
      creditBudget: null,
      expectedStateRevision: goal?.stateRevision ?? 0,
    });
  } catch (err) {
    toast(apiErrorMessage(err, "保存会话目标失败"), "error");
    resetSubmit();
    return;
  }
  setGoalDraftArmed(false);
  if (goalOnly) {
    resetSubmit();
    clearSubmittedDraft(false);
    toast("会话目标已更新，后续将按新目标推进", "success");
    return;
  }
  const hasSessionId = Boolean(
    saved && typeof saved === "object" && "sessionId" in saved && typeof (saved as GoalSaveResult).sessionId === "string",
  );
  const sendTarget = hasSessionId
    ? { sessionId: (saved as GoalSaveResult).sessionId, projectId: (saved as GoalSaveResult).projectId }
    : undefined;
  try {
    const media = doneMedia.length ? doneMedia : undefined;
    const sent = roundtableHandoff
      ? await onSend(text, media, replyTo ?? undefined, sendTarget, roundtableHandoff)
      : sendTarget
        ? await onSend(text, media, replyTo ?? undefined, sendTarget)
        : await onSend(text, media, replyTo ?? undefined);
    finish(sent);
  } catch {
    resetSubmit();
  }
}

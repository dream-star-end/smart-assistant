import { userFacingError } from "./userErrorView";
import { uploadFailureCanContinue } from "@openclaude/protocol/uploadLimits";
import type { MediaRef } from "@openclaude/protocol/frames";

// Captured by one upload, not keyed by the reusable "new" draft name. Promotion
// moves this exact attachment's owner without redirecting future new drafts.
export type AttachOwner = { key: string | undefined; epoch: number };

export type Attach = {
  id: string;
  name: string;
  size: number;
  kind: MediaRef["kind"];
  status: "uploading" | "done" | "error";
  media?: MediaRef;
  error?: string;
  /** 图片本地预览 URL（createObjectURL，选中即生成；移除/发送/卸载时 revoke 防泄漏）。 */
  previewUrl?: string;
  /** 原始 File 对象：上传失败后仍持有，供「重试」原地重传（不必删 chip 重选文件）。 */
  file?: File;
  /** 分片上传已发送字节，用于进度。 */
  sentBytes?: number;
};

export type OwnedAttach = Attach & { owner: AttachOwner };

export const composerAttachmentCache = new Map<string, OwnedAttach[]>();
let attachEpoch = 0;
let nextAttachId = 0;

export const getComposerAttachEpoch = () => attachEpoch;
export const nextComposerAttachId = () => `att-${nextAttachId++}`;

/** Same-session identity promotion only. Ordinary session/account switches must not call this. */
export function moveComposerAttachments(from: string, to: string): void {
  if (!from || !to || from === to) return;
  const moving = composerAttachmentCache.get(from) ?? [];
  const dest = composerAttachmentCache.get(to) ?? [];
  for (const item of moving) item.owner.key = to;
  composerAttachmentCache.set(to, dest.length ? [...dest, ...moving] : moving);
  composerAttachmentCache.delete(from);
}

export function resetComposerAttachmentCache(): void {
  for (const items of composerAttachmentCache.values()) {
    for (const a of items) {
      if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
    }
  }
  composerAttachmentCache.clear();
  attachEpoch += 1;
}

export function summarizeAttachmentStatus(
  attachments: readonly Attach[],
): readonly [uploading: boolean, attachFailed: boolean, attachFailTitle: string, doneMedia: MediaRef[]] {
  let uploading = false;
  let failedCount = 0;
  let hardFailedCount = 0;
  let firstHardError: string | undefined;
  const doneMedia: MediaRef[] = [];
  for (const a of attachments) {
    if (a.status === "uploading") {
      uploading = true;
    } else if (a.status === "error") {
      failedCount += 1;
      if (!uploadFailureCanContinue(a.error)) {
        hardFailedCount += 1;
        if (hardFailedCount === 1) firstHardError = a.error;
      }
    } else if (a.status === "done" && a.media) {
      doneMedia.push(a.media);
    }
  }
  const attachFailed = failedCount > 0;
  const attachFailTitle =
    attachFailed && hardFailedCount === failedCount
      ? userFacingError(firstHardError, "有附件上传失败，请移除后再发送")
      : "有附件上传失败，请重试或移除后再发送";
  return [uploading, attachFailed, attachFailTitle, doneMedia] as const;
}

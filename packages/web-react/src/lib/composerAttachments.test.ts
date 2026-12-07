import { MAX_UPLOAD_FILE_BYTES, uploadFileLimitMessage } from "@openclaude/protocol/browser";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  composerAttachmentCache,
  getComposerAttachEpoch,
  moveComposerAttachments,
  nextComposerAttachId,
  resetComposerAttachmentCache,
  summarizeAttachmentStatus,
  type OwnedAttach,
} from "./composerAttachments";

afterEach(() => {
  resetComposerAttachmentCache();
  vi.restoreAllMocks();
});

function makeAttach(over: Partial<OwnedAttach> = {}): OwnedAttach {
  return {
    id: nextComposerAttachId(),
    owner: { key: "user:new", epoch: getComposerAttachEpoch() },
    name: "spec.txt",
    size: 128,
    kind: "file",
    status: "uploading",
    ...over,
  };
}

describe("composerAttachments (F1 cache & status helpers)", () => {
  test("moves attachments across identity promotion and updates owner key", () => {
    const item = makeAttach({ name: "a.txt", previewUrl: "blob:a" });
    composerAttachmentCache.set("user:new", [item]);
    expect(composerAttachmentCache.get("user:new")).toHaveLength(1);

    moveComposerAttachments("user:new", "user:sess-1");
    expect(composerAttachmentCache.get("user:new")).toBeUndefined();
    const moved = composerAttachmentCache.get("user:sess-1") ?? [];
    expect(moved).toHaveLength(1);
    expect(moved[0]?.owner.key).toBe("user:sess-1");
  });

  test("resetComposerAttachmentCache revokes preview URLs and increments epoch", () => {
    const revokeSpy = vi.fn();
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeSpy });
    const before = getComposerAttachEpoch();
    composerAttachmentCache.set("s1", [makeAttach({ previewUrl: "blob:preview-1" })]);

    resetComposerAttachmentCache();
    expect(revokeSpy).toHaveBeenCalledWith("blob:preview-1");
    expect(composerAttachmentCache.get("s1")).toBeUndefined();
    expect(getComposerAttachEpoch()).toBe(before + 1);
  });

  test("summarizeAttachmentStatus collects doneMedia and distinguishes hard vs retryable errors", () => {
    const done = makeAttach({ status: "done", media: { kind: "file", url: "/m/1" } });
    const uploading = makeAttach({ status: "uploading" });
    const retryableErr = makeAttach({ status: "error", error: "网络中断" });
    const [u1, f1, t1, m1] = summarizeAttachmentStatus([done, uploading, retryableErr]);
    expect(u1).toBe(true);
    expect(f1).toBe(true);
    expect(t1).toBe("有附件上传失败，请重试或移除后再发送");
    expect(m1).toEqual([{ kind: "file", url: "/m/1" }]);

    const hardMessage = uploadFileLimitMessage(MAX_UPLOAD_FILE_BYTES + 1);
    const hardErr = makeAttach({ status: "error", error: hardMessage });
    const [u2, f2, t2] = summarizeAttachmentStatus([hardErr]);
    expect(u2).toBe(false);
    expect(f2).toBe(true);
    expect(t2).toBe(hardMessage);
  });
});

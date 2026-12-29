import { MAX_ATTACHMENTS_PER_MESSAGE } from "@openclaude/protocol/framesTypes";
import { MAX_UPLOAD_FILE_BYTES, MAX_UPLOAD_TOTAL_BYTES, attachmentTotalLimitMessage, uploadFileLimitMessage } from "@openclaude/protocol/uploadLimits";
import type { MediaRef } from "@openclaude/protocol/frames";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type Dispatch,
  type DragEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import { apiErrorMessage } from "../../lib/api";
import {
  composerAttachmentCache,
  getComposerAttachEpoch,
  nextComposerAttachId,
  summarizeAttachmentStatus,
  type AttachOwner,
  type OwnedAttach,
} from "../../lib/composerAttachments";
import { finiteAttachmentBytes, mediaKindOf } from "../chat/composerSteeringHelper";
import { useToast } from "../ui";
import {
  CLARVY_DROP_FILES_EVENT,
  dispatchComposerDropFiles,
  hasActiveComposerDropTarget,
  registerComposerDropTarget,
} from "./composerDropBus";

export { CLARVY_DROP_FILES_EVENT, dispatchComposerDropFiles, hasActiveComposerDropTarget };

type AttachState = { key: string | undefined; items: OwnedAttach[] };
type UploadFn = (file: File, onProgress?: (sent: number, total: number) => void) => Promise<MediaRef>;

const isFileDrag = (e: { dataTransfer: DataTransfer | null }) =>
  Array.from(e.dataTransfer?.types ?? []).includes("Files");

function pickUploadableFiles(
  picked: File[],
  currentCount: number,
  currentBytes: number,
  setNotice: (msg: string | null) => void,
  toast: ReturnType<typeof useToast>,
): File[] {
  if (picked.length === 0) {
    toast("未获取到所选文件，请重试", "info");
    return [];
  }
  const oversized = picked.filter((file) => file.size > MAX_UPLOAD_FILE_BYTES);
  const accepted = picked.filter((file) => !(file.size > MAX_UPLOAD_FILE_BYTES));
  if (oversized.length > 0) {
    const message = uploadFileLimitMessage(oversized[0].size);
    setNotice(message);
    toast(message, "info");
  }
  if (accepted.length === 0) return [];
  const pickedBytes = accepted.reduce((sum, file) => sum + finiteAttachmentBytes(file.size), 0);
  const room = Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - currentCount);
  if (currentBytes + pickedBytes > MAX_UPLOAD_TOTAL_BYTES) {
    const baseMessage = attachmentTotalLimitMessage(currentBytes + pickedBytes);
    const fitting: File[] = [];
    let runningBytes = currentBytes;
    for (const file of accepted) {
      if (fitting.length >= room) break;
      const size = finiteAttachmentBytes(file.size);
      if (runningBytes + size <= MAX_UPLOAD_TOTAL_BYTES) {
        fitting.push(file);
        runningBytes += size;
      }
    }
    const skipped = accepted.length - fitting.length;
    const message =
      fitting.length > 0
        ? `${baseMessage}；已保留可上传的 ${fitting.length} 个文件，忽略超限的 ${skipped} 个`
        : baseMessage;
    setNotice(message);
    toast(message, "info");
    return fitting;
  }
  if (oversized.length === 0) setNotice(null);
  const arr = accepted.slice(0, room);
  const dropped = accepted.length - arr.length;
  if (dropped > 0) toast(`最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件，已忽略 ${dropped} 个`, "info");
  return arr;
}

function createShellDragProps(
  canAcceptDrop: boolean,
  dragActive: boolean,
  dragDepthRef: RefObject<number>,
  setDragActive: (active: boolean) => void,
  onFiles: (files: File[]) => Promise<void>,
) {
  return {
    onDragEnter: (e: DragEvent<HTMLDivElement>) => {
      if (!isFileDrag(e) || !canAcceptDrop) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setDragActive(true);
    },
    onDragOver: (e: DragEvent<HTMLDivElement>) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      if (!canAcceptDrop) {
        e.dataTransfer.dropEffect = "none";
        return;
      }
      e.dataTransfer.dropEffect = "copy";
      if (!dragActive) setDragActive(true);
    },
    onDragLeave: (e: DragEvent<HTMLDivElement>) => {
      if (!isFileDrag(e)) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setDragActive(false);
    },
    onDrop: (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      (e.nativeEvent as Event & { __clarvyHandledDrop?: boolean }).__clarvyHandledDrop = true;
      dragDepthRef.current = 0;
      setDragActive(false);
      if (!canAcceptDrop) return;
      const files = Array.from(e.dataTransfer.files ?? []);
      if (files.length > 0) void onFiles(files);
    },
  };
}

async function runAttachmentUpload(
  onUpload: UploadFn,
  setAttach: Dispatch<SetStateAction<AttachState>>,
  id: string,
  file: File,
  owner: AttachOwner,
) {
  const apply = (mapFn: (items: OwnedAttach[]) => OwnedAttach[]) => {
    setAttach((curr) => {
      if (owner.epoch !== getComposerAttachEpoch()) return curr;
      const target = owner.key;
      if (curr.key === target) {
        const items = mapFn(curr.items);
        if (curr.key) composerAttachmentCache.set(curr.key, items);
        return { ...curr, items };
      }
      if (target) composerAttachmentCache.set(target, mapFn(composerAttachmentCache.get(target) ?? []));
      return curr;
    });
  };
  apply((prev) => prev.map((a) => (a.id === id ? { ...a, status: "uploading", error: undefined } : a)));
  try {
    const media = await onUpload(file, (sent, total) => {
      apply((prev) => prev.map((a) => (a.id === id ? { ...a, sentBytes: sent, size: total || a.size } : a)));
    });
    apply((prev) => prev.map((a) => (a.id === id ? { ...a, status: "done", media } : a)));
  } catch (e) {
    apply((prev) =>
      prev.map((a) => (a.id === id ? { ...a, status: "error", error: apiErrorMessage(e, "上传失败") } : a)),
    );
  }
}

export function useComposerAttachments(
  draftKey: string | undefined,
  disabled: boolean | undefined,
  onUpload: UploadFn | undefined,
) {
  const toast = useToast();
  const [attach, setAttach] = useState<AttachState>(() => ({
    key: draftKey,
    items: draftKey ? (composerAttachmentCache.get(draftKey) ?? []) : [],
  }));
  const epochRef = useRef(getComposerAttachEpoch());
  const currentEpoch = getComposerAttachEpoch();
  const settled = attach.key === draftKey && epochRef.current === currentEpoch;
  if (!settled) {
    const cacheWasReset = epochRef.current !== currentEpoch;
    epochRef.current = currentEpoch;
    setAttach({
      key: draftKey,
      items: draftKey && !cacheWasReset ? (composerAttachmentCache.get(draftKey) ?? []) : [],
    });
  }
  const items = attach.items;
  const countRef = useRef(items.length);
  countRef.current = items.length;
  const bytesRef = useRef(0);
  bytesRef.current = items.reduce((sum, item) => sum + finiteAttachmentBytes(item.size), 0);

  const [notice, setNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ url: string; name: string } | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const dragDepthRef = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const fileInputId = useId();
  const objectUrlsRef = useRef<Set<string>>(new Set());
  const revoke = useCallback((u?: string) => {
    if (u) {
      if (u.startsWith("blob:")) URL.revokeObjectURL(u);
      objectUrlsRef.current.delete(u);
    }
  }, []);
  useEffect(() => () => {
    const cached = new Set<string>();
    for (const list of composerAttachmentCache.values()) {
      for (const a of list) if (a.previewUrl) cached.add(a.previewUrl);
    }
    for (const u of objectUrlsRef.current) if (!cached.has(u)) URL.revokeObjectURL(u);
    objectUrlsRef.current.clear();
  }, []);

  const setItems = useCallback((next: SetStateAction<OwnedAttach[]>) => {
    setAttach((curr) => {
      const nextItems = typeof next === "function" ? next(curr.items) : next;
      if (curr.key) composerAttachmentCache.set(curr.key, nextItems);
      return nextItems === curr.items ? curr : { ...curr, items: nextItems };
    });
  }, []);
  const remove = useCallback((id: string) => {
    setNotice(null);
    setAttach((curr) => {
      const hit = curr.items.find((x) => x.id === id);
      if (hit) revoke(hit.previewUrl);
      const nextItems = curr.items.filter((x) => x.id !== id);
      if (curr.key) composerAttachmentCache.set(curr.key, nextItems);
      return { ...curr, items: nextItems };
    });
  }, [revoke]);
  const uploadOne = useCallback(async (id: string, file: File, owner: AttachOwner) => {
    if (onUpload) await runAttachmentUpload(onUpload, setAttach, id, file, owner);
  }, [onUpload]);

  const onFiles = async (picked: File[]) => {
    if (!onUpload) return;
    if (fileRef.current) fileRef.current.value = "";
    const arr = pickUploadableFiles(picked, countRef.current, bytesRef.current, setNotice, toast);
    if (arr.length === 0) return;
    countRef.current += arr.length;
    bytesRef.current += arr.reduce((sum, file) => sum + finiteAttachmentBytes(file.size), 0);
    for (const file of arr) {
      const id = nextComposerAttachId();
      const owner: AttachOwner = { key: draftKey, epoch: getComposerAttachEpoch() };
      const kind = mediaKindOf(file.type);
      const previewUrl = kind === "image" ? URL.createObjectURL(file) : undefined;
      if (previewUrl) objectUrlsRef.current.add(previewUrl);
      setItems((prev) => [...prev, { id, owner, name: file.name, size: file.size, kind, status: "uploading", previewUrl, file }]);
      void uploadOne(id, file, owner);
    }
  };

  const canAcceptDrop = !disabled && !!onUpload;
  const onFilesRef = useRef(onFiles);
  onFilesRef.current = onFiles;
  useEffect(() => {
    if (!canAcceptDrop || typeof window === "undefined") return;
    const unregisterTarget = registerComposerDropTarget();
    const handleGlobalDrop = (e: Event) => {
      const files = (e as CustomEvent<{ files?: File[] }>).detail?.files;
      if (files && files.length > 0) {
        void onFilesRef.current(files);
      }
    };
    window.addEventListener(CLARVY_DROP_FILES_EVENT, handleGlobalDrop);
    return () => {
      unregisterTarget();
      window.removeEventListener(CLARVY_DROP_FILES_EVENT, handleGlobalDrop);
    };
  }, [canAcceptDrop]);

  const overTotal = bytesRef.current > MAX_UPLOAD_TOTAL_BYTES;
  const limitMsg = overTotal ? attachmentTotalLimitMessage(bytesRef.current) : notice;
  const dragProps = createShellDragProps(canAcceptDrop, dragActive, dragDepthRef, setDragActive, onFiles);
  const [uploading, attachFailed, attachFailTitle, doneMedia] = summarizeAttachmentStatus(items);
  return [
    items, settled, setItems, revoke, remove, uploadOne, onFiles, fileRef, fileInputId,
    dragActive, dragProps, preview, setPreview, setNotice, overTotal, limitMsg,
    uploading, attachFailed, attachFailTitle, doneMedia,
  ] as const;
}

export type ComposerAttachmentsState = ReturnType<typeof useComposerAttachments>;

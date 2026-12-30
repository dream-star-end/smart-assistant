import { FolderOpen, Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { DESKTOP_DRAG_INTENT_EVENT, isRunningInDesktopApp } from "../lib/desktopClientDetect";
import {
  dispatchComposerDropFiles,
  hasActiveComposerDropTarget,
} from "./composer/composerDropBus";

type DropOverlayKind = "file" | "folder";
type DesktopDragIntent = "directory" | "file" | null;

type DesktopWindowWithDragIntent = Window & {
  __clarvyDesktopDragIntent?: DesktopDragIntent;
};

type WebkitEntryItem = DataTransferItem & {
  webkitGetAsEntry?: () => { isDirectory?: boolean; isFile?: boolean } | null;
};

function isFileDragEvent(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes("Files");
}

function isInsideLocalDropzone(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest('[data-testid="library-dropzone"], [data-dropzone-local]'));
}

function readDesktopBridgeDragIntent(): DesktopDragIntent {
  if (typeof window === "undefined") return null;
  const intent = (window as DesktopWindowWithDragIntent).__clarvyDesktopDragIntent;
  return intent === "directory" || intent === "file" ? intent : null;
}

function classifyDragEventKind(e: DragEvent): DropOverlayKind | "unknown" {
  const bridgeIntent = readDesktopBridgeDragIntent();
  if (bridgeIntent === "directory") return "folder";
  const items = Array.from(e.dataTransfer?.items ?? []) as WebkitEntryItem[];
  let dirCount = 0;
  let fileCount = 0;
  let resolved = 0;
  for (const item of items) {
    if (item.kind !== "file") continue;
    const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
    if (entry) {
      resolved += 1;
      if (entry.isDirectory) dirCount += 1;
      else fileCount += 1;
    }
  }
  if (resolved > 0) {
    if (dirCount > 0 && fileCount === 0) return "folder";
    return "file";
  }
  if (bridgeIntent === "file") return "file";
  return "unknown";
}

/**
 * 全视口文件拖拽承接层：
 * 1. 阻止拖拽文件到非输入区时浏览器跳转到 file://；
 * 2. 当存在活跃对话输入区时展示柔和悬浮蒙层（「松手添加到当前对话」），
 *    松手后通过 clarvy:drop-files 事件将文件递交给 useComposerAttachments；
 * 3. 仅在桌面端检测到拖入文件夹意图时，展示「松手关联为本机工作文件夹」语义蒙层，
 *    松手放行给桌面端 `will-navigate` → `validateProjectRoot` 安全校验链路（Web 端零变化）。
 */
export function GlobalFileDropOverlay() {
  const [visible, setVisible] = useState(false);
  const [dropKind, setDropKind] = useState<DropOverlayKind>("file");
  const depthRef = useRef(0);
  const dropKindRef = useRef<DropOverlayKind>("file");

  useEffect(() => {
    if (typeof window === "undefined") return;

    const updateDropKind = (next: DropOverlayKind) => {
      dropKindRef.current = next;
      setDropKind(next);
    };

    const reset = () => {
      depthRef.current = 0;
      setVisible(false);
      updateDropKind("file");
    };

    const resolveKindForDrag = (e: DragEvent, preserveFolderOnUnknown: boolean): DropOverlayKind => {
      if (!isRunningInDesktopApp()) return "file";
      const detected = classifyDragEventKind(e);
      if (detected === "folder") return "folder";
      if (detected === "file") return "file";
      return preserveFolderOnUnknown && dropKindRef.current === "folder" ? "folder" : "file";
    };

    const canShowOverlay = (target: EventTarget | null, kind: DropOverlayKind): boolean => {
      if (isInsideLocalDropzone(target)) return false;
      if (kind === "folder") return true;
      return hasActiveComposerDropTarget();
    };

    const onDesktopDragIntent = (event: Event) => {
      if (!isRunningInDesktopApp()) return;
      const detail = (event as CustomEvent<{ kind?: DesktopDragIntent }>).detail;
      if (detail?.kind === "directory") {
        updateDropKind("folder");
      } else if (detail?.kind === "file" || detail?.kind === null) {
        updateDropKind("file");
      }
    };

    const onDragEnter = (e: DragEvent) => {
      if (!isFileDragEvent(e)) return;
      e.preventDefault();
      depthRef.current += 1;
      const nextKind = resolveKindForDrag(e, false);
      updateDropKind(nextKind);
      if (canShowOverlay(e.target, nextKind)) {
        setVisible(true);
      }
    };

    const onDragOver = (e: DragEvent) => {
      if (!isFileDragEvent(e)) return;
      e.preventDefault();
      const nextKind = resolveKindForDrag(e, true);
      if (nextKind !== dropKindRef.current) updateDropKind(nextKind);
      if (canShowOverlay(e.target, nextKind)) {
        if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
        setVisible(true);
      } else {
        setVisible(false);
      }
    };

    const onDragLeave = (e: DragEvent) => {
      if (!isFileDragEvent(e)) return;
      depthRef.current = Math.max(0, depthRef.current - 1);
      if (depthRef.current === 0 || e.relatedTarget === null) {
        setVisible(false);
        updateDropKind("file");
      }
    };

    const onDrop = (e: DragEvent) => {
      if (!isFileDragEvent(e)) return;
      const isDesktopFolderDrop =
        isRunningInDesktopApp() && classifyDragEventKind(e) === "folder";
      if (isDesktopFolderDrop) {
        reset();
        return;
      }
      e.preventDefault();
      reset();
      if ((e as DragEvent & { __clarvyHandledDrop?: boolean }).__clarvyHandledDrop) return;
      if (isInsideLocalDropzone(e.target)) return;
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length > 0 && hasActiveComposerDropTarget()) {
        dispatchComposerDropFiles(files);
      }
    };

    window.addEventListener(DESKTOP_DRAG_INTENT_EVENT, onDesktopDragIntent);
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("dragend", reset);
    window.addEventListener("blur", reset);

    return () => {
      window.removeEventListener(DESKTOP_DRAG_INTENT_EVENT, onDesktopDragIntent);
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("dragend", reset);
      window.removeEventListener("blur", reset);
    };
  }, []);

  if (!visible) return null;

  const isFolderOverlay = dropKind === "folder";

  return (
    <div
      data-testid="global-file-drop-overlay"
      data-drop-kind={dropKind}
      aria-live="polite"
      className="pointer-events-none fixed inset-0 z-[var(--z-modal)] flex items-center justify-center bg-bg/65 p-6 backdrop-blur-sm animate-fade"
    >
      <div className="oc-surface-popover flex max-w-xs flex-col items-center gap-3 rounded-2xl border border-dashed border-accent/55 px-7 py-6 text-center shadow-float">
        <span className="oc-icon-badge oc-icon-badge-accent size-12 rounded-2xl" aria-hidden="true">
          {isFolderOverlay ? (
            <FolderOpen size={22} strokeWidth={1.8} />
          ) : (
            <Upload size={22} strokeWidth={1.8} />
          )}
        </span>
        <div className="space-y-1">
          <p className="text-title font-semibold text-fg">
            {isFolderOverlay ? "松手关联为本机工作文件夹" : "松手添加到当前对话"}
          </p>
          <p className="text-caption text-muted">
            {isFolderOverlay ? "仅在授权文件夹内读写 · 普通文件仍作为对话附件添加" : "支持图片、文档与代码文件"}
          </p>
        </div>
      </div>
    </div>
  );
}

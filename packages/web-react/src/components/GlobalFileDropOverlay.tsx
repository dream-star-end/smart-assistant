import { Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  dispatchComposerDropFiles,
  hasActiveComposerDropTarget,
} from "./composer/useComposerAttachments";

function isFileDragEvent(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes("Files");
}

function isInsideLocalDropzone(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest('[data-testid="library-dropzone"], [data-dropzone-local]'));
}

/**
 * 全视口文件拖拽承接层：
 * 1. 阻止拖拽文件到非输入区时浏览器跳转到 file://；
 * 2. 当存在活跃对话输入区时展示柔和悬浮蒙层（「松手添加到当前对话」），
 *    松手后通过 clarvy:drop-files 事件将文件递交给 useComposerAttachments。
 */
export function GlobalFileDropOverlay() {
  const [visible, setVisible] = useState(false);
  const depthRef = useRef(0);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const reset = () => {
      depthRef.current = 0;
      setVisible(false);
    };

    const onDragEnter = (e: DragEvent) => {
      if (!isFileDragEvent(e)) return;
      e.preventDefault();
      depthRef.current += 1;
      if (hasActiveComposerDropTarget() && !isInsideLocalDropzone(e.target)) {
        setVisible(true);
      }
    };

    const onDragOver = (e: DragEvent) => {
      if (!isFileDragEvent(e)) return;
      e.preventDefault();
      if (hasActiveComposerDropTarget() && !isInsideLocalDropzone(e.target)) {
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
      }
    };

    const onDrop = (e: DragEvent) => {
      if (!isFileDragEvent(e)) return;
      e.preventDefault();
      reset();
      if ((e as DragEvent & { __clarvyHandledDrop?: boolean }).__clarvyHandledDrop) return;
      if (isInsideLocalDropzone(e.target)) return;
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length > 0 && hasActiveComposerDropTarget()) {
        dispatchComposerDropFiles(files);
      }
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("dragend", reset);
    window.addEventListener("blur", reset);

    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("dragend", reset);
      window.removeEventListener("blur", reset);
    };
  }, []);

  if (!visible) return null;

  return (
    <div
      data-testid="global-file-drop-overlay"
      aria-live="polite"
      className="pointer-events-none fixed inset-0 z-[var(--z-modal)] flex items-center justify-center bg-bg/65 p-6 backdrop-blur-sm animate-fade"
    >
      <div className="oc-surface-popover flex max-w-xs flex-col items-center gap-3 rounded-2xl border border-dashed border-accent/55 px-7 py-6 text-center shadow-float">
        <span className="oc-icon-badge oc-icon-badge-accent size-12 rounded-2xl" aria-hidden="true">
          <Upload size={22} strokeWidth={1.8} />
        </span>
        <div className="space-y-1">
          <p className="text-title font-semibold text-fg">松手添加到当前对话</p>
          <p className="text-caption text-muted">支持图片、文档与代码文件</p>
        </div>
      </div>
    </div>
  );
}

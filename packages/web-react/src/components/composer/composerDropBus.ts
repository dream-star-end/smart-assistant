/**
 * 全局文件拖拽到输入区的轻量事件总线（零业务依赖）。
 * 供首屏常驻的 GlobalFileDropOverlay 与按需挂载的 useComposerAttachments 共享，
 * 避免把附件上传、斜杠指令与 UI barrel 拖进首屏入口闭包（OCV5-1569）。
 */
export const CLARVY_DROP_FILES_EVENT = 'clarvy:drop-files'

let activeComposerDropTargets = 0

export function registerComposerDropTarget(): () => void {
  activeComposerDropTargets += 1
  let active = true
  return () => {
    if (!active) return
    active = false
    activeComposerDropTargets = Math.max(0, activeComposerDropTargets - 1)
  }
}

export function hasActiveComposerDropTarget(): boolean {
  return activeComposerDropTargets > 0
}

export function dispatchComposerDropFiles(files: File[]): boolean {
  if (typeof window === 'undefined' || files.length === 0 || !hasActiveComposerDropTarget()) {
    return false
  }
  const event = new CustomEvent<{ files: File[] }>(CLARVY_DROP_FILES_EVENT, {
    detail: { files },
    cancelable: true,
  })
  window.dispatchEvent(event)
  return true
}

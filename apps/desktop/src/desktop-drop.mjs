import { readFile, stat as defaultStat } from 'node:fs/promises'
import path from 'node:path'

export const MAX_FORWARDED_DROP_BYTES = 25 * 1024 * 1024 // limit-registered: desktop.drop.max_forwarded_bytes

const MIME_BY_EXT = Object.freeze({
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.py': 'text/x-python',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.zip': 'application/zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
})

export function mimeTypeForFilename(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase()
  return MIME_BY_EXT[ext] || 'application/octet-stream'
}

export async function classifyDroppedLocalPath(localPath, { statImpl = defaultStat } = {}) {
  if (typeof localPath !== 'string' || !localPath.trim()) {
    return { kind: 'ignored', path: '' }
  }
  try {
    const info = await statImpl(localPath)
    if (info?.isDirectory?.()) return { kind: 'directory', path: localPath }
    if (info?.isFile?.()) {
      return {
        kind: 'file',
        path: localPath,
        size: Number.isFinite(info.size) ? info.size : 0,
      }
    }
  } catch {
    /* ignore unreadable or missing path */
  }
  return { kind: 'ignored', path: localPath }
}

/**
 * Idempotent DOM drag-and-drop bridge injected into the pinned product page:
 * 1. Capture-phase `drop`: detects dropped OS folders (`webkitGetAsEntry().isDirectory`)
 *    and stops page listeners WITHOUT calling `preventDefault()`, preventing the web
 *    uploader from rejecting folders while letting Chromium fire `will-navigate` (`file://`)
 *    so the main process offers "设为当前本机工作目录".
 * 2. Bubble-phase `dragover` / `drop`: ensures regular files dropped anywhere on the
 *    chat viewport (not just the composer tray) are forwarded into the composer file input
 *    instead of being silently swallowed.
 */
export function buildProductDropBridgeScript() {
  return `(() => {
    if (window.__clarvyDesktopDropBridgeInstalled) return;
    window.__clarvyDesktopDropBridgeInstalled = true;

    const deliverFiles = (fileList) => {
      if (!fileList || fileList.length === 0) return false;
      const files = Array.from(fileList);
      window.dispatchEvent(new CustomEvent('clarvy:desktop-file-drop', { detail: { files } }));
      const inputs = Array.from(document.querySelectorAll('input[type="file"]')).filter(
        (el) => !el.disabled && el.dataset?.clarvySkipDrop !== 'true'
      );
      const targetInput =
        inputs.find((el) => el.closest('[data-product-entry-scope="composer-primary"], .oc-composer-dock, form')) ||
        inputs[0] ||
        null;
      if (targetInput && typeof DataTransfer === 'function') {
        try {
          const dt = new DataTransfer();
          for (const file of files) dt.items.add(file);
          targetInput.files = dt.files;
          targetInput.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        } catch {
          /* fall through to synthetic drop */
        }
      }
      const dropHost =
        document.querySelector('[data-product-entry-scope="composer-primary"], .oc-composer-dock, textarea') ||
        null;
      if (dropHost && typeof DataTransfer === 'function' && typeof DragEvent === 'function') {
        try {
          const dt = new DataTransfer();
          for (const file of files) dt.items.add(file);
          const synth = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
          synth.__clarvySyntheticDrop = true;
          dropHost.dispatchEvent(synth);
          return true;
        } catch {
          /* ignore */
        }
      }
      return false;
    };

    window.__clarvyDeliverDroppedFiles = deliverFiles;

    const classifyDragIntent = (dataTransfer) => {
      const items = dataTransfer && dataTransfer.items ? Array.from(dataTransfer.items) : [];
      if (items.length === 0) return null;
      let dirCount = 0;
      let fileCount = 0;
      let resolved = 0;
      for (const item of items) {
        if (item.kind !== 'file') continue;
        const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
        if (entry) {
          resolved += 1;
          if (entry.isDirectory) dirCount += 1;
          else fileCount += 1;
        }
      }
      if (resolved === 0) return null;
      if (dirCount > 0 && fileCount === 0) return 'directory';
      return 'file';
    };

    const publishDragIntent = (kind) => {
      const normalized = kind === 'directory' || kind === 'file' ? kind : null;
      if (window.__clarvyDesktopDragIntent === normalized) return;
      window.__clarvyDesktopDragIntent = normalized;
      try {
        window.dispatchEvent(new CustomEvent('clarvy:desktop-drag-intent', { detail: { kind: normalized } }));
      } catch {
        /* ignore */
      }
    };

    const syncDragIntentFromEvent = (event) => {
      if (event.__clarvySyntheticDrop) return;
      const types = event.dataTransfer && event.dataTransfer.types ? Array.from(event.dataTransfer.types) : [];
      if (!types.includes('Files')) return;
      const intent = classifyDragIntent(event.dataTransfer);
      if (intent) publishDragIntent(intent);
    };

    window.addEventListener('dragenter', syncDragIntentFromEvent, true);
    window.addEventListener('dragover', syncDragIntentFromEvent, true);
    window.addEventListener(
      'dragleave',
      (event) => {
        if (event.relatedTarget === null) publishDragIntent(null);
      },
      true
    );
    window.addEventListener('dragend', () => publishDragIntent(null), true);
    window.addEventListener('blur', () => publishDragIntent(null), true);

    window.addEventListener(
      'drop',
      (event) => {
        if (event.__clarvySyntheticDrop) return;
        const items = event.dataTransfer && event.dataTransfer.items ? Array.from(event.dataTransfer.items) : [];
        if (items.length === 0) {
          publishDragIntent(null);
          return;
        }
        let dirCount = 0;
        let fileCount = 0;
        for (const item of items) {
          if (item.kind !== 'file') continue;
          const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
          if (entry && entry.isDirectory) dirCount += 1;
          else fileCount += 1;
        }
        publishDragIntent(null);
        if (dirCount > 0 && fileCount === 0) {
          // Reset page-level drop overlays (e.g. GlobalFileDropOverlay listening on window dragend)
          // before stopping propagation so the fullscreen blur backdrop never gets stuck.
          try {
            window.dispatchEvent(new Event('dragend'));
            document?.dispatchEvent?.(new Event('dragend'));
          } catch {
            /* ignore */
          }
          // Stop page listeners without preventDefault so Chromium fires will-navigate(file://)
          // and main.mjs can prompt "设为当前本机工作目录" with the real OS path.
          event.stopImmediatePropagation();
        }
      },
      true
    );

    window.addEventListener(
      'dragover',
      (event) => {
        if (event.defaultPrevented) return;
        const types = event.dataTransfer && event.dataTransfer.types ? Array.from(event.dataTransfer.types) : [];
        if (types.includes('Files')) {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
        }
      },
      false
    );

    window.addEventListener(
      'drop',
      (event) => {
        if (event.__clarvySyntheticDrop || event.defaultPrevented) return;
        const files = event.dataTransfer && event.dataTransfer.files;
        if (!files || files.length === 0) return;
        event.preventDefault();
        deliverFiles(files);
      },
      false
    );
  })();`
}

export function buildForwardDroppedFileScript({ name, mimeType, base64 }) {
  return `(async () => {
    try {
      const payload = ${JSON.stringify(base64)};
      const type = ${JSON.stringify(mimeType)};
      const fileName = ${JSON.stringify(name)};
      let part = null;
      if (typeof fetch === 'function') {
        try {
          const response = await fetch('data:' + type + ';base64,' + payload);
          if (response && response.ok) part = await response.blob();
        } catch {
          /* fall back to Uint8Array decoding */
        }
      }
      if (!part) {
        part =
          typeof Uint8Array.fromBase64 === 'function'
            ? Uint8Array.fromBase64(payload)
            : Uint8Array.from(atob(payload), (ch) => ch.charCodeAt(0));
      }
      const file = new File([part], fileName, { type });
      if (typeof window.__clarvyDeliverDroppedFiles === 'function') {
        return window.__clarvyDeliverDroppedFiles([file]);
      }
      const input = document.querySelector('input[type="file"]');
      if (input && typeof DataTransfer === 'function') {
        const dt = new DataTransfer();
        dt.items.add(file);
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
      return false;
    } catch {
      return false;
    }
  })();`
}

export function describeDroppedFileError(result) {
  if (!result || result.ok === true) return null
  const label = typeof result.name === 'string' && result.name ? `「${result.name}」` : '该文件'
  if (result.reason === 'too-large') {
    const limitMb = Math.max(
      1,
      Math.round((Number(result.maxBytes) || MAX_FORWARDED_DROP_BYTES) / (1024 * 1024)),
    )
    const sizeMb =
      typeof result.size === 'number' && Number.isFinite(result.size) && result.size > 0
        ? `（约 ${(result.size / (1024 * 1024)).toFixed(1)} MB）`
        : ''
    return {
      title: '无法通过拖拽直接导入该文件',
      message: `${label}${sizeMb}超出桌面拖拽回退上限（${limitMb} MB）`,
      detail: '请点击聊天输入框左下角「＋」按钮选择该文件上传。',
    }
  }
  if (result.reason === 'read-failed') {
    return {
      title: '无法读取拖入的文件',
      message: `无法读取 ${label}`,
      detail: '请检查文件权限后重试，或通过聊天输入框左下角「＋」按钮选择文件。',
    }
  }
  return null
}

export async function forwardDroppedLocalFile(
  localPath,
  webContents,
  {
    statImpl = defaultStat,
    readFileImpl = readFile,
    maxBytes = MAX_FORWARDED_DROP_BYTES,
  } = {},
) {
  if (!webContents || webContents.isDestroyed?.() || typeof webContents.executeJavaScript !== 'function') {
    return { ok: false, reason: 'unavailable' }
  }
  const info = await classifyDroppedLocalPath(localPath, { statImpl })
  if (info.kind !== 'file') return { ok: false, reason: 'not-file' }
  const name = path.basename(localPath) || 'file'
  if (info.size > maxBytes) {
    return { ok: false, reason: 'too-large', name, size: info.size, maxBytes }
  }
  let data
  try {
    data = await readFileImpl(localPath)
  } catch {
    return { ok: false, reason: 'read-failed', name }
  }
  if (data.length > maxBytes) {
    return { ok: false, reason: 'too-large', name, size: data.length, maxBytes }
  }
  const mimeType = mimeTypeForFilename(name)
  const script = buildForwardDroppedFileScript({
    name,
    mimeType,
    base64: Buffer.from(data).toString('base64'),
  })
  const delivered = await webContents.executeJavaScript(script)
  return {
    ok: delivered === true,
    ...(delivered === true ? {} : { reason: 'delivery-failed' }),
    name,
    mimeType,
    size: data.length,
  }
}

/**
 * Native context menu builder & attachment for the isolated product WebContentsView.
 *
 * Security invariants:
 *   - Runs exclusively in the Electron main process (product view stays zero-preload / zero-Node).
 *   - External links are filtered through `isSafeExternalUrl` / `isPinnedOrigin` before offering open/copy.
 *   - Image "Save As" is restricted to `classifyDownload === 'allow'` URLs so `will-download` and context menu agree.
 *   - Packaged builds NEVER expose DevTools / Inspect Element entries.
 */
import {
  PINNED_APP_ORIGIN,
  classifyDownload,
  isPinnedOrigin,
  isSafeExternalUrl,
} from './security-policy.mjs'

function appendGroup(target, items) {
  if (!Array.isArray(items) || items.length === 0) return
  if (target.length > 0) target.push({ type: 'separator' })
  target.push(...items)
}

function isSafeContextLink(linkUrl, appOrigin) {
  if (typeof linkUrl !== 'string' || linkUrl.length === 0) return false
  return isPinnedOrigin(linkUrl, appOrigin) || isSafeExternalUrl(linkUrl)
}

/**
 * Build a native Electron Menu template for the product view's `context-menu` event.
 * Pure function (no Electron runtime dependency) so unit tests can verify every branch.
 */
export function buildProductContextMenuTemplate(
  params = {},
  { isPackaged = true, appOrigin = PINNED_APP_ORIGIN, actions = {} } = {},
) {
  const template = []
  const editFlags = params?.editFlags && typeof params.editFlags === 'object' ? params.editFlags : {}
  const x = Number.isFinite(params?.x) ? params.x : 0
  const y = Number.isFinite(params?.y) ? params.y : 0

  // 1. Safe links (external https/mailto or pinned app origin)
  const linkUrl = typeof params?.linkURL === 'string' ? params.linkURL : ''
  if (isSafeContextLink(linkUrl, appOrigin)) {
    appendGroup(template, [
      {
        id: 'context-open-link',
        label: '在浏览器中打开链接',
        click: () => {
          actions.openExternal?.(linkUrl)
        },
      },
      {
        id: 'context-copy-link',
        label: '复制链接地址',
        click: () => {
          actions.copyText?.(linkUrl)
        },
      },
    ])
  }

  // 2. Images (copy image always available; Save As gated by download policy)
  const isImage = params?.mediaType === 'image'
  const srcUrl = typeof params?.srcURL === 'string' ? params.srcURL : ''
  if (isImage) {
    const imageItems = [
      {
        id: 'context-copy-image',
        label: '复制图片',
        click: () => {
          actions.copyImageAt?.(x, y)
        },
      },
    ]
    if (srcUrl && classifyDownload(srcUrl, appOrigin) === 'allow') {
      imageItems.push({
        id: 'context-save-image',
        label: '图片另存为…',
        click: () => {
          actions.downloadURL?.(srcUrl)
        },
      })
    }
    appendGroup(template, imageItems)
  }

  // 3. Editable inputs / textareas / contenteditable
  if (params?.isEditable === true) {
    appendGroup(template, [
      {
        id: 'context-undo',
        label: '撤销',
        role: 'undo',
        enabled: editFlags.canUndo !== false,
      },
      {
        id: 'context-redo',
        label: '重做',
        role: 'redo',
        enabled: editFlags.canRedo !== false,
      },
    ])
    appendGroup(template, [
      {
        id: 'context-cut',
        label: '剪切',
        role: 'cut',
        enabled: editFlags.canCut !== false,
      },
      {
        id: 'context-copy',
        label: '复制',
        role: 'copy',
        enabled: editFlags.canCopy !== false,
      },
      {
        id: 'context-paste',
        label: '粘贴',
        role: 'paste',
        enabled: editFlags.canPaste !== false,
      },
      {
        id: 'context-select-all',
        label: '全选',
        role: 'selectAll',
        enabled: editFlags.canSelectAll !== false,
      },
    ])
  } else {
    // 4. Non-editable text selection
    const selectionText = typeof params?.selectionText === 'string' ? params.selectionText : ''
    if (selectionText.trim().length > 0) {
      appendGroup(template, [
        {
          id: 'context-copy',
          label: '复制',
          role: 'copy',
          enabled: editFlags.canCopy !== false,
        },
        {
          id: 'context-select-all',
          label: '全选',
          role: 'selectAll',
          enabled: editFlags.canSelectAll !== false,
        },
      ])
    }
  }

  // 5. DevTools inspect only in explicit unpackaged development builds (fail-closed)
  if (isPackaged === false && typeof actions.inspectElement === 'function') {
    appendGroup(template, [
      {
        id: 'context-inspect-element',
        label: '检查元素',
        click: () => {
          actions.inspectElement?.(x, y)
        },
      },
    ])
  }

  return template
}

/**
 * Attach the native context-menu listener to a product WebContents instance.
 */
export function attachProductContextMenu(
  webContents,
  {
    MenuImpl,
    clipboardImpl,
    isPackaged = true,
    appOrigin = PINNED_APP_ORIGIN,
    getWindow,
    openExternal,
    onSaveAsRequest,
  } = {},
) {
  if (!webContents || typeof webContents.on !== 'function' || !MenuImpl) {
    return () => {}
  }

  const listener = (_event, params) => {
    if (webContents.isDestroyed?.()) return
    const template = buildProductContextMenuTemplate(params, {
      isPackaged,
      appOrigin,
      actions: {
        openExternal: (url) => {
          if (typeof openExternal === 'function') openExternal(url)
        },
        copyText: (text) => {
          if (typeof clipboardImpl?.writeText === 'function') {
            clipboardImpl.writeText(text)
          }
        },
        copyImageAt: (x, y) => {
          if (!webContents.isDestroyed?.() && typeof webContents.copyImageAt === 'function') {
            webContents.copyImageAt(x, y)
          }
        },
        downloadURL: (url) => {
          if (!webContents.isDestroyed?.() && typeof webContents.downloadURL === 'function') {
            if (typeof onSaveAsRequest === 'function') onSaveAsRequest(url)
            webContents.downloadURL(url)
          }
        },
        ...(isPackaged === false
          ? {
              inspectElement: (x, y) => {
                if (!webContents.isDestroyed?.() && typeof webContents.inspectElement === 'function') {
                  webContents.inspectElement(x, y)
                }
              },
            }
          : {}),
      },
    })
    if (template.length === 0) return

    const menu = MenuImpl.buildFromTemplate(template)
    const ownerWindow = typeof getWindow === 'function' ? getWindow() : undefined
    menu.popup(ownerWindow ? { window: ownerWindow } : {})
  }

  webContents.on('context-menu', listener)
  return () => {
    webContents.removeListener?.('context-menu', listener)
  }
}

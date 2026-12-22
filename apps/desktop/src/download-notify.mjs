import { existsSync as defaultExistsSync } from 'node:fs'
import path from 'node:path'

export const DOWNLOAD_NOTIFICATION_TITLE = '从简'
export const DOWNLOAD_NOTIFICATION_BODY = '下载已完成'
export const LIVE_NOTIFICATION_LIMIT = 20
const OPAQUE_DOWNLOAD_ID = /^[A-Za-z0-9_-]{1,128}$/
const MAX_NOTIFICATION_FILENAME_LENGTH = 64 // limit-registered: desktop.download_notify.max_filename_length

/**
 * Pick a non-colliding path inside `downloadsDir` (e.g. `report.pdf`, `report (1).pdf`, ...).
 * Used for safe routine downloads so users are not interrupted by a blocking OS Save-As dialog.
 */
export function resolveUniqueDownloadPath(
  downloadsDir,
  filename,
  { existsSync = defaultExistsSync, maxAttempts = 999 } = {},
) {
  const dir = typeof downloadsDir === 'string' && downloadsDir.length > 0 ? downloadsDir : '.'
  const safeName = typeof filename === 'string' && filename.trim().length > 0 ? filename.trim() : 'download'
  const direct = path.join(dir, safeName)
  if (!existsSync(direct)) return direct

  const ext = path.extname(safeName)
  const stem = ext ? safeName.slice(0, -ext.length) : safeName
  for (let i = 1; i <= maxAttempts; i += 1) {
    const candidate = path.join(dir, `${stem} (${i})${ext}`)
    if (!existsSync(candidate)) return candidate
  }
  return path.join(dir, `${stem} (${Date.now()})${ext}`)
}

function stripControlChars(text) {
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code > 0x1f && code !== 0x7f) out += text[i]
  }
  return out
}

export function formatDownloadNotificationBody(fileName) {
  if (typeof fileName !== 'string') return DOWNLOAD_NOTIFICATION_BODY
  const clean = stripControlChars(fileName).trim()
  if (!clean) return DOWNLOAD_NOTIFICATION_BODY
  const truncated =
    clean.length > MAX_NOTIFICATION_FILENAME_LENGTH
      ? `${clean.slice(0, MAX_NOTIFICATION_FILENAME_LENGTH - 1)}…`
      : clean
  return `已下载「${truncated}」`
}

export function canNotifyDownloadComplete({ completed, windowAlive, smokeTest } = {}) {
  return completed != null && windowAlive === true && smokeTest !== true
}

export function shouldReleaseNotificationOnClose(platform) {
  return platform !== 'win32'
}

export function retainNotification(notification, registry, { releaseOnClose = false } = {}) {
  if (!notification || !registry || typeof registry.add !== 'function') return false
  registry.add(notification)
  while (registry.size > LIVE_NOTIFICATION_LIMIT) {
    const oldest = registry.values().next().value
    if (!oldest || oldest === notification) break
    registry.delete(oldest)
  }
  const release = () => registry.delete(notification)
  if (typeof notification.on === 'function') {
    if (releaseOnClose === true) notification.on('close', release)
    notification.on('failed', release)
  }
  return true
}

export function createDownloadCompletedNotification({
  NotificationImpl,
  onShowDownload,
  id,
  fileName,
  registry,
  releaseOnClose = false,
} = {}) {
  if (typeof NotificationImpl !== 'function') return null
  if (typeof id !== 'string' || !OPAQUE_DOWNLOAD_ID.test(id)) return null

  let notification = null
  try {
    notification = new NotificationImpl({
      title: DOWNLOAD_NOTIFICATION_TITLE,
      body: formatDownloadNotificationBody(fileName),
    })
    if (notification && typeof notification.on === 'function') {
      notification.on('click', () => {
        if (typeof onShowDownload === 'function') onShowDownload(id)
      })
    }
    if (registry) retainNotification(notification, registry, { releaseOnClose })
    if (typeof notification?.show === 'function') notification.show()
    return notification
  } catch {
    if (notification && registry && typeof registry.delete === 'function') {
      registry.delete(notification)
    }
    return null
  }
}


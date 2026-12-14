import type { AssistantInflightItem, AssistantPreferences } from '@openclaude/protocol/browser'
import type { AssistantInflightWire } from '@openclaude/protocol/framesTypes'

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const MAX_SEEN_KEYS = 200

let cachedPrefsByEpoch: { epoch: number; prefs: AssistantPreferences } | null = null

export function cacheAssistantPreferencesForEpoch(epoch: number, prefs: AssistantPreferences): void {
  cachedPrefsByEpoch = { epoch, prefs }
}

export function getCachedAssistantPreferencesForEpoch(epoch: number): AssistantPreferences | null {
  return cachedPrefsByEpoch?.epoch === epoch ? cachedPrefsByEpoch.prefs : null
}

export function clearCachedAssistantPreferences(): void {
  cachedPrefsByEpoch = null
}

function parseMinutesOfDay(hhmm: string): number | null {
  const m = HHMM_RE.exec(hhmm.trim())
  if (!m) return null
  return Number(m[1]) * 60 + Number(m[2])
}

export function isWithinAssistantQuietHours(
  prefs: Pick<
    AssistantPreferences,
    'quietHoursEnabled' | 'quietHoursStart' | 'quietHoursEnd' | 'timezoneOffsetMinutes'
  >,
  nowMs = Date.now(),
): boolean {
  if (!prefs.quietHoursEnabled) return false
  const start = parseMinutesOfDay(prefs.quietHoursStart)
  const end = parseMinutesOfDay(prefs.quietHoursEnd)
  if (start === null || end === null || start === end) return false
  const tzMinutes = Number.isFinite(prefs.timezoneOffsetMinutes)
    ? prefs.timezoneOffsetMinutes
    : -new Date(nowMs).getTimezoneOffset()
  const local = new Date(nowMs + tzMinutes * 60_000)
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes()
  return start < end
    ? minutes >= start && minutes < end
    : minutes >= start || minutes < end
}

export function isNotifiableInflightReason(
  reason: string | undefined,
): reason is 'confirmation' | 'callback' {
  return reason === 'confirmation' || reason === 'callback'
}

export function canTriggerAssistantDesktopNotify(frame: AssistantInflightWire | null): boolean {
  if (!frame || !isNotifiableInflightReason(frame.reason)) return false
  if (typeof document === 'undefined' || document.visibilityState !== 'hidden') return false
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false
  return true
}

function resolveTaskTitle(
  frame: AssistantInflightWire,
  items?: readonly AssistantInflightItem[],
): string {
  const targetId = frame.jobId?.trim()
  if (!targetId || !items?.length) return ''
  const matched = items.find(
    (item) => item.jobId === targetId || item.confirmationId === targetId || item.id === targetId,
  )
  return matched?.title?.trim().split('\n', 1)[0]?.trim() ?? ''
}

export function buildAssistantDesktopNotificationContent(
  frame: AssistantInflightWire,
  items?: readonly AssistantInflightItem[],
): { title: string; body: string } {
  const taskTitle = resolveTaskTitle(frame, items)
  if (frame.reason === 'confirmation') {
    return {
      title: '个人助理 · 待你确认',
      body: taskTitle
        ? `「${taskTitle}」需要你确认后继续`
        : '有一项后台任务需要你确认后继续',
    }
  }
  return {
    title: '个人助理 · 任务已完成',
    body: taskTitle
      ? `「${taskTitle}」已处理完成，点此回来查看`
      : '后台安排的任务已有新进展，点此回来查看',
  }
}

export interface AssistantDesktopNotifier {
  notify(
    frame: AssistantInflightWire,
    prefs: AssistantPreferences,
    opts?: { items?: readonly AssistantInflightItem[]; nowMs?: number },
  ): boolean
  reset(): void
}

export function createAssistantDesktopNotifier(): AssistantDesktopNotifier {
  const seen = new Set<string>()

  const remember = (key: string) => {
    seen.add(key)
    if (seen.size > MAX_SEEN_KEYS) {
      const oldest = seen.values().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
  }

  return {
    notify(frame, prefs, opts) {
      if (!canTriggerAssistantDesktopNotify(frame)) return false
      if (!prefs.desktopNotificationsEnabled) return false
      if (isWithinAssistantQuietHours(prefs, opts?.nowMs)) return false

      const jobKey = frame.jobId?.trim() || String(frame.updatedAt || 'global')
      const dedupeKey = `${jobKey}:${frame.reason}`
      if (seen.has(dedupeKey)) return false
      remember(dedupeKey)

      const { title, body } = buildAssistantDesktopNotificationContent(frame, opts?.items)
      try {
        const notification = new Notification(title, {
          body,
          tag: `oc-assistant-${dedupeKey}`,
        })
        notification.onclick = () => {
          try {
            window.focus()
          } catch {
            // Ignore focus failures in restricted browser environments.
          }
          try {
            notification.close()
          } catch {
            // Ignore close failures.
          }
        }
        return true
      } catch {
        return false
      }
    },
    reset() {
      seen.clear()
    },
  }
}

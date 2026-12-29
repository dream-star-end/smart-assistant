import { platforms, type Platform } from './protocol.js'

export type ChatPushKind = 'confirmation' | 'callback' | 'reminder'

export interface ChatPushReceipt {
  delivered: number
  outcome: 'delivered' | 'quiet' | 'unavailable' | 'failed' | 'unknown' | 'duplicate'
}

export interface ChatPreferences {
  primary?: Platform
  backup?: Platform
  quiet?: { start: string; end: string; zone: string }
}
export interface ChatPreferenceAccess {
  load: (uid: string) => Promise<ChatPreferences>
  save: (uid: string, prefs: ChatPreferences, expected: ChatPreferences) => Promise<boolean>
}

function clock(zone: string, date: Date) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date)
}

export function quietNow({ quiet }: ChatPreferences, date = new Date()) {
  if (!quiet) return false
  const { start, end, zone } = quiet
  const now = clock(zone, date)
  return start < end ? now >= start && now < end : now >= start || now < end
}

export function parseChatPreferences(value: unknown): ChatPreferences | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  if (Object.keys(value).some((k) => !['primary', 'backup', 'quiet'].includes(k))) return
  const { primary, backup, quiet } = value as ChatPreferences
  if (primary !== undefined && !platforms.includes(primary)) return
  if (backup !== undefined && (!primary || backup === primary || !platforms.includes(backup)))
    return
  const result: ChatPreferences = { ...(primary ? { primary } : {}), ...(backup ? { backup } : {}) }
  if (quiet !== undefined) {
    if (
      !quiet ||
      typeof quiet !== 'object' ||
      Object.keys(quiet).some((k) => !['start', 'end', 'zone'].includes(k))
    )
      return
    const { start, end, zone } = quiet
    const valid = (v: string) => typeof v === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v)
    if (
      !valid(start) ||
      !valid(end) ||
      start === end ||
      typeof zone !== 'string' ||
      !zone ||
      zone.length > 64
    )
      return
    try {
      clock(zone, new Date())
    } catch {
      return
    }
    result.quiet = { start, end, zone }
  }
  return result
}

// Never fail open into a multi-channel broadcast if preference lookup fails.
// A missing preference (not an error) preserves previous per-channel choices.
export function deliverNotices(
  settings: ChatPreferences | Promise<ChatPreferences>,
  send: (platform: Platform) => Promise<boolean>,
): Promise<number> {
  async function route(settings: ChatPreferences) {
    if (quietNow(settings)) return 0
    if (settings.primary) {
      if (await send(settings.primary)) return 1
      return settings.backup && (await send(settings.backup)) ? 1 : 0
    }
    const results = await Promise.all(platforms.map(send))
    return results.filter(Boolean).length
  }
  return settings instanceof Promise ? settings.then(route) : route(settings)
}

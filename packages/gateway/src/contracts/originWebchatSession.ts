// Shared by assistant and scheduler. No delivery or dispatch imports.
import { parseSessionKey } from '@openclaude/protocol/sessionKey'

export type OriginWebchatSession = {
  sessionKey: string
  agentId: string
  channel: 'webchat'
  peerKind: 'dm'
  peerId: string
}

const CRON_ISOLATED_CHANNEL = 'cron'

export function isCronIsolatedSessionKey(sessionKey: string): boolean {
  const parts = sessionKey.split(':')
  return parts.length >= 5 && parts[0] === 'agent' && parts[2] === CRON_ISOLATED_CHANNEL
}

/**
 * Only a live webchat DM session key may be stamped as origin-session.
 * Rejects main/group/cron/non-webchat/malformed keys so a model cannot aim the job
 * at another conversation by passing a raw session id, and keeps master turn-tape
 * injection strictly bound to webchat `client_sessions` (cross-channel WeChat/QQ/Telegram
 * proactive pushes use `job.deliver` via `/api/cron/channels` instead).
 */
export function parseOriginWebchatSessionKey(sessionKey: string): OriginWebchatSession | null {
  const trimmed = sessionKey.trim()
  if (!trimmed || isCronIsolatedSessionKey(trimmed)) return null
  let parsed: ReturnType<typeof parseSessionKey>
  try {
    parsed = parseSessionKey(trimmed)
  } catch {
    return null
  }
  if (parsed.scope !== 'dm' || parsed.channel !== 'webchat' || !parsed.peerId) return null
  if (!parsed.peerId.trim()) return null
  return {
    sessionKey: trimmed,
    agentId: parsed.agentId,
    channel: 'webchat',
    peerKind: 'dm',
    peerId: parsed.peerId,
  }
}

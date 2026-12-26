/**
 * create_reminder 的 origin-session 解析。
 * 模型只许传 resume=origin-session|isolated；会话键从 OPENCLAUDE_SESSION_KEY 盖章。
 * 当调用来自个人助理专属长线（agent:*:webchat:dm:web-assistant-*）且未显式指定 resume 时，
 * 默认回流 origin-session，确保提醒与周期简报统一回到助理主长线（显式传 isolated 不覆盖）。
 */

import { taskSessionKey } from './memoryRuntimeSettings.js'
import { isAssistantPrimarySessionId, parseSessionKey } from '@openclaude/protocol'

export const CLIENT_FORBIDDEN_RESUME_KEYS = [
  'originSessionKey',
  'sourceSessionId',
  'sourceUserId',
  'sessionId',
  'sessionKey',
] as const

export type ReminderResumeResolution =
  | { ok: true; resume?: 'origin-session'; originSessionKey?: string }
  | { ok: false; error: string }

export function isAssistantPrimaryWebchatSessionKey(sessionKey: string | undefined): boolean {
  const trimmed = (sessionKey ?? '').trim()
  if (!trimmed) return false
  try {
    const parsed = parseSessionKey(trimmed)
    return (
      Boolean(parsed.agentId) &&
      parsed.scope === 'dm' &&
      parsed.channel === 'webchat' &&
      isAssistantPrimarySessionId(parsed.peerId)
    )
  } catch {
    return false
  }
}

export function rejectClientAssignedResumeIds(args: object): string | null {
  const raw = args as Record<string, unknown>
  const hit = CLIENT_FORBIDDEN_RESUME_KEYS.filter((key) => key in raw)
  if (hit.length === 0) return null
  return `会话由网关从当前对话盖章,不接受客户端指定 ${hit.join(' / ')}`
}

export function resolveReminderResume(
  args: { resume?: unknown },
  env?: NodeJS.ProcessEnv,
): ReminderResumeResolution {
  if (args.resume === 'isolated') {
    return { ok: true }
  }
  const originSessionKey = taskSessionKey(env)
  if (args.resume === undefined || args.resume === null) {
    if (isAssistantPrimaryWebchatSessionKey(originSessionKey)) {
      return { ok: true, resume: 'origin-session', originSessionKey }
    }
    return { ok: true }
  }
  if (args.resume !== 'origin-session') {
    return { ok: false, error: 'resume 只接受 origin-session 或 isolated' }
  }
  if (!originSessionKey) {
    return {
      ok: false,
      error: '当前不在对话会话中,无法续跑本对话。请省略 resume,改用隔离定时任务。',
    }
  }
  return { ok: true, resume: 'origin-session', originSessionKey }
}

// Shared replay boundaries for text and media. A pending user row or a server
// notice must not move the model's last real turn in just one projection.
import { modelHistorySemanticRole, modelHistorySemanticText } from '@openclaude/protocol/modelHistory'
import type { ChatHistoryMessage } from '../session/types.js'

export function normForCompare(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

const SERVER_NOTICE_ASSISTANT_ID_PREFIXES = [
  'm-recovery-giveup-',
  'visible-fallback:',
  'tape-degraded:',
] as const

function isServerNoticeAssistantId(id: string): boolean {
  return SERVER_NOTICE_ASSISTANT_ID_PREFIXES.some((prefix) => id.startsWith(prefix))
}

/** Index of the latest assistant row an engine turn produced (server notices skipped). */
export function latestEngineAssistantIndex(messages: unknown[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const raw = messages[i]
    if (!raw || typeof raw !== 'object') continue
    const msg = raw as ChatHistoryMessage
    if (msg.system === true || msg.role !== 'assistant') continue
    const id = typeof msg.id === 'string' ? msg.id : ''
    if (id && isServerNoticeAssistantId(id)) continue
    return i
  }
  return -1
}

function isTrailingCurrentUserRow(raw: unknown, currentNorm: string): boolean {
  if (!raw || typeof raw !== 'object') return true
  const msg = raw as ChatHistoryMessage
  if (msg.system === true) return true
  const role = modelHistorySemanticRole(msg)
  if (!role) return true
  const text = modelHistorySemanticText(msg).trim()
  if (!text) return true
  const lastNorm = normForCompare(text)
  return (
    role === 'user' &&
    (msg.status === 'sending' ||
      msg.status === 'queued' ||
      Boolean(currentNorm && (lastNorm === currentNorm || currentNorm.startsWith(lastNorm))))
  )
}

export function trimTrailingCurrentUserMessages(messages: unknown[], currentUserText: string): unknown[] {
  const currentNorm = normForCompare(currentUserText)
  let end = messages.length
  while (end > 0 && isTrailingCurrentUserRow(messages[end - 1], currentNorm)) {
    end -= 1
  }
  return messages.slice(0, end)
}

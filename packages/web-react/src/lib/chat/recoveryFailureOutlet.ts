import type { ChatMessage } from './model'
import { isRecoveryControlUserTurn } from './pure'

function isNonEmptyId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/** Automatic recovery children only. A manual continuation does not hide the send failure. */
export function collectAutomaticRecoveredSourceIds(messages: readonly ChatMessage[]): Set<string> {
  return new Set(
    messages
      .filter(
        (message) => isRecoveryControlUserTurn(message) && message._automaticRecovery === true,
      )
      .map((message) => message._recoveryOfClientMessageId)
      .filter(isNonEmptyId),
  )
}

/**
 * The source error card is hidden once an automatic child exists. A later
 * failure whose card was filtered out still owns the user bubble.
 */
export function collectUnpresentedRecoveryOwners(input: {
  automaticRecoveredSourceIds: ReadonlySet<string>
  safeMessages: readonly ChatMessage[]
  renderableMessages: readonly ChatMessage[]
  visibleErrorTurnId: (clientMessageId: string) => string
}): ReadonlySet<string> {
  const unpresented = new Set<string>()
  if (!input.automaticRecoveredSourceIds.size) return unpresented
  const renderableIds = new Set(input.renderableMessages.map((message) => message.id))
  for (const row of input.safeMessages) {
    const failed = (row.role === 'assistant' && !!row._errorCode) || row._turnStatusRecord === true
    if (!failed || typeof row._clientMessageId !== 'string' || row._clientMessageId.length === 0)
      continue
    if (renderableIds.has(row.id)) continue
    if (input.automaticRecoveredSourceIds.has(row._clientMessageId)) continue
    const owner = input.visibleErrorTurnId(row._clientMessageId)
    if (input.automaticRecoveredSourceIds.has(owner)) unpresented.add(owner)
  }
  return unpresented
}

/** Context selection works on message values only, independent of row retrieval. */
import {
  availableModelHistoryTokens,
  estimateModelHistoryTokens,
  exactModelHistoryTextSuffix,
  MODEL_HISTORY_EXACT_SUFFIX_MARKER,
  modelHistoryReservedTokens,
  modelHistorySemanticRole,
  modelHistorySemanticText,
  resolveModelHistoryContextWindow,
} from '@openclaude/protocol/modelHistory'

/** Minimal shape this module relies on. Real messages carry more fields. */
export type MessageLike = {
  id?: string
  ts?: number
  _source?: string
  _orderSeq?: number
  _turnTapeOrdinal?: number
  [k: string]: unknown
}

export interface EngineContextReadOptions {
  contextWindow?: number | null
  engine?: string
  currentUserText?: string
  excludeClientMessageId?: string
}

function buildTruncatedSuffixMessage(row: MessageLike, text: string, remaining: number): MessageLike | null {
  if (remaining <= 64) return null
  const suffix = exactModelHistoryTextSuffix(
    text,
    Math.max(0, remaining - estimateModelHistoryTokens(MODEL_HISTORY_EXACT_SUFFIX_MARKER) - 4),
  )
  if (!suffix) return null
  const role = modelHistorySemanticRole(row)!
  return {
    role,
    text: MODEL_HISTORY_EXACT_SUFFIX_MARKER + suffix,
    ...(typeof row.id === 'string' ? { id: row.id } : {}),
    ...(typeof row._clientMessageId === 'string' ? { _clientMessageId: row._clientMessageId } : {}),
    ...(typeof row.status === 'string' ? { status: row.status } : {}),
    ...(typeof row.ts === 'number' ? { ts: row.ts } : {}),
  }
}

export function selectEngineContextSuffix(
  messages: MessageLike[],
  options: EngineContextReadOptions = {},
): { messages: MessageLike[]; truncated: boolean } {
  const rows = messages.filter((message) => {
    if (!message || modelHistorySemanticRole(message) === null) return false
    if (message.system === true) return false
    if (
      options.excludeClientMessageId &&
      (message.id === options.excludeClientMessageId ||
        message._clientMessageId === options.excludeClientMessageId)
    ) {
      return false
    }
    return modelHistorySemanticText(message).trim().length > 0
  })
  const contextWindow = resolveModelHistoryContextWindow(options.contextWindow, options.engine)
  if (contextWindow === null) return { messages: rows, truncated: false }

  let remaining = availableModelHistoryTokens(
    contextWindow,
    options.currentUserText ?? '',
    modelHistoryReservedTokens(options.engine),
  )
  const selected: MessageLike[] = []
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!
    const text = modelHistorySemanticText(row)
    const rowTokens = estimateModelHistoryTokens(text) + 4
    if (rowTokens > remaining) {
      const partial = buildTruncatedSuffixMessage(row, text, remaining)
      if (partial) selected.unshift(partial)
      return { messages: selected, truncated: true }
    }
    selected.unshift(row)
    remaining -= rowTokens
  }
  return { messages: selected, truncated: false }
}

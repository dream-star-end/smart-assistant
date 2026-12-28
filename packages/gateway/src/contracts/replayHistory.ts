import {
  modelHistoryRoleLabel,
  projectModelHistoryForReplay,
  type ModelHistorySemanticRole,
} from '@openclaude/protocol/modelHistory'
import { trimTrailingCurrentUserMessages } from './historyWindow.js'
import { renderHistoricalContextJsonPrompt } from './historicalContextPrompt.js'
import { foldRepeatedToolOutputs } from './toolReplay.js'

type ReplayOptions = { foldRepeatedToolOutputs?: boolean }

export type HistoricalJsonPromptRenderer = (
  messages: Array<{ role: string; text: string }>,
  currentUserText: string,
) => string

function fitRowsToPromptByteBudget(
  rows: Array<{ role: ModelHistorySemanticRole; text: string }>,
  maxPromptBytes: number,
  promptUserText: string,
  renderJsonPrompt: HistoricalJsonPromptRenderer,
): string | null {
  const render = (selectedRows: Array<{ role: ModelHistorySemanticRole; text: string }>): string =>
    renderJsonPrompt(
      selectedRows.map((message) => ({
        role: modelHistoryRoleLabel(message.role),
        text: message.text,
      })),
      promptUserText,
    )
  let selected: Array<{ role: ModelHistorySemanticRole; text: string }> = []
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const candidate = [rows[index]!, ...selected]
    if (Buffer.byteLength(render(candidate), 'utf8') > maxPromptBytes) break
    selected = candidate
  }
  return selected.length > 0 ? render(selected) : null
}

function truncateHistoryBody(body: string, maxHistoryChars: number | undefined): string {
  if (
    typeof maxHistoryChars !== 'number' ||
    !Number.isSafeInteger(maxHistoryChars) ||
    maxHistoryChars <= 0 ||
    body.length <= maxHistoryChars
  ) {
    return body
  }
  let start = body.length - maxHistoryChars
  const first = body.charCodeAt(start)
  if (first >= 0xdc00 && first <= 0xdfff && start > 0) start -= 1
  return `[Earlier history remains stored and can be retrieved when needed.]\n${body.slice(start)}`
}

export function buildHistoricalContextPromptWithRenderer(
  messages: unknown[],
  currentUserText: string,
  renderJsonPrompt: HistoricalJsonPromptRenderer,
  maxHistoryChars?: number,
  maxPromptBytes?: number,
  includeCurrentUserText = true,
  options?: ReplayOptions,
): string | null {
  const promptUserText = includeCurrentUserText ? currentUserText : ''
  const trimmed = trimTrailingCurrentUserMessages(messages, currentUserText)
  const projected = projectModelHistoryForReplay(trimmed, { recentFullTurns: 2 })
  const rows = options?.foldRepeatedToolOutputs ? foldRepeatedToolOutputs(projected) : projected
  if (rows.length === 0) return null
  if (
    typeof maxPromptBytes === 'number' &&
    Number.isSafeInteger(maxPromptBytes) &&
    maxPromptBytes > 0
  ) {
    return fitRowsToPromptByteBudget(rows, maxPromptBytes, promptUserText, renderJsonPrompt)
  }
  const rawBody = rows
    .map((message) => `${modelHistoryRoleLabel(message.role)}: ${message.text}`)
    .join('\n\n')
  const body = truncateHistoryBody(rawBody, maxHistoryChars)
  return [
    '<openclaude_previous_context>',
    'The current OpenClaude session was previously served by a different runner/provider or cannot be natively resumed. Use this transcript as prior conversation context. Do not restate it unless needed.',
    body,
    '</openclaude_previous_context>',
    '',
    '<current_user_message>',
    promptUserText,
    '</current_user_message>',
  ].join('\n')
}

export function buildHistoricalContextPrompt(
  messages: unknown[],
  currentUserText: string,
  maxHistoryChars?: number,
  maxPromptBytes?: number,
  includeCurrentUserText = true,
  options?: ReplayOptions,
): string | null {
  return buildHistoricalContextPromptWithRenderer(
    messages,
    currentUserText,
    renderHistoricalContextJsonPrompt,
    maxHistoryChars,
    maxPromptBytes,
    includeCurrentUserText,
    options,
  )
}

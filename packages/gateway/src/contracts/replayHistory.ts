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
  // Only the built-in JSON renderer guarantees that adding a row increases
  // the byte count. Custom renderers retain the exact legacy call sequence.
  if (renderJsonPrompt === renderHistoricalContextJsonPrompt) {
    // A JSON string needs at least one UTF-8 byte per input UTF-16 unit.
    // Exclude impossible rows before probing (an older tool may be huge).
    let first = rows.length
    let remaining = maxPromptBytes - promptUserText.length
    while (first > 0 && rows[first - 1]!.text.length <= remaining) {
      remaining -= rows[--first]!.text.length
    }
    let lo = first
    let hi = rows.length
    let best: string | null = null
    // Probe the entire possible suffix first: usually all of it fits.
    let start = lo
    while (lo < hi) {
      const candidate = render(rows.slice(start))
      if (Buffer.byteLength(candidate, 'utf8') <= maxPromptBytes) {
        best = candidate
        hi = start
      } else {
        lo = start + 1
      }
      start = Math.floor((lo + hi) / 2)
    }
    return best
  }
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

function replayRows(messages: unknown[], currentUserText: string, options?: ReplayOptions) {
  const trimmed = trimTrailingCurrentUserMessages(messages, currentUserText)
  const projected = projectModelHistoryForReplay(trimmed, { recentFullTurns: 2 })
  return options?.foldRepeatedToolOutputs ? foldRepeatedToolOutputs(projected) : projected
}

function replayBody(rows: ReturnType<typeof replayRows>) {
  return rows
    .map((message) => `${modelHistoryRoleLabel(message.role)}: ${message.text}`)
    .join('\n\n')
}

function renderTextReplay(rawBody: string, promptUserText: string, maxHistoryChars?: number) {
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

// The planner varies only the final suffix length. Never cache history
// across submissions, or allow a retry window to change the hot-turn cutoff.
export function buildHistoricalContextRetries(
  messages: unknown[], currentUserText: string, windows: readonly number[], options?: ReplayOptions,
): string[] {
  if (!windows.length) return []
  const rows = replayRows(messages, currentUserText, options)
  if (!rows.length) return []
  const body = replayBody(rows)
  return windows.map(chars => renderTextReplay(body, currentUserText, chars))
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
  const rows = replayRows(messages, currentUserText, options)
  if (rows.length === 0) return null
  if (
    typeof maxPromptBytes === 'number' &&
    Number.isSafeInteger(maxPromptBytes) &&
    maxPromptBytes > 0
  ) {
    return fitRowsToPromptByteBudget(rows, maxPromptBytes, promptUserText, renderJsonPrompt)
  }
  return renderTextReplay(replayBody(rows), promptUserText, maxHistoryChars)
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

/** Pure translation of provider content, metered usage and the strict reply/skip schema. */
import type { TokenUsage } from '../billing/calculator.js'

export function extractText(raw: unknown): string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ''
  const content = (raw as Record<string, unknown>).content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) =>
      part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string'
        ? String((part as Record<string, unknown>).text)
        : '',
    )
    .join('\n')
    .trim()
}

function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

export function responseUsage(raw: unknown): TokenUsage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const usage = (raw as Record<string, unknown>).usage
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null
  const row = usage as Record<string, unknown>
  const normalized = {
    input_tokens: tokenCount(row.input_tokens),
    output_tokens: tokenCount(row.output_tokens),
    cache_read_tokens: tokenCount(row.cache_read_input_tokens),
    cache_write_tokens: tokenCount(row.cache_creation_input_tokens),
  }
  if (normalized.input_tokens + normalized.output_tokens === 0) return null
  return normalized
}

export type ReplyDecision = { decision: 'skip' } | { decision: 'reply'; text: string }

export function parseReplyDecision(value: string): ReplyDecision | null {
  const start = value.indexOf('{')
  const end = value.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(value.slice(start, end + 1))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const row = parsed as Record<string, unknown>
  if (row.decision === 'skip' && Object.keys(row).sort().join('\0') === 'decision')
    return { decision: 'skip' }
  if (
    row.decision === 'reply' &&
    typeof row.text === 'string' &&
    Object.keys(row).sort().join('\0') === ['decision', 'text'].join('\0')
  )
    return { decision: 'reply', text: row.text }
  return null
}

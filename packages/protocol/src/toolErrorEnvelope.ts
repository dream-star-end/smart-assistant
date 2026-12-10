/**
 * Pure L0 Structured Tool Error Envelope (OCV5-1185 P1-4A).
 *
 * HARD CONSTRAINT: ZERO `@sinclair/typebox` imports and ZERO `node:*` imports so this module
 * stays ultra-light (0 external runtime deps) across browser, container MCP servers, and master.
 *
 * Provides:
 *   1. `ToolErrorEnvelope` — canonical machine-readable diagnostic envelope enabling 1-step
 *      agent self-healing (`missing_fields`, `invalid_fields`, `allowed_values`, `hint`) and
 *      deterministic audit classification (`code`, `errorClass`) without multi-language regexes.
 *   2. `formatToolErrorEnvelopeText` — renders human-readable diagnostics + embedded
 *      `<oc_tool_error>{...}</oc_tool_error>` JSON payload for MCP / CLI tool responses.
 *   3. `tryParseToolErrorEnvelope` — parses a `ToolErrorEnvelope` from a structured object,
 *      raw JSON string, or embedded `<oc_tool_error>...</oc_tool_error>` tag (surviving single-line
 *      whitespace normalization).
 */
import type { ToolFailureErrorClass } from './toolFailureAudit.js'

export const TOOL_ERROR_ENVELOPE_TAG_OPEN = '<oc_tool_error>'
export const TOOL_ERROR_ENVELOPE_TAG_CLOSE = '</oc_tool_error>'

const VALID_TOOL_ERROR_CLASSES: ReadonlySet<string> = new Set<ToolFailureErrorClass>([
  'unknown_skill',
  'command_not_found',
  'not_executable',
  'file_not_found',
  'permission_denied',
  'edit_conflict',
  'timeout',
  'cancelled',
  'validation_error',
  'rate_limited',
  'service_unavailable',
  'network_error',
  'process_exit',
  'other',
  'empty_output',
  'task_not_found',
  'task_dead',
])

const VALID_CODE_RE = /^[A-Za-z0-9_.:-]{1,96}$/

export interface ToolErrorEnvelope {
  readonly code: string
  readonly message: string
  readonly errorClass: ToolFailureErrorClass
  readonly missing_fields?: readonly string[]
  readonly invalid_fields?: readonly string[]
  readonly allowed_values?: Readonly<Record<string, readonly string[]>>
  readonly hint?: string
}

export interface FormatToolErrorTextOptions {
  /** Prefix line header. Defaults to `'error: '`. */
  readonly prefix?: string
  /** Include `<oc_tool_error>{...}</oc_tool_error>` block. Defaults to `true`. */
  readonly embedEnvelopeTag?: boolean
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0
}

function normalizeStringList(v: unknown): readonly string[] | undefined {
  if (v === undefined) return undefined
  if (!Array.isArray(v)) return null as unknown as undefined
  const out: string[] = []
  for (const item of v) {
    if (typeof item !== 'string' || !item.trim()) return null as unknown as undefined
    out.push(item.trim())
  }
  return out
}

function normalizeAllowedValues(
  v: unknown,
): Readonly<Record<string, readonly string[]>> | undefined | null {
  if (v === undefined) return undefined
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return null
  const out: Record<string, readonly string[]> = {}
  for (const [k, rawVals] of Object.entries(v as Record<string, unknown>)) {
    if (!k.trim() || !Array.isArray(rawVals)) return null
    const list: string[] = []
    for (const item of rawVals) {
      if (typeof item !== 'string') return null
      list.push(item)
    }
    out[k] = list
  }
  return out
}

function validateEnvelopeRecord(candidate: unknown): ToolErrorEnvelope | null {
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return null
  }
  const rec = candidate as Record<string, unknown>
  if (!isNonEmptyString(rec.code) || !VALID_CODE_RE.test(rec.code.trim())) {
    return null
  }
  if (!isNonEmptyString(rec.message)) {
    return null
  }
  if (typeof rec.errorClass !== 'string' || !VALID_TOOL_ERROR_CLASSES.has(rec.errorClass)) {
    return null
  }

  let missingFields: readonly string[] | undefined
  if (rec.missing_fields !== undefined) {
    const parsed = normalizeStringList(rec.missing_fields)
    if (!parsed) return null
    if (parsed.length > 0) missingFields = parsed
  }

  let invalidFields: readonly string[] | undefined
  if (rec.invalid_fields !== undefined) {
    const parsed = normalizeStringList(rec.invalid_fields)
    if (!parsed) return null
    if (parsed.length > 0) invalidFields = parsed
  }

  const allowedValues = normalizeAllowedValues(rec.allowed_values)
  if (allowedValues === null) return null

  if (rec.hint !== undefined && typeof rec.hint !== 'string') {
    return null
  }
  const hint = typeof rec.hint === 'string' && rec.hint.trim() ? rec.hint.trim() : undefined

  return {
    code: rec.code.trim(),
    message: rec.message.trim(),
    errorClass: rec.errorClass as ToolFailureErrorClass,
    ...(missingFields ? { missing_fields: missingFields } : {}),
    ...(invalidFields ? { invalid_fields: invalidFields } : {}),
    ...(allowedValues && Object.keys(allowedValues).length > 0
      ? { allowed_values: allowedValues }
      : {}),
    ...(hint ? { hint } : {}),
  }
}

/**
 * Format a `ToolErrorEnvelope` into self-healing diagnostic text for MCP/CLI tool output,
 * including human-readable `missing_fields`, `invalid_fields`, `allowed_values`, `hint`,
 * and an embedded `<oc_tool_error>{...}</oc_tool_error>` block for deterministic parsing.
 */
export function formatToolErrorEnvelopeText(
  envelope: ToolErrorEnvelope,
  options?: FormatToolErrorTextOptions,
): string {
  const prefix = options?.prefix ?? 'error: '
  const embed = options?.embedEnvelopeTag ?? true
  const lines: string[] = [`${prefix}${envelope.message}`]

  if (envelope.missing_fields && envelope.missing_fields.length > 0) {
    lines.push(`missing_fields: [${envelope.missing_fields.join(', ')}]`)
  }
  if (envelope.invalid_fields && envelope.invalid_fields.length > 0) {
    lines.push(`invalid_fields: [${envelope.invalid_fields.join(', ')}]`)
  }
  if (envelope.allowed_values && Object.keys(envelope.allowed_values).length > 0) {
    const formatted = Object.entries(envelope.allowed_values)
      .map(([field, vals]) => `${field}: ${vals.map((v) => JSON.stringify(v)).join(' | ')}`)
      .join('; ')
    lines.push(`allowed_values: ${formatted}`)
  }
  if (envelope.hint) {
    lines.push(`hint: ${envelope.hint}`)
  }
  if (embed) {
    const clean = validateEnvelopeRecord(envelope) ?? envelope
    lines.push(`${TOOL_ERROR_ENVELOPE_TAG_OPEN}${JSON.stringify(clean)}${TOOL_ERROR_ENVELOPE_TAG_CLOSE}`)
  }
  return lines.join('\n')
}

/**
 * Parse a `ToolErrorEnvelope` from:
 *   1. A direct object matching `ToolErrorEnvelope`
 *   2. A raw JSON string encoding `ToolErrorEnvelope`
 *   3. Free-form tool error text containing `<oc_tool_error>{...}</oc_tool_error>`
 * Returns `null` when absent or malformed.
 */
export function tryParseToolErrorEnvelope(input: unknown): ToolErrorEnvelope | null {
  if (input === null || input === undefined) return null
  if (typeof input === 'object') {
    return validateEnvelopeRecord(input)
  }
  if (typeof input !== 'string') return null
  const trimmed = input.trim()
  if (!trimmed) return null

  const openIdx = trimmed.indexOf(TOOL_ERROR_ENVELOPE_TAG_OPEN)
  if (openIdx >= 0) {
    const jsonStart = openIdx + TOOL_ERROR_ENVELOPE_TAG_OPEN.length
    const closeIdx = trimmed.indexOf(TOOL_ERROR_ENVELOPE_TAG_CLOSE, jsonStart)
    if (closeIdx > jsonStart) {
      const rawJson = trimmed.slice(jsonStart, closeIdx).trim()
      try {
        return validateEnvelopeRecord(JSON.parse(rawJson))
      } catch {
        return null
      }
    }
  }

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      return validateEnvelopeRecord(JSON.parse(trimmed))
    } catch {
      return null
    }
  }
  return null
}

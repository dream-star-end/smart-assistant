import { createHash } from 'node:crypto'

export function requireInput(value: unknown): asserts value {
  if (!value) throw new Error('CC5_NATIVE_TOOL_INPUT_INVALID')
}

/**
 * Wire canonical JSON shared with remote Python MCP helpers: object keys sorted in UTF-8 byte
 * order, numbers in ECMAScript Number::toString form, compact, raw UTF-8 strings.
 */
export function canonicalToolJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalToolJson(item === undefined ? null : item)).join(',')}]`
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort((left, right) => Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8')))
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalToolJson(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

export function cc5ToolInputSha256(args: unknown): string {
  requireInput(args && typeof args === 'object' && !Array.isArray(args))
  return createHash('sha256').update(canonicalToolJson(args)).digest('hex')
}

/**
 * Shared pure HTTP header / JSON body `Idempotency-Key` normalization for Swarm steer commands
 * across commercial proxy edge and container/selfhost gateway (OCV5-945).
 *
 * Pure browser/contract-safe TypeScript (zero Node built-in imports).
 */
const MAX_SWARM_IDEMPOTENCY_KEY_CHARS = 256

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

export function normalizeSwarmIdempotencyKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_SWARM_IDEMPOTENCY_KEY_CHARS) return undefined
  if (hasAsciiControlChar(trimmed)) return undefined
  return trimmed
}

export function extractSwarmSteerIdempotencyKey(
  body: Record<string, unknown>,
  headers?: Readonly<Record<string, string | readonly string[] | undefined>>,
): string | undefined {
  const headerRaw = headers?.['idempotency-key']
  const headerVal = Array.isArray(headerRaw) ? headerRaw[0] : headerRaw
  return (
    normalizeSwarmIdempotencyKey(headerVal) ??
    normalizeSwarmIdempotencyKey(body.idempotencyKey) ??
    normalizeSwarmIdempotencyKey(body.idempotency_key) ??
    normalizeSwarmIdempotencyKey(body.requestId) ??
    normalizeSwarmIdempotencyKey(body.request_id)
  )
}

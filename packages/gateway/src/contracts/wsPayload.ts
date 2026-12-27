import { createLimitRegistry } from '@openclaude/kernel'

export const DEFAULT_WS_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024
export const MIN_WS_MAX_PAYLOAD_BYTES = 256 * 1024
const limits = createLimitRegistry()
const id = 'gateway.ws_payload.absolute_bytes'
limits.register({
  id, domain: 'gateway.ws_payload', tier: 'L0_physical', unit: 'bytes', owner: 'gateway',
  rationale: 'Hard ceiling for the legacy WebSocket payload override; the normal default stays 16 MiB.',
  onHit: 'fail_loud', tunable: false, value: 448 * 1024 * 1024,
})
export const MAX_WS_MAX_PAYLOAD_BYTES = limits.resolve(id)

export const DEFAULT_LEGACY_BASE64_MAX_BYTES = 8 * 1024 * 1024

function parseNonNegativeInt(raw: string | undefined): number | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const parsed = Number.parseInt(trimmed, 10)
  return Number.isSafeInteger(parsed) ? parsed : null
}

/**
 * Resolve `WebSocketServer` `maxPayload` in bytes.
 * Supports `OC_WS_MAX_PAYLOAD_BYTES` override for emergency rollback.
 */
export function wsPayloadBytes(env: NodeJS.ProcessEnv): number {
  const parsed = parseNonNegativeInt(env.OC_WS_MAX_PAYLOAD_BYTES)
  if (parsed === null || parsed < MIN_WS_MAX_PAYLOAD_BYTES) {
    return DEFAULT_WS_MAX_PAYLOAD_BYTES
  }
  return Math.min(parsed, MAX_WS_MAX_PAYLOAD_BYTES)
}

/**
 * Resolve maximum decoded bytes allowed for legacy inline base64 WS attachments.
 * `OC_WS_LEGACY_BASE64_MAX_BYTES=0` disables inline base64 completely.
 */
export function inlineBase64Bytes(env: NodeJS.ProcessEnv): number {
  const parsed = parseNonNegativeInt(env.OC_WS_LEGACY_BASE64_MAX_BYTES)
  if (parsed !== null) {
    return Math.min(parsed, MAX_WS_MAX_PAYLOAD_BYTES)
  }
  const wsCap = wsPayloadBytes(env)
  return Math.min(DEFAULT_LEGACY_BASE64_MAX_BYTES, Math.floor(wsCap * 0.75))
}

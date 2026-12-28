/**
 * WebSocket frame payload & legacy inline-base64 attachment guardrails (OCV5-825).
 *
 * Modern web clients stream attachments over HTTP `/api/uploads` and send small
 * `/api/media/*` URL references over WS. Keeping `WebSocketServer.maxPayload`
 * at 448 MiB allowed a single malformed or legacy base64 frame to allocate
 * ~1 GiB of V8 heap inside a 4 GiB container.
 *
 * Defaults tighten `maxPayload` to 16 MiB (with `OC_WS_MAX_PAYLOAD_BYTES`
 * escape hatch) and cap legacy inline base64 payloads to 8 MiB with a clear
 * actionable error directing clients to HTTP `/api/uploads`.
 */

import { wsPayloadSettings } from './settings/sessionPolicy.js'
import { inlineBase64Bytes, wsPayloadBytes } from './contracts/wsPayload.js'
export {
  DEFAULT_WS_MAX_PAYLOAD_BYTES, MIN_WS_MAX_PAYLOAD_BYTES, MAX_WS_MAX_PAYLOAD_BYTES,
  DEFAULT_LEGACY_BASE64_MAX_BYTES,
} from './contracts/wsPayload.js'

export function resolveWsMaxPayloadBytes(env: NodeJS.ProcessEnv = wsPayloadSettings()): number {
  return wsPayloadBytes(env)
}

export function resolveLegacyBase64MaxBytes(env: NodeJS.ProcessEnv = wsPayloadSettings()): number {
  return inlineBase64Bytes(env)
}

export function formatLegacyBase64OversizeError(byteLen: number, limitBytes: number): string {
  const actualMb = (byteLen / 1024 / 1024).toFixed(1)
  if (limitBytes <= 0) {
    return `WebSocket 内联 base64 附件已停用 (${actualMb}MB)，请改用 HTTP /api/uploads 上传接口`
  }
  const limitMb = (limitBytes / 1024 / 1024).toFixed(limitBytes % (1024 * 1024) === 0 ? 0 : 1)
  return `WebSocket 内联 base64 附件超过 ${limitMb}MB 上限 (${actualMb}MB)，大文件请刷新客户端并改用 HTTP /api/uploads 流式上传`
}

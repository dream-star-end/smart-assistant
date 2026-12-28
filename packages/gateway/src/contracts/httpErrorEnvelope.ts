/**
 * Backward-compatible Gateway structured HTTP error envelope helper (OCV5-1185 P1-4A).
 *
 * Bridges legacy gateway `{ error: "<string>", code? }` callers and commercial/V5 structured
 * `{ error: { code, message, issues? }, code, message }` consumers:
 *   - Default (`legacyStringError: false` / omitted):
 *       `{ error: { code, message, ...(issues ? { issues } : {}) }, code, message, ...extra }`
 *   - Legacy string-error compatibility (`legacyStringError: true`, e.g. `/api/board/*`):
 *       `{ error: message, errorEnvelope: { code, message, ...(issues ? { issues } : {}) }, code, message, ...extra }`
 *     preserving `typeof body.error === 'string'` for existing callers/tests while exposing
 *     `body.message`, `body.code`, and `body.errorEnvelope` uniformly.
 */
import type { ServerResponse } from 'node:http'
import { sendJson as kernelSendJson } from '@openclaude/kernel'
import { withUserError } from '@openclaude/protocol/userErrorCatalog'

export interface GatewayErrorIssue {
  readonly path: string
  readonly message: string
}

export interface GatewayStructuredErrorObject {
  readonly code: string
  readonly message: string
  readonly issues?: readonly GatewayErrorIssue[]
}

export interface SendGatewayStructuredErrorOptions {
  readonly code?: string
  readonly message: string
  readonly issues?: readonly GatewayErrorIssue[]
  readonly extra?: Readonly<Record<string, unknown>>
  /**
   * When `true`, keeps top-level `error` as a string (`error: message`) for legacy route families
   * while still attaching `code`, `message`, and `errorEnvelope: { code, message, issues? }`.
   */
  readonly legacyStringError?: boolean
}

export function defaultGatewayErrorCodeForStatus(status: number): string {
  switch (status) {
    case 400:
      return 'validation'
    case 401:
      return 'unauthorized'
    case 403:
      return 'forbidden'
    case 404:
      return 'not_found'
    case 405:
      return 'method_not_allowed'
    case 408:
      return 'request_timeout'
    case 409:
      return 'conflict'
    case 413:
      return 'payload_too_large'
    case 422:
      return 'unprocessable_entity'
    case 423:
      return 'lease_held'
    case 429:
      return 'rate_limited'
    case 503:
      return 'service_unavailable'
    default:
      return status >= 500 ? 'internal_error' : 'bad_request'
  }
}

export function buildGatewayStructuredErrorBody(
  status: number,
  options: SendGatewayStructuredErrorOptions,
): Record<string, unknown> {
  const extraCode =
    typeof options.extra?.code === 'string' && options.extra.code.trim()
      ? options.extra.code.trim()
      : undefined
  const code = options.code?.trim() || extraCode || defaultGatewayErrorCodeForStatus(status)
  const message = options.message
  const envelope: GatewayStructuredErrorObject = {
    code,
    message,
    ...(options.issues && options.issues.length > 0 ? { issues: options.issues } : {}),
  }

  if (options.legacyStringError) {
    return {
      ...(options.extra ?? {}),
      error: message,
      code,
      message,
      errorEnvelope: envelope,
    }
  }

  return {
    ...(options.extra ?? {}),
    error: envelope,
    code,
    message,
  }
}

export function sendGatewayStructuredError(
  res: ServerResponse,
  status: number,
  options: SendGatewayStructuredErrorOptions,
): void {
  const payload = buildGatewayStructuredErrorBody(status, options)
  kernelSendJson(res, status, withUserError(payload, status))
}

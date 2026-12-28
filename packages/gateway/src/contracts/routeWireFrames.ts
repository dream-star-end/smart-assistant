/** WebSocket upgrade and outbound routing rules, independent of any engine or turn runtime. */
import type { IncomingHttpHeaders } from 'node:http'
import { newTraceId, parseTraceIdCandidate } from '@openclaude/protocol/traceId'
import type { Logger } from '../logger.js'

// ── V3 S12e CG6 — connection-level trace helpers ──

/**
 * Parse the connection-level trace id from the WS upgrade request headers.
 *
 * Contract:
 *   - `headers` must be a Node `IncomingMessage.headers` value
 *     (keys already lowercased, values `string | string[] | undefined`). We do
 *     NOT case-insensitive match — runtime Node http already canonicalises,
 *     and the symmetric Go side(node-agent CG5)uses CanonicalMIMEHeaderKey
 *     against the *upper-case* header constant for the same reason.
 *   - Multi-value headers(`string[]`)take the first value, matching the Go
 *     ParseHeader "first value unwrap" rule(see protocol/testdata fixture).
 *   - On any `parseTraceIdCandidate` failure we synthesise a fresh
 *     `newTraceId()` so WS upgrade never blocks on bad header — and emit a
 *     `warn` carrying ONLY the issue enum, never the raw header value
 *     (anti-log-injection / log-size DoS).
 *
 * Returns: always a valid trace id string(either the client-supplied one or
 * a fresh fallback).
 *
 * Exported as `_` prefixed test seam — single-call-site internal helper, the
 * underscore signals "do not import from outside gateway".
 */
export function _parseConnectionTraceIdFromUpgrade(
  headers: IncomingHttpHeaders,
  log: Logger,
): string {
  const raw = headers['x-connection-trace-id']
  const candidate = Array.isArray(raw) ? raw[0] : raw
  const result = parseTraceIdCandidate(candidate)
  if (result.ok) return result.traceId
  log.warn('ws.upgrade.connection_trace_invalid', { issue: result.issue })
  return newTraceId()
}

/**
 * Strip the private routing-only fields from any outbound-shaped frame,
 * returning the wire-safe frame and the stripped values.
 *
 * Private fields(all underscore-prefixed):
 *   - `_userId`           — caller-stamped, used by deliver() to scope peerKey
 *   - `_traceId`          — CG7 will stamp(turn-level trace)
 *   - `_connectionTraceId`— CG7 will stamp(connection-level trace)
 *   - `_peerId`           — legacy routing helper(some callers stash this)
 *
 * Why explicit destructure(not a blacklist loop): the field set is small,
 * fixed, and each one has clear ownership.  An explicit destructure creates
 * a single audit point for known private fields — adding a new private field
 * forces an update here, which is the moment we want to review it. (A
 * future typo'd field name on the producer side still requires its own care;
 * this helper is the *known fields* audit point, not a typo shield.)
 *
 * Type-honest generic: returns `Omit<T, '_userId' | ...>` so callers see the
 * private fields removed in the type system, not just at runtime. Two callers
 * use this:
 *   - `deliver()` for `OutboundMessage`-shaped frames(adapter + WS branches)
 *   - `_sendStampedSessionFrame()` for `outbound.permission_request` /
 *     `outbound.permission_settled` / `outbound.model_switch.prepared`
 *     direct-send paths — these frames extend
 *     the same routing tuple but aren't typed as `OutboundMessage`, so we widen
 *     the input to any `Record<string, unknown>` superset.
 */
export type PrivateRoutingFields = {
  _userId?: string
  _traceId?: string
  _connectionTraceId?: string
  _peerId?: string
}

export function _stripPrivateRoutingFields<T extends Record<string, unknown>>(
  out: T,
): {
  wire: Omit<T, '_userId' | '_traceId' | '_connectionTraceId' | '_peerId'>
  userId?: string
  traceId?: string
  connectionTraceId?: string
  peerId?: string
} {
  const { _userId, _traceId, _connectionTraceId, _peerId, ...wire } = out as T &
    PrivateRoutingFields
  return {
    wire: wire as Omit<T, '_userId' | '_traceId' | '_connectionTraceId' | '_peerId'>,
    userId: _userId,
    traceId: _traceId,
    connectionTraceId: _connectionTraceId,
    peerId: _peerId,
  }
}

export function rebindOutboundClientMessageId(args: {
  clientMessageId?: string | null
  sessionKey?: string | null
  isFenced: (sessionKey: string, cmid: string) => boolean
  openTurnClientMessageId?: string | null
}): string | undefined {
  const open =
    typeof args.openTurnClientMessageId === 'string' && args.openTurnClientMessageId
      ? args.openTurnClientMessageId
      : undefined
  const sessionKey = typeof args.sessionKey === 'string' ? args.sessionKey : ''
  const cmid = typeof args.clientMessageId === 'string' ? args.clientMessageId : ''
  if (cmid && sessionKey && args.isFenced(sessionKey, cmid)) {
    return open
  }
  if (cmid) return cmid
  return open
}

/**
 * Turns a user sent over the chat socket. Only these end a failed session start with their own
 * error card; internal callers (cron, delegate callbacks, channels) keep the throw they retry on.
 */
export const userSentTurnFrames = new WeakSet<object>()

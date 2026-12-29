/**
 * Public browser ↔ authenticated per-user container live-browser WebSocket bridge (OCV5-857).
 *
 * Mirrors `containerPreviewBridge.ts` security & backpressure invariants:
 * - Public path `/ws/live-browser` authenticated via exact `Origin` + single-use
 *   `Sec-WebSocket-Protocol: live-browser-v1, ticket.<ticket>` consumed synchronously.
 * - Signs a domain-separated Ed25519 `X-OpenClaude-Live-Browser-Assertion` bound to
 *   `uid`, `containerId`, `agentId`, and single-use `sessionId`.
 * - Works transparently across BOTH local Docker bridge containers and remote node-agent
 *   mTLS+PSK tunnels (`containerWsPath: '/ws/live-browser'`).
 * - Relays JSON control frames and binary `OCLB` video frames with latest-only 2 MiB backpressure.
 */
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'

import {
  LIVE_BROWSER_ASSERTION_HEADER,
  LIVE_BROWSER_INTERNAL_WS_PATH,
  LIVE_BROWSER_MAX_BINARY_FRAME_BYTES,
  LIVE_BROWSER_PUBLIC_WS_PATH,
  LIVE_BROWSER_TICKET_PROTOCOL,
} from '@openclaude/protocol'
import {
  createBrowserStreamBridge,
  normalizeStreamOrigin,
  streamCapacity,
  type BrowserStreamDeps,
  type BrowserStreamHandler,
  safePathname,
  rejectUpgrade,
} from './browserStreamBridge.js'
import {
  LIVE_BROWSER_TICKET_CHARS,
  type LiveBrowserTicketRecord,
  type LiveBrowserTicketStore,
} from './liveBrowserTickets.js'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L0_physical', onHit: LimitOnHit = 'fail_loud') => {
  _lim.register({ id, domain: 'commercial.live_browser_bridge', tier, unit, rationale, onHit, owner: 'commercial-ws', value })
  return _lim.resolve(id)
}

const MAX_CONTROL_BYTES = reg('commercial.live_browser_bridge.max_control_bytes', 64 * 1024, 'bytes', 'Cap JSON control message size on live-browser WebSocket', 'L1_protocol')
export const LIVE_BROWSER_MAX_FRAME_BYTES = LIVE_BROWSER_MAX_BINARY_FRAME_BYTES
const MAX_EARLY_BYTES = reg('commercial.live_browser_bridge.max_early_bytes', 128 * 1024, 'bytes', 'Bound pre-ready buffered client bytes during container WS handshake', 'L0_physical', 'backpressure')
const MAX_EARLY_MESSAGES = reg('commercial.live_browser_bridge.max_early_messages', 64, 'messages', 'Bound pre-ready queued control messages before container socket opens', 'L0_physical', 'backpressure')
const MAX_BUFFERED_BYTES = reg('commercial.live_browser_bridge.max_buffered_bytes', 2 * 1024 * 1024, 'bytes', 'Backpressure ceiling for WebSocket send buffer before dropping frames', 'L0_physical', 'backpressure')
const DEFAULT_GLOBAL_CAP = reg('commercial.live_browser_bridge.default_global_cap', 8, 'sessions', 'Default concurrent live-browser WebSocket sessions per gateway', 'L2_budget', 'backpressure')
const CONNECT_TIMEOUT_MS = reg('commercial.live_browser_bridge.connect_timeout_ms', 30_000, 'ms', 'Upstream container WebSocket connect timeout for live-browser', 'L1_protocol')
const UPGRADE_PENDING_TIMEOUT_MS = reg('commercial.live_browser_bridge.upgrade_pending_timeout_ms', 5_000, 'ms', 'Timeout waiting for WebSocket upgrade handshake completion', 'L1_protocol')

const ALLOWED_CLIENT_CONTROL_TYPES: ReadonlySet<string> = new Set([
  'takeover',
  'handoff_watch',
  'pointer',
  'wheel',
  'key',
  'insert_text',
  'navigate',
  'history',
  'tab',
  'resize',
  'dialog',
  'open',
  'close_browser',
  'ping',
])

const ALLOWED_SERVER_CONTROL_TYPES: ReadonlySet<string> = new Set([
  'ready',
  'state',
  'cursor',
  'handoff_ready',
  'handoff_vetoed',
  'error',
  'pong',
])

function isAllowedControlMessage(text: string, allowedTypes: ReadonlySet<string>): boolean {
  try {
    const parsed = JSON.parse(text) as { type?: unknown }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    return typeof parsed.type === 'string' && allowedTypes.has(parsed.type)
  } catch {
    return false
  }
}

export interface LiveBrowserBridgeDeps extends BrowserStreamDeps {
  tickets: LiveBrowserTicketStore
}

export type LiveBrowserBridgeHandler = BrowserStreamHandler
export { normalizeStreamOrigin as normalizeLiveBrowserAllowedOrigin }

export function createLiveBrowserBridge(deps: LiveBrowserBridgeDeps): LiveBrowserBridgeHandler {
  return createBrowserStreamBridge<LiveBrowserTicketRecord>(deps, {
    label: 'live browser',
    logPrefix: 'live_browser',
    publicPath: LIVE_BROWSER_PUBLIC_WS_PATH,
    upstreamPath: LIVE_BROWSER_INTERNAL_WS_PATH,
    ticketProtocol: LIVE_BROWSER_TICKET_PROTOCOL,
    assertionHeader: LIVE_BROWSER_ASSERTION_HEADER,
    parseTicket: parseLiveBrowserTicketProtocols,
    sign: (signer, ticket, identity) =>
      signer.signLiveBrowserAssertion({ ...identity, agentId: ticket.agentId }).envelope,
    controlBytes: MAX_CONTROL_BYTES,
    maxFrameBytes: LIVE_BROWSER_MAX_FRAME_BYTES,
    earlyBytes: MAX_EARLY_BYTES,
    earlyMessages: MAX_EARLY_MESSAGES,
    bufferedBytes: MAX_BUFFERED_BYTES,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    upgradeTimeoutMs: UPGRADE_PENDING_TIMEOUT_MS,
    capacity: streamCapacity(deps.maxGlobalSessions, DEFAULT_GLOBAL_CAP, 128),
    allowClient: text => isAllowedControlMessage(text, ALLOWED_CLIENT_CONTROL_TYPES),
    allowServer: text => isAllowedControlMessage(text, ALLOWED_SERVER_CONTROL_TYPES),
    normalClose: code => code === 1000 || code === 4001,
    errorType: 'error',
    messages: {
      unavailable: 'live browser stream unavailable',
      timeout: '云端浏览器流连接超时，请重试',
      disconnected: '云端浏览器连接已断开，请重试',
      binary: '控制通道不接受二进制输入',
      overflow: '浏览器尚未就绪，请稍后操作',
    },
  })
}

export function parseLiveBrowserTicketProtocols(raw: string | string[] | undefined): string | null {
  if (typeof raw !== 'string' || raw.length > 256) return null
  const parts = raw.split(',').map((part) => part.trim())
  if (parts.length !== 2 || parts[0] !== LIVE_BROWSER_TICKET_PROTOCOL) return null
  const tokenPart = parts[1] ?? ''
  if (!tokenPart.startsWith('ticket.')) return null
  const ticket = tokenPart.slice('ticket.'.length)
  return new RegExp(`^[A-Za-z0-9_-]{${LIVE_BROWSER_TICKET_CHARS}}$`).test(ticket) ? ticket : null
}

/**
 * R2 #2: Commercial Master ALWAYS claims `/ws/live-browser` upgrades.
 * If `liveBrowserBridge` was not mounted (e.g. authority signer or runtime unavailable),
 * respond 503 Service Unavailable immediately so the request NEVER falls through to
 * Gateway's standalone live-browser upgrade handler.
 */
export function claimUnavailableLiveBrowserUpgrade(
  req: IncomingMessage,
  socket: Duplex,
): boolean {
  if (safePathname(req.url) !== LIVE_BROWSER_PUBLIC_WS_PATH) return false
  rejectUpgrade(socket, 503, 'live browser stream unavailable')
  return true
}

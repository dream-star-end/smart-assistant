/** Public browser ↔ authenticated per-user container preview bridge. */

import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'

import {
  CONTAINER_PREVIEW_ASSERTION_HEADER,
  CONTAINER_PREVIEW_MAX_BINARY_FRAME_BYTES,
  CONTAINER_PREVIEW_PROTOCOL_VERSION,
  CONTAINER_PREVIEW_PUBLIC_WS_PATH,
  CONTAINER_PREVIEW_TICKET_PROTOCOL,
  type ContainerPreviewOpenMessage,
} from '@openclaude/protocol'
import { containerPreviewTargetHash } from '@openclaude/protocol/containerPreviewAuth'
import {
  createBrowserStreamBridge,
  normalizeStreamOrigin,
  streamCapacity,
  type BrowserStreamDeps,
  type BrowserStreamHandler,
} from './browserStreamBridge.js'
import {
  CONTAINER_PREVIEW_TICKET_CHARS,
  type ContainerPreviewTicketRecord,
  type ContainerPreviewTicketStore,
} from './containerPreviewTickets.js'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L0_physical', onHit: LimitOnHit = 'fail_loud') => {
  _lim.register({ id, domain: 'commercial.container_preview_bridge', tier, unit, rationale, onHit, owner: 'commercial-ws', value })
  return _lim.resolve(id)
}

const MAX_CONTROL_BYTES = reg('commercial.container_preview_bridge.max_control_bytes', 64 * 1024, 'bytes', 'Cap JSON control message size on container preview WebSocket', 'L1_protocol')
export const CONTAINER_PREVIEW_MAX_FRAME_BYTES = CONTAINER_PREVIEW_MAX_BINARY_FRAME_BYTES
const MAX_EARLY_BYTES = reg('commercial.container_preview_bridge.max_early_bytes', 128 * 1024, 'bytes', 'Bound pre-ready buffered client bytes during container WS handshake', 'L0_physical', 'backpressure')
const MAX_EARLY_MESSAGES = reg('commercial.container_preview_bridge.max_early_messages', 64, 'messages', 'Bound pre-ready queued control messages before container socket opens', 'L0_physical', 'backpressure')
const MAX_BUFFERED_BYTES = reg('commercial.container_preview_bridge.max_buffered_bytes', 2 * 1024 * 1024, 'bytes', 'Backpressure ceiling for WebSocket send buffer before dropping frames', 'L0_physical', 'backpressure')
const DEFAULT_GLOBAL_CAP = reg('commercial.container_preview_bridge.default_global_cap', 4, 'sessions', 'Default concurrent container preview WebSocket sessions per gateway', 'L2_budget', 'backpressure')
const CONNECT_TIMEOUT_MS = reg('commercial.container_preview_bridge.connect_timeout_ms', 30_000, 'ms', 'Upstream container WebSocket connect timeout for container preview', 'L1_protocol')

export interface ContainerPreviewBridgeDeps extends BrowserStreamDeps {
  tickets: ContainerPreviewTicketStore
}

export type ContainerPreviewBridgeHandler = BrowserStreamHandler
export { normalizeStreamOrigin as normalizeContainerPreviewAllowedOrigin }

export function createContainerPreviewBridge(deps: ContainerPreviewBridgeDeps): ContainerPreviewBridgeHandler {
  return createBrowserStreamBridge<ContainerPreviewTicketRecord>(deps, {
    label: 'preview',
    logPrefix: 'container_preview',
    publicPath: CONTAINER_PREVIEW_PUBLIC_WS_PATH,
    upstreamPath: CONTAINER_PREVIEW_PUBLIC_WS_PATH,
    ticketProtocol: CONTAINER_PREVIEW_TICKET_PROTOCOL,
    assertionHeader: CONTAINER_PREVIEW_ASSERTION_HEADER,
    parseTicket: parseTicketProtocols,
    sign: (signer, ticket, identity) => signer.signContainerPreviewAssertion({
      ...identity,
      targetHash: containerPreviewTargetHash(ticket.url, ticket.viewport),
    }).envelope,
    controlBytes: MAX_CONTROL_BYTES,
    maxFrameBytes: CONTAINER_PREVIEW_MAX_FRAME_BYTES,
    earlyBytes: MAX_EARLY_BYTES,
    earlyMessages: MAX_EARLY_MESSAGES,
    bufferedBytes: MAX_BUFFERED_BYTES,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    capacity: streamCapacity(deps.maxGlobalSessions, DEFAULT_GLOBAL_CAP, 8),
    normalClose: code => code === 1000,
    // Only a locally pinned selfhost preview is eligible for a restart signal.
    restartPinned: ticket => ticket.uid === 3n,
    connecting: JSON.stringify({ type: 'preview.status', status: 'connecting' }),
    openMessage: ticket => JSON.stringify({
      type: 'preview.open',
      protocolVersion: CONTAINER_PREVIEW_PROTOCOL_VERSION,
      url: ticket.url,
      viewport: ticket.viewport,
    } satisfies ContainerPreviewOpenMessage),
    errorType: 'preview.error',
    messages: {
      unavailable: 'preview unavailable',
      timeout: '容器预览连接超时，请重试',
      disconnected: '容器预览已断开，请重试',
      binary: '预览控制通道不接受二进制输入',
      overflow: '预览尚未就绪，请稍后操作',
    },
  })
}

function parseTicketProtocols(raw: string | string[] | undefined): string | null {
  if (typeof raw !== 'string' || raw.length > 256) return null
  const parts = raw.split(',').map((part) => part.trim())
  if (parts.length !== 2 || parts[0] !== CONTAINER_PREVIEW_TICKET_PROTOCOL) return null
  const ticket = parts[1] ?? ''
  return new RegExp(`^[A-Za-z0-9_-]{${CONTAINER_PREVIEW_TICKET_CHARS}}$`).test(ticket)
    ? ticket
    : null
}

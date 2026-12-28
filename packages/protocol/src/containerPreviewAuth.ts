/** Shared assertion payloads. Only the Node adapter can authenticate these values. */
import type { CONTAINER_PREVIEW_PROTOCOL_VERSION } from './containerPreview.js'
import type { LIVE_BROWSER_PROTOCOL_VERSION } from './liveBrowser.js'

export const CONTAINER_PREVIEW_ASSERTION_KIND = 'container_preview_bridge'
export const CONTAINER_PREVIEW_ASSERTION_MAX_TTL_MS = 30_000

export type ContainerPreviewAssertionErrorCode =
  | 'BadShape'
  | 'UnknownKey'
  | 'VerifyFail'
  | 'Expired'

export class ContainerPreviewAssertionError extends Error {
  constructor(
    readonly code: ContainerPreviewAssertionErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'ContainerPreviewAssertionError'
  }
}

export interface ContainerPreviewBridgeAssertionPayload {
  readonly v: typeof CONTAINER_PREVIEW_PROTOCOL_VERSION
  readonly keyId: string
  readonly uid: number
  readonly containerId: number
  /** 128-bit lower-case hex, consumed once by the container gateway. */
  readonly sessionId: string
  /** SHA-256 of canonical URL + canonical viewport serialization. */
  readonly targetHash: string
  readonly issuedAt: number
  readonly expiresAt: number
}

export const LIVE_BROWSER_ASSERTION_KIND = 'live-browser'
export const LIVE_BROWSER_ASSERTION_MAX_TTL_MS = 30_000

export interface LiveBrowserBridgeAssertionPayload {
  readonly v: typeof LIVE_BROWSER_PROTOCOL_VERSION
  readonly keyId: string
  readonly uid: number
  readonly containerId: number
  readonly agentId: string
  /** 128-bit lower-case hex, consumed once by the container gateway. */
  readonly sessionId: string
  readonly issuedAt: number
  readonly expiresAt: number
}

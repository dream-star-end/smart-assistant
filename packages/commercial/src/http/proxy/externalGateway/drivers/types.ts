/**
 * Shared types for external Developer API gateway upstream drivers.
 */

import type { ModelEngine } from '../../../../billing/modelCatalog.js'
import type { Logger } from '../../../../logging/logger.js'
import type {
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamEvent,
  ExternalProtocol,
} from '../../canonicalIr/index.js'

export interface DriverExecutionContext {
  requestId: string
  userId: bigint
  apiKeyId: bigint | null
  canonicalModel: string
  publicModel: string
  upstreamModel: string
  providerId: string | null
  engine: ModelEngine
  inboundProtocol: ExternalProtocol
  canonicalRequest: CanonicalRequest
  rawBody: Record<string, unknown>
  stream: boolean
  signal?: AbortSignal
  logger?: Logger
}

export type DriverResult =
  | {
      ok: true
      mode: 'canonical_stream'
      events: AsyncIterable<CanonicalStreamEvent>
      accountId: bigint | null
      upstreamProtocol: ExternalProtocol
      cleanup?: () => Promise<void> | void
    }
  | {
      ok: true
      mode: 'canonical_response'
      response: CanonicalResponse
      accountId: bigint | null
      upstreamProtocol: ExternalProtocol
      cleanup?: () => Promise<void> | void
    }
  | {
      ok: false
      status: number
      code: string
      message: string
      accountId?: bigint | null
      retryAfterSec?: number
    }

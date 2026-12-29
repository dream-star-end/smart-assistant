/** Browser adapter primitives shared by the admitted studio routes. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AuthedUser } from '../auth/requestIdentity.js'
import type { CutoverInFlightTracker } from '../logging/cutoverInFlight.js'
import { HttpError } from '../transport/requestBody.js'
import type { StudioHttpDeps } from './studioCapabilities.js'

export interface StudioRequest {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  path: string
  method: string
  studio: StudioHttpDeps
  tracker: CutoverInFlightTracker
  user: AuthedUser
}

export const notFound = () => new HttpError(404, 'NOT_FOUND', 'not found')
export const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

export function bodyRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new HttpError(400, 'BAD_REQUEST', 'expected a JSON object')
  return value as Record<string, unknown>
}

export function isHttpDisconnected(req: IncomingMessage, res: ServerResponse): boolean {
  return (
    res.destroyed ||
    res.writableEnded ||
    res.closed ||
    Boolean(res.socket?.destroyed) ||
    Boolean(req.destroyed && !req.complete)
  )
}

/** Request primitives shared by the admitted studio routes. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AuthedUser } from '../auth/requestIdentity.js'
import type { CutoverInFlightTracker } from '../logging/cutoverInFlight.js'
import { HttpError } from '../transport/requestBody.js'
import type { MusicQuery } from './providers/types.js'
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

/** Music search query from the URL (OCV5-591 M1); bad numbers are refused, not ignored. */
export function parseMusicQuery(params: URLSearchParams): MusicQuery {
  const n = (k: string, lo: number, hi: number) => {
    const v = params.get(k)
    if (v === null || v === '') return undefined
    const x = Number(v)
    if (!Number.isFinite(x) || x < lo || x > hi)
      throw new HttpError(400, 'BAD_REQUEST', `${k} must be ${lo}..${hi}`)
    return x
  }
  const list = (k: string) => {
    const v = params.get(k)
    return v
      ? v
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s && s.length <= 20)
          .slice(0, 12)
      : undefined
  }
  const origin = params.get('origin') || undefined
  if (origin !== undefined && origin !== 'user-upload' && origin !== 'user-generated')
    throw new HttpError(400, 'BAD_REQUEST', 'invalid music origin')
  const vocals = params.get('vocals')
  const text = params.get('text')?.slice(0, 100) || undefined
  const moods = list('moods')
  const genres = list('genres')
  const bpmMin = n('bpmMin', 20, 300)
  const bpmMax = n('bpmMax', 20, 300)
  const minSec = n('minSec', 0, 1800)
  const maxSec = n('maxSec', 0, 1800)
  const limit = n('limit', 1, 50)
  const cursor = params.get('cursor')?.slice(0, 32) || undefined
  return {
    ...(origin ? { origin } : {}),
    ...(text ? { text } : {}),
    ...(moods ? { moods } : {}),
    ...(genres ? { genres } : {}),
    ...(bpmMin !== undefined ? { bpmMin } : {}),
    ...(bpmMax !== undefined ? { bpmMax } : {}),
    ...(minSec !== undefined ? { minSec } : {}),
    ...(maxSec !== undefined ? { maxSec } : {}),
    ...(vocals === 'true' || vocals === 'false' ? { vocals: vocals === 'true' } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor ? { cursor } : {}),
  }
}

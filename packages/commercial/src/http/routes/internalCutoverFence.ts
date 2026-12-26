import { timingSafeBufEqual } from '../../crypto/digest.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { CutoverInFlightTracker } from '../../logging/cutoverInFlight.js'

export const CUTOVER_FENCE_PATH = '/internal/v5/cutover-fence'
export const DEFAULT_CUTOVER_FENCE_MAX_TTL_MS = 45_000
export const MIN_CUTOVER_FENCE_TTL_MS = 1_000

export interface CutoverFenceState {
  engaged: boolean
  fencing: boolean
  engagedAt: string | null
  expiresAt: string | null
  expiresAtMs: number | null
  remainingMs: number
  maxTtlMs: number
  reason: string | null
  owner: string | null
  ownerId: string | null
  autoExpired: boolean
}

export interface CutoverFenceEngageOptions {
  ttlMs?: number
  reason?: string
  owner?: string
  ownerId?: string
  force?: boolean
}

export interface CutoverFenceReleaseOptions {
  owner?: string
  ownerId?: string
  force?: boolean
}

export interface CutoverAdmissionFenceOptions {
  maxTtlMs?: number
  now?: () => number
  /**
   * Optional shared L1 `CutoverInFlightTracker` (`defaultCutoverInFlightTracker` in production
   * private-port `deploy/cutoverReadiness.ts`). When bound, engage/release/isBlocked synchronize
   * directly with the live admission tracker and enforce owner conflict protection.
   */
  tracker?: CutoverInFlightTracker
}

/**
 * Bounded-TTL admission fence for commercial cutover pre-drain (P0-3A / OCV5-1185 B4).
 *
 * Production deployments (both blue-green and ordinary `deploy-v5.sh` via
 * `scripts/lib/commercialCutoverIdle.ts`) talk directly to the live private control port
 * (`127.0.0.1:18896` slot A / `127.0.0.1:18897` slot B -> `deploy/cutoverReadiness.ts` ->
 * `defaultCutoverInFlightTracker`). When `tracker` is provided here, this class delegates
 * directly to that same `CutoverInFlightTracker` with owner-scoped lease semantics.
 */
export class CutoverAdmissionFence {
  readonly maxTtlMs: number
  private readonly now: () => number
  private readonly tracker: CutoverInFlightTracker | null
  private engaged = false
  private engagedAtMs: number | null = null
  private expiresAtMs: number | null = null
  private reason: string | null = null
  private owner: string | null = null
  private autoExpired = false

  constructor(options: CutoverAdmissionFenceOptions = {}) {
    const requestedMax = options.maxTtlMs ?? DEFAULT_CUTOVER_FENCE_MAX_TTL_MS
    this.maxTtlMs = Math.max(
      MIN_CUTOVER_FENCE_TTL_MS,
      Math.min(DEFAULT_CUTOVER_FENCE_MAX_TTL_MS, Math.floor(requestedMax)),
    )
    this.now = options.now ?? Date.now
    this.tracker = options.tracker ?? null
  }

  private expireIfElapsed(currentMs: number): void {
    if (this.engaged && this.expiresAtMs !== null && currentMs >= this.expiresAtMs) {
      this.engaged = false
      this.autoExpired = true
    }
  }

  engage(options: CutoverFenceEngageOptions = {}): CutoverFenceState & {
    ok: boolean
    error?: 'FENCE_OWNER_CONFLICT'
  } {
    const currentMs = this.now()
    this.expireIfElapsed(currentMs)
    const requested = options.ttlMs ?? this.maxTtlMs
    const boundedTtl = Math.max(
      MIN_CUTOVER_FENCE_TTL_MS,
      Math.min(this.maxTtlMs, Number.isFinite(requested) ? Math.floor(requested) : this.maxTtlMs),
    )
    const requestedOwner = (options.ownerId ?? options.owner)?.trim() || null
    const force = options.force === true

    if (
      this.engaged &&
      this.owner !== null &&
      !force &&
      (requestedOwner === null || this.owner !== requestedOwner)
    ) {
      return {
        ...this.getState(),
        ok: false,
        error: 'FENCE_OWNER_CONFLICT',
      }
    }

    if (this.tracker) {
      const res = this.tracker.setFencing(true, {
        ownerId: requestedOwner,
        ttlMs: boundedTtl,
        force,
      })
      if (!res.ok) {
        return {
          ...this.getState(),
          ok: false,
          error: 'FENCE_OWNER_CONFLICT',
        }
      }
    }

    this.engaged = true
    this.engagedAtMs = currentMs
    this.expiresAtMs = currentMs + boundedTtl
    this.reason = options.reason?.trim() || 'commercial-cutover-drain'
    this.owner = requestedOwner
    this.autoExpired = false
    return { ...this.getState(), ok: true }
  }

  release(options: CutoverFenceReleaseOptions = {}): CutoverFenceState & {
    ok: boolean
    error?: 'FENCE_OWNER_MISMATCH'
  } {
    const currentMs = this.now()
    this.expireIfElapsed(currentMs)
    const requestedOwner = (options.ownerId ?? options.owner)?.trim() || null
    const force = options.force === true

    if (
      this.engaged &&
      this.owner !== null &&
      !force &&
      requestedOwner !== null &&
      this.owner !== requestedOwner
    ) {
      return {
        ...this.getState(),
        ok: false,
        error: 'FENCE_OWNER_MISMATCH',
      }
    }

    if (this.tracker) {
      const res = this.tracker.setFencing(false, {
        ownerId: requestedOwner ?? this.owner,
        force,
      })
      if (!res.ok) {
        return {
          ...this.getState(),
          ok: false,
          error: 'FENCE_OWNER_MISMATCH',
        }
      }
    }

    this.engaged = false
    this.engagedAtMs = null
    this.expiresAtMs = null
    this.reason = null
    this.owner = null
    this.autoExpired = false
    return { ...this.getState(), ok: true }
  }

  isBlocked(): boolean {
    const currentMs = this.now()
    this.expireIfElapsed(currentMs)
    if (this.tracker) {
      return this.tracker.isFencing()
    }
    return this.engaged
  }

  getState(): CutoverFenceState {
    const currentMs = this.now()
    this.expireIfElapsed(currentMs)
    if (this.tracker) {
      const trackerFence = this.tracker.getFenceState()
      const remainingMs =
        trackerFence.fencing && trackerFence.expiresAtMs !== null
          ? Math.max(0, trackerFence.expiresAtMs - currentMs)
          : 0
      return {
        engaged: trackerFence.fencing,
        fencing: trackerFence.fencing,
        engagedAt: this.engagedAtMs !== null ? new Date(this.engagedAtMs).toISOString() : null,
        expiresAt:
          trackerFence.expiresAtMs !== null
            ? new Date(trackerFence.expiresAtMs).toISOString()
            : null,
        expiresAtMs: trackerFence.expiresAtMs,
        remainingMs,
        maxTtlMs: this.maxTtlMs,
        reason: this.reason,
        owner: trackerFence.ownerId,
        ownerId: trackerFence.ownerId,
        autoExpired: this.autoExpired && !trackerFence.fencing,
      }
    }
    const remainingMs =
      this.engaged && this.expiresAtMs !== null ? Math.max(0, this.expiresAtMs - currentMs) : 0
    return {
      engaged: this.engaged,
      fencing: this.engaged,
      engagedAt: this.engagedAtMs !== null ? new Date(this.engagedAtMs).toISOString() : null,
      expiresAt: this.expiresAtMs !== null ? new Date(this.expiresAtMs).toISOString() : null,
      expiresAtMs: this.expiresAtMs,
      remainingMs,
      maxTtlMs: this.maxTtlMs,
      reason: this.reason,
      owner: this.owner,
      ownerId: this.owner,
      autoExpired: this.autoExpired,
    }
  }
}

export function isLoopbackRemoteAddress(addr: string | undefined): boolean {
  if (!addr) return false
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

function safeTokenMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length || a.length === 0) return false
  return timingSafeBufEqual(a, b)
}

function extractRequestToken(req: IncomingMessage): string {
  const egressSecret = req.headers['x-oc-egress-secret']
  if (typeof egressSecret === 'string' && egressSecret.trim()) {
    return egressSecret.trim()
  }
  const headerToken = req.headers['x-cutover-fence-token']
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim()
  }
  const auth = req.headers.authorization
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim()
  }
  return ''
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.statusCode = statusCode
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(payload)
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > 16 * 1024) {
      throw new Error('Request body too large')
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON body must be an object')
  }
  return parsed as Record<string, unknown>
}

export interface InternalCutoverFenceHandlerOptions {
  fence: CutoverAdmissionFence
  token: string
  allowNonLoopback?: boolean
}

export function createInternalCutoverFenceHandler(options: InternalCutoverFenceHandlerOptions) {
  const expectedToken = options.token.trim()
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const urlPath = (req.url ?? '').split('?')[0]
    if (urlPath !== CUTOVER_FENCE_PATH) {
      return false
    }

    if (!options.allowNonLoopback && !isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
      sendJson(res, 403, { error: 'forbidden_non_loopback' })
      return true
    }

    const providedToken = extractRequestToken(req)
    if (!expectedToken || !safeTokenMatch(providedToken, expectedToken)) {
      sendJson(res, 401, { error: 'unauthorized' })
      return true
    }

    const method = (req.method ?? 'GET').toUpperCase()
    if (method === 'GET') {
      sendJson(res, 200, options.fence.getState())
      return true
    }

    if (method === 'DELETE') {
      const released = options.fence.release()
      sendJson(res, released.ok ? 200 : 409, released)
      return true
    }

    if (method === 'POST') {
      let body: Record<string, unknown>
      try {
        body = await readJsonBody(req)
      } catch (err) {
        sendJson(res, 400, {
          error: 'invalid_json',
          message: err instanceof Error ? err.message : String(err),
        })
        return true
      }

      const ownerId =
        typeof body.ownerId === 'string'
          ? body.ownerId
          : typeof body.owner === 'string'
            ? body.owner
            : undefined
      const force = body.force === true

      if (typeof body.enabled === 'boolean') {
        if (!body.enabled) {
          const released = options.fence.release({ ownerId, force })
          sendJson(res, released.ok ? 200 : 409, released)
          return true
        }
        const engaged = options.fence.engage({
          ttlMs: typeof body.ttlMs === 'number' ? body.ttlMs : undefined,
          reason: typeof body.reason === 'string' ? body.reason : undefined,
          ownerId,
          force,
        })
        sendJson(res, engaged.ok ? 200 : 409, engaged)
        return true
      }

      const action = typeof body.action === 'string' ? body.action.trim() : 'engage'
      if (action === 'release') {
        const released = options.fence.release({ ownerId, force })
        sendJson(res, released.ok ? 200 : 409, released)
        return true
      }
      if (action !== 'engage') {
        sendJson(res, 400, { error: 'invalid_action', allowed: ['engage', 'release'] })
        return true
      }

      const state = options.fence.engage({
        ttlMs: typeof body.ttlMs === 'number' ? body.ttlMs : undefined,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
        ownerId,
        force,
      })
      sendJson(res, state.ok ? 200 : 409, state)
      return true
    }

    sendJson(res, 405, { error: 'method_not_allowed' })
    return true
  }
}

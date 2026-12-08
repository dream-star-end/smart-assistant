/**
 * V5 Selfhost inbound selfheal webhook receiver (OCV5-1148).
 *
 * Mounts the four signed routes previously hosted on v3 gateway (18789) onto V5
 * Selfhost (reachable via frontdoor 127.0.0.1:18790):
 *   - POST /api/webhooks/v5-selfheal
 *   - POST /api/webhooks/v5-selfheal-cancel
 *   - POST /api/webhooks/v5-selfheal-release
 *   - POST /api/webhooks/v5-selfheal-fuse-clear
 *
 * Layered trust chain (fail-closed):
 *   1. Loopback remoteAddress (127.0.0.0/8, ::1, ::ffff:127.0.0.0/8) -> 403
 *   2. Raw body size cap (default 8 KiB) -> 413
 *   3. Schema-validated JSON body -> 400
 *   4. Timestamp within +-120s -> 401
 *   5. Route-bound HMAC-SHA256 (`METHOD.path.ts.nonce.repairId.bodySha256`) -> 401
 *   6. Atomic nonce replay check (PG `selfheal_webhook_nonces`, AFTER HMAC) -> 401
 */

import { createHash } from 'node:crypto'
import { timingSafeHexEqual } from '../crypto/digest.js'
import { query } from '../db/queries.js'
import { rootLogger } from '../logging/logger.js'
import { selfhealWebhookHmac, selfhealWebhookMaxBodyBytes } from './config.js'

const log = rootLogger.child({ subsys: 'selfheal', module: 'webhookReceiver' })

export const SELFHEAL_WEBHOOK_PATH = '/api/webhooks/v5-selfheal'
export const SELFHEAL_CANCEL_WEBHOOK_PATH = '/api/webhooks/v5-selfheal-cancel'
export const SELFHEAL_RELEASE_WEBHOOK_PATH = '/api/webhooks/v5-selfheal-release'
export const SELFHEAL_FUSE_CLEAR_WEBHOOK_PATH = '/api/webhooks/v5-selfheal-fuse-clear'

const SELFHEAL_WEBHOOK_PATHS = new Set<string>([
  SELFHEAL_WEBHOOK_PATH,
  SELFHEAL_CANCEL_WEBHOOK_PATH,
  SELFHEAL_RELEASE_WEBHOOK_PATH,
  SELFHEAL_FUSE_CLEAR_WEBHOOK_PATH,
])

const DEFAULT_TS_TOLERANCE_MS = 120_000
const DEFAULT_NONCE_TTL_MS = 10 * 60_000
const MAX_TRACKED_DISPATCHES = 1024
const SELFHEAL_ID_RE = /^[a-zA-Z0-9_.:-]{1,128}$/
const HEX40_RE = /^[0-9a-f]{40}$/
const HEX64_RE = /^[0-9a-f]{64}$/

export interface SelfhealReceiverConfig {
  hmacSecret: string
  maxBodyBytes: number
  tsToleranceMs: number
  nonceTtlMs: number
}

export interface SelfhealWebhookInput {
  remoteAddress: string | undefined
  method: string | undefined
  path: string | undefined
  ts: string | undefined
  nonce: string | undefined
  sig: string | undefined
  rawBody: Buffer
}

export interface ReceiverResult {
  status: 200 | 202 | 400 | 401 | 403 | 405 | 409 | 413 | 423 | 503
  body: Record<string, unknown>
}

export interface DispatchBody {
  repairId: string
  incidentId: string
  attempt: number
}

export interface CancelCommandBody {
  repairId: string
  incidentId: string
  releaseRequestId?: string
}

export interface ReleaseWebhookBody {
  repairId: string
  incidentId: string
  releaseRequestId: string
  approvedSha: string
  baseSha: string | null
  deployPlanHash: string
  manifestHash: string
}

export interface FuseClearBody {
  repairId: 'fuse'
  reason: string
  clearedBy: string
  expectedReleaseRequestId: string
}

export interface SelfhealWebhookDeps {
  getConfig?: () => SelfhealReceiverConfig | null
  recordNonceIfFresh?: (nonce: string, now: number) => Promise<boolean>
  purgeExpiredNonces?: (ttlMs: number, now: number) => Promise<void>
  onDispatch?: (
    body: DispatchBody,
    payloadHash: string,
  ) => Promise<{ outcome: 'inserted' | 'duplicate' | 'conflict' }>
  onCancel?: (body: CancelCommandBody) => Promise<ReceiverResult>
  onRelease?: (body: ReleaseWebhookBody) => Promise<ReceiverResult>
  onFuseClear?: (body: FuseClearBody, now: number) => Promise<ReceiverResult>
  now?: () => number
}

/** True when pathname is one of the 4 V5 selfheal inbound webhook routes. */
export function isSelfhealWebhookPath(pathname: string): boolean {
  return SELFHEAL_WEBHOOK_PATHS.has(pathname)
}

/**
 * Read receiver config from selfheal/config.ts (or explicit env map for tests).
 * Returns null when `OC_SELFHEAL_WEBHOOK_HMAC` is unset.
 */
export function getSelfhealReceiverConfig(
  env?: Record<string, string | undefined>,
): SelfhealReceiverConfig | null {
  if (env) {
    const hmacSecret = env.OC_SELFHEAL_WEBHOOK_HMAC?.trim()
    if (!hmacSecret) return null
    const rawMax = Number(env.OC_SELFHEAL_MAX_BODY_BYTES)
    const maxBodyBytes = Number.isFinite(rawMax) && rawMax >= 1024 ? Math.trunc(rawMax) : 8 * 1024
    return {
      hmacSecret,
      maxBodyBytes,
      tsToleranceMs: DEFAULT_TS_TOLERANCE_MS,
      nonceTtlMs: DEFAULT_NONCE_TTL_MS,
    }
  }
  const hmacSecret = selfhealWebhookHmac()
  if (!hmacSecret) return null
  return {
    hmacSecret,
    maxBodyBytes: selfhealWebhookMaxBodyBytes(),
    tsToleranceMs: DEFAULT_TS_TOLERANCE_MS,
    nonceTtlMs: DEFAULT_NONCE_TTL_MS,
  }
}

/** True for 127.0.0.0/8, ::1, and IPv4-mapped loopback (::ffff:127.0.0.0/8). */
export function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false
  const trimmed = addr.trim()
  if (trimmed === '::1' || trimmed === '::ffff:127.0.0.1') return true
  const v4 = trimmed.startsWith('::ffff:') ? trimmed.slice('::ffff:'.length) : trimmed
  return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){2}$/.test(v4)
}

/** Canonical route-bound HMAC signed string (`METHOD.path.ts.nonce.repairId.bodySha256`). */
export function selfhealSignedString(input: {
  method: string
  path: string
  ts: string
  nonce: string
  repairId: string
  bodySha256: string
}): string {
  return `${input.method.toUpperCase()}.${input.path}.${input.ts}.${input.nonce}.${input.repairId}.${input.bodySha256}`
}

/** Compute sha256 hex digest of raw body bytes. */
export function bodyPayloadHash(rawBody: Buffer): string {
  return createHash('sha256').update(rawBody).digest('hex')
}

/** RFC 2104 HMAC-SHA256 hex using SHA-256 primitive. */
function hmacSha256Hex(secret: string, message: string): string {
  const blockSize = 64
  let key = Buffer.from(secret, 'utf8')
  if (key.length > blockSize) {
    key = createHash('sha256').update(key).digest()
  }
  const padded = Buffer.alloc(blockSize)
  key.copy(padded)
  const ipad = Buffer.alloc(blockSize)
  const opad = Buffer.alloc(blockSize)
  for (let i = 0; i < blockSize; i++) {
    ipad[i] = padded[i]! ^ 0x36
    opad[i] = padded[i]! ^ 0x5c
  }
  const inner = createHash('sha256').update(ipad).update(message, 'utf8').digest()
  return createHash('sha256').update(opad).update(inner).digest('hex')
}

async function defaultRecordNonceIfFresh(nonce: string): Promise<boolean> {
  try {
    const res = await query(
      'INSERT INTO selfheal_webhook_nonces (nonce) VALUES ($1) ON CONFLICT (nonce) DO NOTHING',
      [nonce],
    )
    return (res.rowCount ?? 0) > 0
  } catch (err) {
    log.warn('selfheal_webhook_nonce_persist_failed', {
      err: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

async function defaultPurgeExpiredNonces(ttlMs: number): Promise<void> {
  try {
    await query(
      `DELETE FROM selfheal_webhook_nonces WHERE seen_at < NOW() - ($1::bigint * INTERVAL '1 millisecond')`,
      [Math.max(60_000, ttlMs)],
    )
  } catch (err) {
    log.warn('selfheal_webhook_nonce_purge_failed', {
      err: err instanceof Error ? err.message : String(err),
    })
  }
}

function parseJsonObject(raw: Buffer): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw.toString('utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

/** Parse `{ repairId, incidentId, attempt }` for dispatch webhook. */
export function parseDispatchBody(raw: Buffer): DispatchBody | null {
  const p = parseJsonObject(raw)
  if (!p) return null
  if (typeof p.repairId !== 'string' || !SELFHEAL_ID_RE.test(p.repairId)) return null
  if (typeof p.incidentId !== 'string' || !SELFHEAL_ID_RE.test(p.incidentId)) return null
  if (typeof p.attempt !== 'number' || !Number.isFinite(p.attempt) || p.attempt < 0) return null
  return { repairId: p.repairId, incidentId: p.incidentId, attempt: Math.floor(p.attempt) }
}

/** Parse `{ repairId, incidentId?, releaseRequestId? }` for cancel webhook. */
export function parseSelfhealIdBody(
  raw: Buffer,
  opts: { requireIncidentId?: boolean } = {},
): { repairId: string; incidentId?: string; releaseRequestId?: string } | null {
  const p = parseJsonObject(raw)
  if (!p) return null
  if (typeof p.repairId !== 'string' || !SELFHEAL_ID_RE.test(p.repairId)) return null
  if (p.releaseRequestId !== undefined) {
    if (typeof p.releaseRequestId !== 'string' || !SELFHEAL_ID_RE.test(p.releaseRequestId)) {
      return null
    }
  }
  if (opts.requireIncidentId || p.incidentId !== undefined) {
    if (typeof p.incidentId !== 'string' || !SELFHEAL_ID_RE.test(p.incidentId)) return null
  }
  return {
    repairId: p.repairId,
    ...(typeof p.incidentId === 'string' ? { incidentId: p.incidentId } : {}),
    ...(typeof p.releaseRequestId === 'string' ? { releaseRequestId: p.releaseRequestId } : {}),
  }
}

/** Parse `{ repairId, incidentId, releaseRequestId, approvedSha, baseSha, deployPlanHash, manifestHash }`. */
export function parseReleaseBody(raw: Buffer): ReleaseWebhookBody | null {
  const p = parseJsonObject(raw)
  if (!p) return null
  if (typeof p.repairId !== 'string' || !SELFHEAL_ID_RE.test(p.repairId)) return null
  if (typeof p.incidentId !== 'string' || !SELFHEAL_ID_RE.test(p.incidentId)) return null
  if (typeof p.releaseRequestId !== 'string' || !SELFHEAL_ID_RE.test(p.releaseRequestId))
    return null
  if (typeof p.approvedSha !== 'string' || !HEX40_RE.test(p.approvedSha)) return null
  let baseSha: string | null = null
  if (p.baseSha !== null && p.baseSha !== undefined) {
    if (typeof p.baseSha !== 'string' || !HEX40_RE.test(p.baseSha)) return null
    baseSha = p.baseSha
  }
  if (typeof p.deployPlanHash !== 'string' || !HEX64_RE.test(p.deployPlanHash)) return null
  if (typeof p.manifestHash !== 'string' || !HEX64_RE.test(p.manifestHash)) return null
  return {
    repairId: p.repairId,
    incidentId: p.incidentId,
    releaseRequestId: p.releaseRequestId,
    approvedSha: p.approvedSha,
    baseSha,
    deployPlanHash: p.deployPlanHash,
    manifestHash: p.manifestHash,
  }
}

/** Parse `{ repairId: "fuse", reason, clearedBy, expectedReleaseRequestId }`. */
export function parseFuseClearBody(raw: Buffer): FuseClearBody | null {
  const p = parseJsonObject(raw)
  if (!p || p.repairId !== 'fuse') return null
  if (typeof p.reason !== 'string' || p.reason.length === 0 || p.reason.length > 500) return null
  if (typeof p.clearedBy !== 'string' || p.clearedBy.length === 0 || p.clearedBy.length > 200) {
    return null
  }
  if (
    typeof p.expectedReleaseRequestId !== 'string' ||
    !SELFHEAL_ID_RE.test(p.expectedReleaseRequestId)
  ) {
    return null
  }
  return {
    repairId: 'fuse',
    reason: p.reason,
    clearedBy: p.clearedBy,
    expectedReleaseRequestId: p.expectedReleaseRequestId,
  }
}

export type VerifyResult = { ok: true } | { ok: false; status: 401 | 403 | 413; error: string }

/**
 * Shared trust chain: loopback -> body cap -> ts window -> route-bound HMAC -> atomic nonce.
 */
export async function verifySelfhealSignedRequest(
  input: SelfhealWebhookInput & { repairId: string },
  cfg: SelfhealReceiverConfig,
  deps: Pick<SelfhealWebhookDeps, 'recordNonceIfFresh' | 'purgeExpiredNonces'> = {},
  now = Date.now(),
): Promise<VerifyResult> {
  if (!isLoopbackAddress(input.remoteAddress)) {
    log.warn('selfheal_webhook_non_loopback_rejected', { remoteAddress: input.remoteAddress })
    return { ok: false, status: 403, error: 'forbidden' }
  }
  if (input.rawBody.length > cfg.maxBodyBytes) {
    return { ok: false, status: 413, error: 'payload too large' }
  }
  if (!input.method || !input.path || !input.path.startsWith('/')) {
    return { ok: false, status: 401, error: 'missing method or path' }
  }
  const ts = Number(input.ts)
  if (!input.ts || !Number.isFinite(ts) || Math.abs(now - ts) > cfg.tsToleranceMs) {
    return { ok: false, status: 401, error: 'stale or missing timestamp' }
  }
  if (!input.nonce || input.nonce.length > 128 || !input.sig || !HEX64_RE.test(input.sig)) {
    return { ok: false, status: 401, error: 'missing or invalid signature headers' }
  }
  const signed = selfhealSignedString({
    method: input.method,
    path: input.path,
    ts: input.ts,
    nonce: input.nonce,
    repairId: input.repairId,
    bodySha256: bodyPayloadHash(input.rawBody),
  })
  const expected = hmacSha256Hex(cfg.hmacSecret, signed)
  if (!timingSafeHexEqual(expected, input.sig)) {
    log.warn('selfheal_webhook_bad_signature', { repairId: input.repairId, path: input.path })
    return { ok: false, status: 401, error: 'invalid signature' }
  }
  const recordNonce = deps.recordNonceIfFresh ?? defaultRecordNonceIfFresh
  const fresh = await recordNonce(input.nonce, now)
  if (!fresh) {
    log.warn('selfheal_webhook_replayed_nonce', { repairId: input.repairId, path: input.path })
    return { ok: false, status: 401, error: 'replayed nonce' }
  }
  const purge = deps.purgeExpiredNonces ?? ((ttl) => defaultPurgeExpiredNonces(ttl))
  void purge(cfg.nonceTtlMs, now).catch((err) => {
    log.warn('selfheal_webhook_nonce_purge_err', {
      err: err instanceof Error ? err.message : String(err),
    })
  })
  return { ok: true }
}

const defaultDispatchRecords = new Map<string, { payloadHash: string; cancelled: boolean }>()

function recordDefaultDispatch(
  repairId: string,
  payloadHash: string,
): 'inserted' | 'duplicate' | 'conflict' {
  const existing = defaultDispatchRecords.get(repairId)
  if (existing) {
    return existing.payloadHash === payloadHash ? 'duplicate' : 'conflict'
  }
  if (defaultDispatchRecords.size >= MAX_TRACKED_DISPATCHES) {
    const oldest = defaultDispatchRecords.keys().next().value
    if (oldest !== undefined) defaultDispatchRecords.delete(oldest)
  }
  defaultDispatchRecords.set(repairId, { payloadHash, cancelled: false })
  return 'inserted'
}

function gatePreParse(
  input: SelfhealWebhookInput,
  cfg: SelfhealReceiverConfig,
): ReceiverResult | null {
  if (input.method !== 'POST') {
    return { status: 405, body: { error: 'method not allowed' } }
  }
  if (!isLoopbackAddress(input.remoteAddress)) {
    return { status: 403, body: { error: 'forbidden' } }
  }
  if (input.rawBody.length > cfg.maxBodyBytes) {
    return { status: 413, body: { error: 'payload too large' } }
  }
  return null
}

export async function receiveSelfhealDispatch(
  input: SelfhealWebhookInput,
  cfg: SelfhealReceiverConfig,
  deps: SelfhealWebhookDeps = {},
): Promise<ReceiverResult> {
  const pre = gatePreParse(input, cfg)
  if (pre) return pre
  const body = parseDispatchBody(input.rawBody)
  if (!body) return { status: 400, body: { error: 'invalid dispatch body' } }
  const verified = await verifySelfhealSignedRequest(
    { ...input, repairId: body.repairId },
    cfg,
    deps,
    deps.now?.() ?? Date.now(),
  )
  if (!verified.ok) return { status: verified.status, body: { error: verified.error } }
  const payloadHash = bodyPayloadHash(input.rawBody)
  const outcome = deps.onDispatch
    ? (await deps.onDispatch(body, payloadHash)).outcome
    : recordDefaultDispatch(body.repairId, payloadHash)
  if (outcome === 'conflict') {
    log.warn('selfheal_webhook_dispatch_conflict', { repairId: body.repairId })
    return { status: 409, body: { error: 'repair_id conflict' } }
  }
  log.info('selfheal_webhook_dispatch_accepted', {
    repairId: body.repairId,
    incidentId: body.incidentId,
    attempt: body.attempt,
    deduped: outcome === 'duplicate',
  })
  return {
    status: 202,
    body: { ok: true, repairId: body.repairId, deduped: outcome === 'duplicate' },
  }
}

export async function receiveSelfhealCancel(
  input: SelfhealWebhookInput,
  cfg: SelfhealReceiverConfig,
  deps: SelfhealWebhookDeps = {},
): Promise<ReceiverResult> {
  const pre = gatePreParse(input, cfg)
  if (pre) return pre
  const parsed = parseSelfhealIdBody(input.rawBody, { requireIncidentId: true })
  if (!parsed || !parsed.incidentId) return { status: 400, body: { error: 'invalid body' } }
  const verified = await verifySelfhealSignedRequest(
    { ...input, repairId: parsed.repairId },
    cfg,
    deps,
    deps.now?.() ?? Date.now(),
  )
  if (!verified.ok) return { status: verified.status, body: { error: verified.error } }
  const cmd: CancelCommandBody = {
    repairId: parsed.repairId,
    incidentId: parsed.incidentId,
    ...(parsed.releaseRequestId ? { releaseRequestId: parsed.releaseRequestId } : {}),
  }
  if (deps.onCancel) return deps.onCancel(cmd)
  const tracked = defaultDispatchRecords.get(cmd.repairId)
  if (tracked) tracked.cancelled = true
  log.info('selfheal_webhook_cancel_accepted', {
    repairId: cmd.repairId,
    incidentId: cmd.incidentId,
    releaseRequestId: cmd.releaseRequestId,
  })
  return {
    status: 200,
    body: {
      ok: true,
      repairId: cmd.repairId,
      terminated: true,
      accepted: true,
      status: 'cancelled',
      ...(cmd.releaseRequestId
        ? { releaseCancel: 'not_found', releaseRequestId: cmd.releaseRequestId }
        : {}),
    },
  }
}

export async function receiveSelfhealRelease(
  input: SelfhealWebhookInput,
  cfg: SelfhealReceiverConfig,
  deps: SelfhealWebhookDeps = {},
): Promise<ReceiverResult> {
  const pre = gatePreParse(input, cfg)
  if (pre) return pre
  const body = parseReleaseBody(input.rawBody)
  if (!body) return { status: 400, body: { error: 'invalid release body' } }
  const verified = await verifySelfhealSignedRequest(
    { ...input, repairId: body.repairId },
    cfg,
    deps,
    deps.now?.() ?? Date.now(),
  )
  if (!verified.ok) return { status: verified.status, body: { error: verified.error } }
  if (deps.onRelease) return deps.onRelease(body)
  log.warn('selfheal_webhook_release_authority_absent', {
    repairId: body.repairId,
    releaseRequestId: body.releaseRequestId,
  })
  return { status: 409, body: { ok: false, error: 'authority_mismatch' } }
}

export async function receiveSelfhealFuseClear(
  input: SelfhealWebhookInput,
  cfg: SelfhealReceiverConfig,
  deps: SelfhealWebhookDeps = {},
): Promise<ReceiverResult> {
  const pre = gatePreParse(input, cfg)
  if (pre) return pre
  const body = parseFuseClearBody(input.rawBody)
  if (!body) return { status: 400, body: { error: 'invalid fuse-clear body' } }
  const now = deps.now?.() ?? Date.now()
  const verified = await verifySelfhealSignedRequest(
    { ...input, repairId: body.repairId },
    cfg,
    deps,
    now,
  )
  if (!verified.ok) return { status: verified.status, body: { error: verified.error } }
  if (deps.onFuseClear) return deps.onFuseClear(body, now)
  log.warn('selfheal_webhook_fuse_clear_accepted', {
    clearedBy: body.clearedBy,
    expectedReleaseRequestId: body.expectedReleaseRequestId,
  })
  return {
    status: 200,
    body: {
      ok: true,
      cleared: true,
      releaseRequestId: body.expectedReleaseRequestId,
      outcome: 'cleared',
    },
  }
}

/**
 * Unified dispatcher for the 4 `/api/webhooks/v5-selfheal*` routes.
 * Handles config check, loopback gate, body cap, HMAC verification and nonce check.
 */
export async function dispatchSelfhealWebhook(
  input: SelfhealWebhookInput,
  deps: SelfhealWebhookDeps = {},
): Promise<ReceiverResult> {
  if (input.method !== 'POST') {
    return { status: 405, body: { error: 'method not allowed' } }
  }
  if (!isLoopbackAddress(input.remoteAddress)) {
    log.warn('selfheal_webhook_non_loopback_rejected', { remoteAddress: input.remoteAddress })
    return { status: 403, body: { error: 'forbidden' } }
  }
  const cfg = (deps.getConfig ?? (() => getSelfhealReceiverConfig()))()
  if (!cfg) {
    return { status: 503, body: { error: 'selfheal receiver not configured' } }
  }
  switch (input.path) {
    case SELFHEAL_WEBHOOK_PATH:
      return receiveSelfhealDispatch(input, cfg, deps)
    case SELFHEAL_CANCEL_WEBHOOK_PATH:
      return receiveSelfhealCancel(input, cfg, deps)
    case SELFHEAL_RELEASE_WEBHOOK_PATH:
      return receiveSelfhealRelease(input, cfg, deps)
    case SELFHEAL_FUSE_CLEAR_WEBHOOK_PATH:
      return receiveSelfhealFuseClear(input, cfg, deps)
    default:
      return { status: 400, body: { error: 'unknown selfheal webhook path' } }
  }
}

export function _resetSelfhealWebhookStateForTest(): void {
  defaultDispatchRecords.clear()
}

/**
 * Short-lived opaque Antigravity relay routes (OCV5-415 P2).
 * A token is bound to container + user + requestId + canonical model + the
 * gemini OAuth account picked for the turn. No credential is stored here.
 *
 * Hosted turns mint on master and are consumed on egress, so production MUST
 * configure the shared KV (Redis); tests keep the in-memory map.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { Pool } from 'pg'
import type { AntigravityRouteAuthority } from './billingContracts.js'

import {
  resolveCanonicalModelFamily,
  ANTIGRAVITY_ENGINE_MODEL_IDS,
  ANTIGRAVITY_RELAY_PREFIX,
  isAntigravityEngineModel,
  isAntigravitySwarmMemberModel,
} from '@openclaude/protocol'

export { ANTIGRAVITY_RELAY_PREFIX }
/**
 * Idle window: each call that finds less than half of it left renews it, so a
 * long turn keeps its route (OCV5-556: an 82-minute turn outlived a fixed
 * 60-minute route). The bridge expires the route when the turn ends.
 */
export const ANTIGRAVITY_RELAY_TTL_MS = 60 * 60 * 1000
/** Legacy/unowned routes retain the original ceiling; also the index/tombstone TTL. */
export const ANTIGRAVITY_RELAY_MAX_LIFETIME_MS = 6 * 60 * 60 * 1000

const TOKEN_RE = /^[0-9a-f]{64}$/
const REQUEST_ID_RE = /^[0-9a-f]{32}$/
const KV_PREFIX = 'oc:v5:antigravity-relay:'
/** requestKey value once the turn ended; a racing renewal sees it and backs out. */
const EXPIRED_MARK = 'expired'

/** Optional admission-frozen pricing (incl. composed agent multiplier) for delegate relay budget checks (OCV5-897 B2). */
export interface AntigravityRelayPricingOverride {
  readonly modelId: string
  readonly displayName: string
  readonly inputPerMtok: string
  readonly outputPerMtok: string
  readonly cacheReadPerMtok: string
  readonly cacheWritePerMtok: string
  readonly multiplier: string
}

const PRICING_INT_RE = /^\d+$/
const PRICING_MUL_RE = /^\d+(?:\.\d{1,3})?$/

function parsePricingOverride(
  raw: unknown,
  expectedModelId: string,
): AntigravityRelayPricingOverride | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const p = raw as Record<string, unknown>
  if (
    p.modelId !== expectedModelId ||
    typeof p.displayName !== 'string' ||
    typeof p.inputPerMtok !== 'string' ||
    !PRICING_INT_RE.test(p.inputPerMtok) ||
    typeof p.outputPerMtok !== 'string' ||
    !PRICING_INT_RE.test(p.outputPerMtok) ||
    typeof p.cacheReadPerMtok !== 'string' ||
    !PRICING_INT_RE.test(p.cacheReadPerMtok) ||
    typeof p.cacheWritePerMtok !== 'string' ||
    !PRICING_INT_RE.test(p.cacheWritePerMtok) ||
    typeof p.multiplier !== 'string' ||
    !PRICING_MUL_RE.test(p.multiplier)
  ) {
    return null
  }
  return {
    modelId: expectedModelId,
    displayName: p.displayName,
    inputPerMtok: p.inputPerMtok,
    outputPerMtok: p.outputPerMtok,
    cacheReadPerMtok: p.cacheReadPerMtok,
    cacheWritePerMtok: p.cacheWritePerMtok,
    multiplier: p.multiplier,
  }
}

export type AntigravityRelayRoute = {
  token: string
  containerId: number
  userId: bigint
  requestId: string
  modelId: string
  /** Optional extra canonical Antigravity model ids permitted for local native swarm members (OCV5-879). */
  allowedModelIds?: readonly string[]
  /** Optional frozen pricing (incl. agent multiplier) so relay budget cutoff matches settlement (OCV5-897 B2). */
  pricingOverride?: AntigravityRelayPricingOverride
  accountId: bigint
  /** Spendable credits at admission; the relay stops new generate calls past it. */
  budgetCredits: bigint
  expiresAt: number
  /** Renewal ceiling; rows minted before renewal existed carry expiresAt here. */
  maxExpiresAt: number
}

const MAX_SWARM_ALLOWED_MODELS = 32

function normalizeAllowedModelIds(
  primaryModelId: string,
  raw: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!raw || raw.length === 0) return undefined
  if (raw.length > MAX_SWARM_ALLOWED_MODELS) {
    throw new Error('antigravity relay allowedModelIds exceeds limit')
  }
  const set = new Set<string>([primaryModelId])
  for (const id of raw) {
    if (typeof id !== 'string') {
      throw new Error('antigravity relay allowedModelIds contains non-allowlisted model')
    }
    if (id === primaryModelId) {
      set.add(id)
      continue
    }
    if (!isAntigravitySwarmMemberModel(id)) {
      throw new Error('antigravity relay allowedModelIds contains non-allowlisted model')
    }
    set.add(id)
  }
  if (set.size <= 1) return undefined
  return [...set].sort()
}

/**
 * Compute the server-authorized canonical Antigravity model allowlist for a local
 * native swarm turn (OCV5-879). Fail-closed: requires authoritative user auth,
 * active local Antigravity catalog verification, and pricing; missing any
 * evidence falls back to primary-only (`undefined`). Also excludes composite
 * orchestrator models as extra members to prevent shared-worker attribution ambiguity.
 */
export function resolveLocalSwarmAllowedAntigravityModels(args: {
  primaryModelId: string
  swarmAllowCrossFamily?: boolean
  isAllowedForUser?: ((modelId: string) => boolean) | null
  isCatalogRoutableLocal?: ((modelId: string) => boolean) | null
  hasPricing?: ((modelId: string) => boolean) | null
}): readonly string[] | undefined {
  if (!isAntigravityEngineModel(args.primaryModelId)) return undefined
  if (!args.isAllowedForUser || !args.isCatalogRoutableLocal || !args.hasPricing) return undefined
  const family = resolveCanonicalModelFamily(args.primaryModelId)
  const out = new Set<string>([args.primaryModelId])
  for (const candidate of ANTIGRAVITY_ENGINE_MODEL_IDS) {
    if (candidate === args.primaryModelId) continue
    if (args.swarmAllowCrossFamily !== true && resolveCanonicalModelFamily(candidate) !== family) continue
    if (!isAntigravitySwarmMemberModel(candidate)) continue
    if (!args.isCatalogRoutableLocal(candidate)) continue
    if (!args.hasPricing(candidate)) continue
    if (!args.isAllowedForUser(candidate)) continue
    out.add(candidate)
  }
  return out.size > 1 ? [...out].sort() : undefined
}

export type AntigravityRelayKv = {
  get(key: string): Promise<string | null>
  set(key: string, value: string, ttlSec: number): Promise<void>
  del(key: string): Promise<void>
  renew?(args: { row: AntigravityRelayRoute; now: number; active: boolean }): Promise<string | null>
}

const routes = new Map<string, AntigravityRelayRoute>()
let kv: AntigravityRelayKv | null = null
let authority: ((row: AntigravityRelayRoute) => Promise<AntigravityRouteAuthority>) | null = null

export function configureAntigravityRelayAuthority(check: typeof authority): void {
  authority = check
}

export function configureAntigravityRelayKv(next: AntigravityRelayKv | null): void {
  kv = next
}

function tokenKey(token: string): string {
  return `${KV_PREFIX}${createHash('sha256').update(token, 'utf8').digest('hex')}`
}

/** requestId → token key, so whichever bridge sees the terminal frame can expire the route. */
function requestKey(requestId: string): string {
  return `${KV_PREFIX}req:${requestId}`
}

function serialize(row: AntigravityRelayRoute): string {
  return JSON.stringify({
    containerId: row.containerId,
    userId: row.userId.toString(),
    requestId: row.requestId,
    modelId: row.modelId,
    ...(row.allowedModelIds && row.allowedModelIds.length > 0
      ? { allowedModelIds: [...row.allowedModelIds] }
      : {}),
    ...(row.pricingOverride ? { pricingOverride: row.pricingOverride } : {}),
    accountId: row.accountId.toString(),
    budgetCredits: row.budgetCredits.toString(),
    expiresAt: row.expiresAt,
    maxExpiresAt: row.maxExpiresAt,
  })
}

function deserialize(token: string, raw: string): AntigravityRelayRoute | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const body = parsed as Record<string, unknown>
  if (!Number.isInteger(body.containerId) || (body.containerId as number) <= 0) return null
  if (typeof body.userId !== 'string' || !/^\d+$/.test(body.userId)) return null
  if (typeof body.accountId !== 'string' || !/^\d+$/.test(body.accountId)) return null
  if (typeof body.budgetCredits !== 'string' || !/^\d+$/.test(body.budgetCredits)) return null
  if (typeof body.requestId !== 'string' || !REQUEST_ID_RE.test(body.requestId)) return null
  if (typeof body.modelId !== 'string' || !isAntigravityEngineModel(body.modelId)) return null
  if (typeof body.expiresAt !== 'number' || !Number.isFinite(body.expiresAt)) return null
  let allowedModelIds: readonly string[] | undefined
  if (body.allowedModelIds !== undefined) {
    if (!Array.isArray(body.allowedModelIds) || body.allowedModelIds.length > MAX_SWARM_ALLOWED_MODELS) {
      return null
    }
    try {
      allowedModelIds = normalizeAllowedModelIds(body.modelId, body.allowedModelIds as string[])
    } catch {
      return null
    }
  }
  let pricingOverride: AntigravityRelayPricingOverride | undefined
  if (body.pricingOverride !== undefined) {
    const parsedOverride = parsePricingOverride(body.pricingOverride, body.modelId)
    if (!parsedOverride) return null
    pricingOverride = parsedOverride
  }
  const maxExpiresAt =
    typeof body.maxExpiresAt === 'number' && Number.isFinite(body.maxExpiresAt)
      ? body.maxExpiresAt
      : body.expiresAt
  return {
    token,
    containerId: body.containerId as number,
    userId: BigInt(body.userId),
    requestId: body.requestId,
    modelId: body.modelId,
    ...(allowedModelIds ? { allowedModelIds } : {}),
    ...(pricingOverride ? { pricingOverride } : {}),
    accountId: BigInt(body.accountId),
    budgetCredits: BigInt(body.budgetCredits),
    expiresAt: body.expiresAt,
    maxExpiresAt,
  }
}

export async function mintAntigravityRelayRoute(args: {
  containerId: number
  userId: bigint | number
  requestId: string
  modelId: string
  allowedModelIds?: readonly string[]
  pricingOverride?: AntigravityRelayPricingOverride
  accountId: bigint
  budgetCredits: bigint
  relayPort: number
  nowMs?: number
  ttlMs?: number
  maxLifetimeMs?: number
}): Promise<{ token: string; baseUrl: string }> {
  if (!Number.isInteger(args.containerId) || args.containerId <= 0) {
    throw new Error('antigravity relay containerId is invalid')
  }
  if (!REQUEST_ID_RE.test(args.requestId)) {
    throw new Error('antigravity relay requestId is invalid')
  }
  if (!isAntigravityEngineModel(args.modelId)) {
    throw new Error('antigravity relay model is not allowlisted')
  }
  const allowedModelIds = normalizeAllowedModelIds(args.modelId, args.allowedModelIds)
  let pricingOverride: AntigravityRelayPricingOverride | undefined
  if (args.pricingOverride !== undefined) {
    const validated = parsePricingOverride(args.pricingOverride, args.modelId)
    if (!validated) {
      throw new Error('antigravity relay pricingOverride is invalid')
    }
    pricingOverride = validated
  }
  if (args.budgetCredits <= 0n) {
    throw new Error('antigravity relay budget must be positive')
  }
  if (!Number.isInteger(args.relayPort) || args.relayPort <= 0 || args.relayPort > 65535) {
    throw new Error('antigravity relay port is invalid')
  }
  const token = randomBytes(32).toString('hex')
  const now = args.nowMs ?? Date.now()
  const ttl = args.ttlMs ?? ANTIGRAVITY_RELAY_TTL_MS
  const maxExpiresAt = now + Math.max(ttl, args.maxLifetimeMs ?? ANTIGRAVITY_RELAY_MAX_LIFETIME_MS)
  const row: AntigravityRelayRoute = {
    token,
    containerId: args.containerId,
    userId: BigInt(args.userId),
    requestId: args.requestId,
    modelId: args.modelId,
    ...(allowedModelIds ? { allowedModelIds } : {}),
    ...(pricingOverride ? { pricingOverride } : {}),
    accountId: args.accountId,
    budgetCredits: args.budgetCredits,
    expiresAt: now + ttl,
    maxExpiresAt,
  }
  if (kv) {
    await kv.set(tokenKey(token), serialize(row), ttlSeconds(ttl))
    // Outlives every renewal of the token key, so the turn end can always find it.
    await kv.set(requestKey(args.requestId), tokenKey(token), ttlSeconds(maxExpiresAt - now))
  } else {
    routes.set(token, row)
  }
  return {
    token,
    baseUrl: `http://127.0.0.1:${args.relayPort}${ANTIGRAVITY_RELAY_PREFIX}/route/${token}`,
  }
}

export async function resolveAntigravityRelayRoute(args: {
  token: string
  containerId: number
  userId: bigint | number
  nowMs?: number
  /** Cleanup only: validates opaque ownership without requiring a live execution. */
  ownershipOnly?: boolean
}): Promise<AntigravityRelayRoute | null> {
  if (!TOKEN_RE.test(args.token)) return null
  const now = args.nowMs ?? Date.now()
  let row: AntigravityRelayRoute | null = null
  if (kv) {
    const raw = await kv.get(tokenKey(args.token))
    row = raw ? deserialize(args.token, raw) : null
  } else {
    row = routes.get(args.token) ?? null
  }
  if (!row) return null
  if (row.expiresAt <= now) return null // TTL cleanup; never delete a concurrently renewed row
  if (row.containerId !== args.containerId) return null
  if (row.userId !== BigInt(args.userId)) return null
  if (args.ownershipOnly) return row
  // A renewal racing the turn end can briefly write the token key back; the
  // request's mark is authoritative, so no call is served after the turn ended.
  if (kv && (await kv.get(requestKey(row.requestId))) === EXPIRED_MARK) {
    await kv.del(tokenKey(row.token))
    return null
  }
  const decision = authority ? await authority(row) : 'legacy'
  if (decision === 'denied') return null
  return renewIfDue(row, now, decision === 'active')
}

function ttlSeconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000))
}

async function renewIfDue(
  row: AntigravityRelayRoute,
  now: number,
  active: boolean,
): Promise<AntigravityRelayRoute | null> {
  // Production Lua checks existence/index even outside the renewal window:
  // a terminal arriving during the authority query wins over a detached row.
  if (kv?.renew) {
    const raw = await kv.renew({ row, now, active })
    return raw ? deserialize(row.token, raw) : null
  }
  if (active && kv) throw new Error('Antigravity rolling renewal requires atomic KV')
  if (!kv) {
    const current = routes.get(row.token)
    if (!current || current.expiresAt <= now) return null
    const next = active ? now + ANTIGRAVITY_RELAY_TTL_MS
      : Math.min(now + ANTIGRAVITY_RELAY_TTL_MS, current.maxExpiresAt)
    if (current.expiresAt - now >= ANTIGRAVITY_RELAY_TTL_MS / 2) return current
    const renewed = { ...current, expiresAt: Math.max(current.expiresAt, next),
      maxExpiresAt: active ? Math.max(current.maxExpiresAt, next) : current.maxExpiresAt }
    routes.set(row.token, renewed)
    return renewed
  }
  // Legacy injectable KV (old tests), never used for production active owners.
  const next = Math.min(now + ANTIGRAVITY_RELAY_TTL_MS, row.maxExpiresAt)
  if (row.expiresAt - now >= ANTIGRAVITY_RELAY_TTL_MS / 2 || next <= row.expiresAt) return row
  const renewed = { ...row, expiresAt: next }
  await kv.set(tokenKey(row.token), serialize(renewed), ttlSeconds(next - now))
  if ((await kv.get(requestKey(row.requestId))) === EXPIRED_MARK) {
    await kv.del(tokenKey(row.token))
    return null
  }
  return renewed
}

/** Both the token and reverse index are updated in one Redis operation.
 * A sibling renewal is success; a missing/revoked route is never recreated. */
export const ANTIGRAVITY_RENEW_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw or redis.call('GET', KEYS[2]) ~= KEYS[1] then return nil end
local current = cjson.decode(raw)
local expected = cjson.decode(ARGV[1])
for _, field in ipairs({'containerId','userId','requestId','modelId','accountId','budgetCredits'}) do
  if current[field] ~= expected[field] then return nil end
end
local now = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
if current.expiresAt <= now then return nil end
if current.expiresAt - now >= ttl / 2 then return raw end
local ceiling = current.maxExpiresAt or current.expiresAt
local next = math.min(now + ttl, ceiling)
if ARGV[4] == '1' then next = now + ttl; ceiling = math.max(ceiling, next) end
current.expiresAt = math.max(current.expiresAt, next)
current.maxExpiresAt = ceiling
local seconds = math.max(1, math.ceil((current.expiresAt - now) / 1000))
local updated = cjson.encode(current)
redis.call('SET', KEYS[1], updated, 'EX', seconds)
redis.call('SET', KEYS[2], KEYS[1], 'EX', math.max(seconds, tonumber(ARGV[5])))
return updated
`

export function createIoredisAntigravityRelayKv(client: {
  get(key: string): Promise<string | null>
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>
  del(key: string): Promise<unknown>
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>
}): AntigravityRelayKv {
  return {
    get: (key) => client.get(key),
    set: async (key, value, seconds) => { await client.set(key, value, 'EX', seconds) },
    del: async (key) => { await client.del(key) },
    renew: async ({ row, now, active }) => {
      const raw = await client.eval(ANTIGRAVITY_RENEW_LUA, 2,
        tokenKey(row.token), requestKey(row.requestId), serialize(row), now,
        ANTIGRAVITY_RELAY_TTL_MS, active ? '1' : '0',
        ttlSeconds(ANTIGRAVITY_RELAY_MAX_LIFETIME_MS))
      return typeof raw === 'string' ? raw : null
    },
  }
}

export async function expireAntigravityRelayRoute(token: string): Promise<void> {
  if (!TOKEN_RE.test(token)) return
  if (kv) {
    await kv.del(tokenKey(token))
    return
  }
  routes.delete(token)
}

/**
 * Expire the route of one turn by its requestId (OCV5-415). The turn's terminal frame may reach
 * a reconnected bridge that never saw the token; a closed bridge no longer expires routes,
 * because the container keeps running the turn across browser reconnects.
 */
export async function expireAntigravityRelayRouteForRequest(
  requestId: string,
  expectedUserId?: bigint,
): Promise<void> {
  if (!REQUEST_ID_RE.test(requestId)) return
  if (kv) {
    const key = await kv.get(requestKey(requestId))
    if (key === EXPIRED_MARK) return
    if (expectedUserId !== undefined) {
      if (!key || !key.startsWith(KV_PREFIX) || key.startsWith(`${KV_PREFIX}req:`)) return
      const raw = await kv.get(key)
      if (!raw) return
      try {
        const parsed = JSON.parse(raw) as { userId?: unknown }
        if (String(parsed.userId ?? '') !== expectedUserId.toString()) return
      } catch {
        return
      }
    }
    await kv.set(requestKey(requestId), EXPIRED_MARK, ttlSeconds(ANTIGRAVITY_RELAY_MAX_LIFETIME_MS))
    if (key?.startsWith(KV_PREFIX) && !key.startsWith(`${KV_PREFIX}req:`)) await kv.del(key)
    return
  }
  for (const [token, row] of routes) {
    if (row.requestId !== requestId) continue
    if (expectedUserId !== undefined && row.userId !== expectedUserId) continue
    routes.delete(token)
  }
}

/**
 * Check whether a turn still holds a live (unexpired, non-revoked) relay route.
 * Used by background reconciliation so legacy turns (no durable dispatch or
 * delegate journal) remain protected while their bounded route lease is active.
 */
export async function hasActiveAntigravityRelayRouteForRequest(
  requestId: string,
  expectedUserId?: bigint,
  now = Date.now(),
): Promise<boolean> {
  if (!REQUEST_ID_RE.test(requestId)) return false
  if (kv) {
    const key = await kv.get(requestKey(requestId))
    if (!key || key === EXPIRED_MARK || !key.startsWith(KV_PREFIX) || key.startsWith(`${KV_PREFIX}req:`)) {
      return false
    }
    const raw = await kv.get(key)
    if (!raw) return false
    const token = key.slice(KV_PREFIX.length)
    const parsed = deserialize(token, raw)
    if (!parsed) return false
    if (expectedUserId !== undefined && parsed.userId !== expectedUserId) return false
    return parsed.expiresAt > now
  }
  for (const row of routes.values()) {
    if (row.requestId !== requestId) continue
    if (expectedUserId !== undefined && row.userId !== expectedUserId) continue
    if (row.expiresAt > now) return true
  }
  return false
}

export function _resetAntigravityRelayRoutesForTests(): void {
  routes.clear()
  kv = null
  authority = null
}

/**
 * Atomically claim an inflight delegate_antigravity journal row before minting
 * upstream pool/Redis resources (OCV5-897 B4 cross-instance race barrier).
 */
export async function claimDelegateAntigravityMint(
  pool: Pick<Pool, 'query'>,
  args: { requestId: string; claimId: string; userId: number; containerId: number },
): Promise<boolean> {
  const res = await pool.query(
    `UPDATE request_finalize_journal
        SET ctx = ctx || jsonb_build_object('antigravityMintClaim', $2::text),
            updated_at = NOW()
      WHERE request_id=$1 AND user_id=$3 AND container_id=$4
        AND state='inflight'
        AND NOT (ctx ? 'antigravityRouteToken')
        AND NOT (ctx ? 'antigravityMintClaim')
      RETURNING request_id`,
    [args.requestId, args.claimId, args.userId, args.containerId],
  )
  return res.rows.length === 1
}

/** Release a previously acquired mint claim if minting fails before persisting a route token. */
export async function releaseDelegateAntigravityMintClaim(
  pool: Pick<Pool, 'query'>,
  args: { requestId: string; claimId: string; userId: number; containerId: number },
): Promise<void> {
  await pool.query(
    `UPDATE request_finalize_journal
        SET ctx = ctx - 'antigravityMintClaim',
            updated_at = NOW()
      WHERE request_id=$1 AND user_id=$2 AND container_id=$3
        AND state='inflight' AND ctx->>'antigravityMintClaim'=$4`,
    [args.requestId, args.userId, args.containerId, args.claimId],
  )
}

/** Swap the mint claim for the minted route token on the owned inflight journal row. */
export async function persistDelegateAntigravityRouteToken(
  pool: Pick<Pool, 'query'>,
  args: { requestId: string; token: string; claimId: string; userId: number; containerId: number },
): Promise<boolean> {
  const res = await pool.query(
    `UPDATE request_finalize_journal
        SET ctx = (ctx - 'antigravityMintClaim') || jsonb_build_object('antigravityRouteToken', $2::text),
            updated_at = NOW()
      WHERE request_id=$1 AND user_id=$3 AND container_id=$4
        AND state='inflight' AND NOT (ctx ? 'antigravityRouteToken')
        AND ctx->>'antigravityMintClaim'=$5
      RETURNING request_id`,
    [args.requestId, args.token, args.userId, args.containerId, args.claimId],
  )
  return res.rows.length === 1
}

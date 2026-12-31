/**
 * Per-turn delegate caller binding.
 *
 * Cursor Shell env is model-controllable, so agentId / sessionKey / depth MUST
 * NOT be taken from env or body when a context token is present. The gateway
 * process mints an HMAC token with a process-lifetime key (not the shared
 * bearer). The CLI sends the opaque token; the gateway verifies and uses the
 * claims. A model can replay a stolen token (same-uid residual) but cannot mint
 * a new identity.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  AUTHORITY_TURN_MAX_LIFETIME_MS,
  TURN_LEASE_GRACE_MS,
  isCollaborationMode,
  type CollaborationMode,
} from '@openclaude/protocol/portable'

/**
 * Refreshed at every engine turn boundary. It must outlive the complete
 * platform turn plus settlement grace, otherwise an active 8h+ async delegate
 * can finish successfully but its captain can no longer retrieve the result.
 */
export const DELEGATE_CONTEXT_TTL_MS =
  AUTHORITY_TURN_MAX_LIFETIME_MS + TURN_LEASE_GRACE_MS

export type DelegateContextClaimsV1 = {
  v: 1
  agentId: string
  sessionKey: string
  depth: number
  /** Canonical parent turn, signed with the caller identity; absent for legacy/bootstrap. */
  traceId?: string
  iat: number
  exp: number
  nonce: string
}

export type DelegateContextClaimsV2 = Omit<DelegateContextClaimsV1, 'v'> & {
  v: 2
  turnKey: string
  turnIndex: number
  collabMode: CollaborationMode
  configVersion: string
  /** Immutable SHA-256 hex receipt of the turn's initial v2 consult token across mid-turn renewals. */
  receipt?: string
}

const CONSULT_RECEIPT_RE = /^[0-9a-f]{64}$/

export function isValidConsultReceipt(value: unknown): value is string {
  return typeof value === 'string' && CONSULT_RECEIPT_RE.test(value)
}

export type DelegateContextClaims = DelegateContextClaimsV1 | DelegateContextClaimsV2

function checkedTraceId(traceId: string): string {
  if (!/^[0-9a-f]{32}$/.test(traceId)) throw new Error('invalid canonical delegate trace')
  return traceId
}

export const CONSULT_INVOCATION_HEADER = 'x-openclaude-consult-invocation'

let signingKey: Buffer | undefined

function checkedDepth(depth: number): number {
  if (!Number.isSafeInteger(depth) || depth < 0) throw new Error('invalid delegation depth')
  return depth
}

function getSigningKey(): Buffer {
  if (!signingKey) signingKey = randomBytes(32)
  return signingKey
}

/** Test-only: rotate the process key so leftover tokens fail closed. */
export function resetDelegateContextKeyForTests(): void {
  signingKey = randomBytes(32)
}

/** Test-only: share a signing key across subprocesses that replay consult tokens. */
export function setDelegateContextKeyForTests(key: Buffer | string): void {
  signingKey = Buffer.isBuffer(key) ? key : Buffer.from(String(key), 'hex')
}

function signPayload(payload: string): string {
  return createHmac('sha256', getSigningKey()).update(payload).digest('base64url')
}

/**
 * Only the gateway's submitTurn chain can enroll a newly issued platform MCP
 * caller. Never look up the latest attempt at mint time: a delayed refresh
 * from an old run (even with the same trace) must stay in the old scope.
 * This store carries no gateway/session/relay objects or System Help secrets.
 */
export interface McpCallerScope {
  readonly sessionKey: string
  readonly agentId: string
  readonly traceId?: string
  readonly callers: Set<string>
}
const mcpScope = new AsyncLocalStorage<McpCallerScope | undefined>()

export function withinMcpCallerScope<T>(scope: McpCallerScope | undefined, run: () => T): T {
  return mcpScope.run(scope, run)
}

// Consult callers belong to a single parent turn, not the ordinary scoped
// proposal-token set. Only a receipt, never the bearer, leaves the file writer.
export interface RemoteConsultBinding {
  readonly turnKey: string
  readonly turnIndex: number
  readonly configVersion: string
  readonly traceId?: string
  receipt?: string
}
export type RemoteMcpCallerRefresh = (traceId?: string, consult?: Readonly<RemoteConsultBinding>) => unknown

/** A missing/failed refresh disables the proposal RPC for that attempt; it
 * must not prevent an otherwise ordinary turn from starting. */
export function refreshScopedMcpCaller(refresh?: (traceId?: string) => void): void {
  const scope = mcpScope.getStore()
  if (!scope || !refresh) return
  try { refresh(scope.traceId) }
  catch {
    // A failed refresh must invalidate every previously scoped caller.
    scope.callers.clear()
  }
}

export function issueDelegateContextToken(input: {
  agentId: string
  sessionKey: string
  depth: number
  /** Canonical parent turn, signed with the caller identity; absent for legacy/bootstrap. */
  traceId?: string
  now?: number
  ttlMs?: number
}): string {
  const now = input.now ?? Date.now()
  const ttlMs = input.ttlMs ?? DELEGATE_CONTEXT_TTL_MS
  const claims: DelegateContextClaimsV1 = {
    v: 1,
    agentId: input.agentId.trim(),
    sessionKey: input.sessionKey.trim(),
    ...(input.traceId ? { traceId: checkedTraceId(input.traceId) } : {}),
    depth: checkedDepth(input.depth),
    iat: now,
    exp: now + ttlMs,
    nonce: randomBytes(8).toString('hex'),
  }
  if (!claims.agentId || !claims.sessionKey) {
    throw new Error('delegate context requires agentId and sessionKey')
  }
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${payload}.${signPayload(payload)}`
}

/** Platform MCP caller tokens (depth >= 0; delegated depth > 0 callers remain
 * strictly read-only at systemHelpRelay/systemProposal). Generic delegate and
 * consult tokens are never registered. Fingerprints are local, not bearer tokens. */
export function issueMcpCallerToken(input: Parameters<typeof issueDelegateContextToken>[0]): string {
  const token = issueDelegateContextToken(input)
  const scope = mcpScope.getStore()
  if (scope && input.depth >= 0 && scope.sessionKey === input.sessionKey &&
      scope.agentId === input.agentId && scope.traceId === input.traceId) {
    scope.callers.add(hashConsultTurnToken(token))
  }
  return token
}

/** Immutable per-turn token for advisor-mode parents. Never refreshed onto a later turn's file. */
export function issueConsultTurnToken(input: {
  agentId: string
  sessionKey: string
  depth: number
  /** Canonical parent turn, signed with the caller identity; absent for legacy/bootstrap. */
  traceId?: string
  turnKey: string
  turnIndex: number
  collabMode: CollaborationMode
  configVersion: string
  receipt?: string
  now?: number
  ttlMs?: number
}): string {
  const now = input.now ?? Date.now()
  const ttlMs = input.ttlMs ?? DELEGATE_CONTEXT_TTL_MS
  if (input.receipt !== undefined && !isValidConsultReceipt(input.receipt)) {
    throw new Error('invalid consult turn receipt')
  }
  const claims: DelegateContextClaimsV2 = {
    v: 2,
    agentId: input.agentId.trim(),
    sessionKey: input.sessionKey.trim(),
    ...(input.traceId ? { traceId: checkedTraceId(input.traceId) } : {}),
    depth: checkedDepth(input.depth),
    iat: now,
    exp: now + ttlMs,
    nonce: randomBytes(8).toString('hex'),
    turnKey: input.turnKey.trim(),
    turnIndex: Math.max(1, Math.floor(input.turnIndex)),
    collabMode: input.collabMode,
    configVersion: input.configVersion.trim(),
    ...(input.receipt ? { receipt: input.receipt } : {}),
  }
  if (!claims.agentId || !claims.sessionKey || !claims.turnKey || !claims.configVersion) {
    throw new Error('consult turn token requires agentId, sessionKey, turnKey, configVersion')
  }
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${payload}.${signPayload(payload)}`
}

/** Advisor turns get an immutable v2 token (preserving `receipt` across renewals). Other turns keep the v1 delegate token. */
export function issueParentCallerToken(input: {
  agentId: string
  sessionKey: string
  depth: number
  /** Canonical parent turn, signed with the caller identity; absent for legacy/bootstrap. */
  traceId?: string
  consultTurn?: { turnKey: string; turnIndex: number; configVersion: string; receipt?: string } | null
}): string {
  const consult = input.consultTurn
  if (consult?.turnKey && consult.configVersion) {
    return issueConsultTurnToken({
      agentId: input.agentId,
      sessionKey: input.sessionKey,
      depth: input.depth,
      traceId: input.traceId,
      turnKey: consult.turnKey,
      turnIndex: consult.turnIndex,
      collabMode: 'advisor',
      configVersion: consult.configVersion,
      ...(consult.receipt ? { receipt: consult.receipt } : {}),
    })
  }
  return issueMcpCallerToken({
    agentId: input.agentId,
    sessionKey: input.sessionKey,
    depth: input.depth,
    traceId: input.traceId,
  })
}

export function isConsultTurnClaims(claims: DelegateContextClaims): claims is DelegateContextClaimsV2 {
  return claims.v === 2
}

export function hashConsultTurnToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export function resolveConsultTokenReceipt(
  rawToken: string,
  inspected?: { readonly claims: DelegateContextClaimsV2; readonly hmacOk: boolean } | null,
): string {
  if (inspected?.hmacOk === true && isValidConsultReceipt(inspected.claims.receipt)) {
    return inspected.claims.receipt
  }
  return hashConsultTurnToken(rawToken)
}

export function encodeStoredConsultReceipt(
  rawToken: string,
  inspected?: { readonly claims: DelegateContextClaimsV2; readonly hmacOk: boolean } | null,
): string {
  const rawHash = hashConsultTurnToken(rawToken)
  if (
    inspected?.hmacOk === true &&
    isValidConsultReceipt(inspected.claims.receipt) &&
    inspected.claims.receipt !== rawHash
  ) {
    return `${rawHash}:${inspected.claims.receipt}`
  }
  return rawHash
}

export function matchesStoredConsultReceipt(
  storedReceipt: string,
  rawToken: string,
  inspected: { readonly claims: DelegateContextClaimsV2; readonly hmacOk: boolean },
): boolean {
  const trimmed = storedReceipt.trim()
  if (!trimmed) return false
  const parts = trimmed.split(':')
  if (parts.length > 2) return false
  const [exactRawHash = '', originTurnReceipt] = parts
  if (!isValidConsultReceipt(exactRawHash)) return false
  if (originTurnReceipt !== undefined && !isValidConsultReceipt(originTurnReceipt)) return false
  const presentedRawHash = hashConsultTurnToken(rawToken)
  if (presentedRawHash === exactRawHash) return true
  if (!inspected.hmacOk) return false
  const turnAnchor = originTurnReceipt ?? exactRawHash
  const presentedAnchor = isValidConsultReceipt(inspected.claims.receipt) ? inspected.claims.receipt : presentedRawHash
  return presentedAnchor === turnAnchor
}

function hasValidConsultFields(parsed: DelegateContextClaimsV2): boolean {
  if (typeof parsed.turnKey !== 'string' || !parsed.turnKey.trim()) return false
  if (typeof parsed.turnIndex !== 'number' || !Number.isFinite(parsed.turnIndex)) return false
  if (!isCollaborationMode(parsed.collabMode)) return false
  if (typeof parsed.configVersion !== 'string' || !parsed.configVersion.trim()) return false
  if (parsed.receipt !== undefined && !isValidConsultReceipt(parsed.receipt)) return false
  return true
}

function parseConsultTurnPayload(raw: string): DelegateContextClaimsV2 | null {
  const token = String(raw ?? '').trim()
  const dot = token.lastIndexOf('.')
  if (dot <= 0) return null
  const payload = token.slice(0, dot)
  if (!payload) return null
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as DelegateContextClaims
    if (parsed?.v !== 2) return null
    if (parsed.traceId !== undefined && (typeof parsed.traceId !== 'string' || !/^[0-9a-f]{32}$/.test(parsed.traceId))) return null
    if (typeof parsed.agentId !== 'string' || !parsed.agentId.trim()) return null
    if (typeof parsed.sessionKey !== 'string' || !parsed.sessionKey.trim()) return null
    if (typeof parsed.depth !== 'number' || !Number.isSafeInteger(parsed.depth) || parsed.depth < 0) return null
    if (typeof parsed.exp !== 'number') return null
    return hasValidConsultFields(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** Decode v2 consult claims without HMAC. Expired tokens are rejected. Never used for v1 delegate tokens. */
export function decodeConsultTurnClaims(
  raw: string | undefined,
  now = Date.now(),
): DelegateContextClaimsV2 | null {
  const parsed = parseConsultTurnPayload(String(raw ?? ''))
  if (!parsed || parsed.exp <= now) return null
  return parsed
}

export function inspectConsultTurnToken(
  raw: string | undefined,
  now = Date.now(),
): { claims: DelegateContextClaimsV2; hmacOk: boolean } | null {
  const token = String(raw ?? '').trim()
  if (!token) return null
  const verified = verifyDelegateContextToken(token, now)
  if (verified && isConsultTurnClaims(verified) && verified.collabMode === 'advisor') {
    return { claims: verified, hmacOk: true }
  }
  const decoded = decodeConsultTurnClaims(token, now)
  if (decoded && decoded.collabMode === 'advisor') {
    return { claims: decoded, hmacOk: false }
  }
  return null
}

/** Authenticate the exact payload bytes before any claims are parsed. */
function verifiedPayload(raw: string | undefined): string | null {
  const token = String(raw ?? '').trim()
  const dot = token.lastIndexOf('.')
  if (dot <= 0) return null
  const payload = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  if (!payload || !sig) return null
  const expected = signPayload(payload)
  const sigBuf = Buffer.from(sig)
  const expectedBuf = Buffer.from(expected)
  if (sigBuf.length !== expectedBuf.length) return null
  if (!timingSafeEqual(sigBuf, expectedBuf)) return null
  return payload
}

export function verifyDelegateContextToken(
  raw: string | undefined,
  now = Date.now(),
): DelegateContextClaims | null {
  const payload = verifiedPayload(raw)
  if (!payload) return null
  let claims: DelegateContextClaims
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as DelegateContextClaims
    if (parsed?.v !== 1 && parsed?.v !== 2) return null
    if (parsed.traceId !== undefined && (typeof parsed.traceId !== 'string' || !/^[0-9a-f]{32}$/.test(parsed.traceId))) return null
    if (typeof parsed.agentId !== 'string' || !parsed.agentId.trim()) return null
    if (typeof parsed.sessionKey !== 'string' || !parsed.sessionKey.trim()) return null
    if (typeof parsed.depth !== 'number' || !Number.isSafeInteger(parsed.depth) || parsed.depth < 0) {
      return null
    }
    if (typeof parsed.exp !== 'number' || parsed.exp <= now) return null
    if (parsed.v === 2 && !hasValidConsultFields(parsed)) return null
    claims = parsed
  } catch {
    return null
  }
  return claims
}

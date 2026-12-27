/** Independent browser proof. A container token or access JWT alone cannot approve writes. */
import type { IncomingMessage } from 'node:http'
import type { QueryRunner } from '../db/queries.js'
import { extractBearer } from './requestIdentity.js'
import { HttpError } from '../http/util.js'
import { verifyAccess, refreshTokenHash, type AccessClaims } from './jwt.js'
import { constantTimeEqualUtf8, verifyDeviceSignature } from '../crypto/deviceSignature.js'
import { loadNativeDeviceBinding, verifyEnrolledDeviceCertActive } from './nativeDeviceBinding.js'
import { NATIVE_CLIENT_MODE_HEADER, NATIVE_REAUTH_PROOF_HEADER, isNativeClientMode, singleHeader } from './nativeAuth.js'
import {
  REAUTH_NONCE_TTL_MS,
  consumeNativeReauthChallenge,
  isReauthProofFresh,
  parseReauthProofHeader,
  reauthSigningPayload,
  type ReauthOperation,
  type ReauthProof,
} from './nativeReauthProof.js'
import { claimNativeNonce } from './oauthPendingStore.js'

export interface ActiveBrowserSession {
  id: string
  role: 'user' | 'admin'
  refreshFamilyId: string
  refreshSessionId: string
}
export interface BrowserConfirmationPrincipal extends ActiveBrowserSession {
  accessJti: string
  accessExpiresAt: number
}
const denied = () => new HttpError(403, 'BROWSER_CONFIRMATION_REQUIRED', '请在本人登录的第一方页面重新打开确认。')
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Configuration only; never derive trust from the request Host or forwarded headers. */
export function normalizeConfirmationOrigin(raw: string | undefined): string | null {
  if (!raw) return null
  try {
    const value = new URL(raw)
    if (!['https:', 'http:'].includes(value.protocol) || value.username || value.password || value.search || value.hash || value.pathname !== '/') return null
    if (value.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(value.hostname)) return null
    return value.origin
  } catch { return null }
}
function uniqueHeader(req: IncomingMessage, name: string): string | null {
  let count = 0
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i]?.toLowerCase() === name) count++
  const value = req.headers[name]
  if (count > 1 || typeof value !== 'string') return null
  return value
}
function strictRefreshCookie(req: IncomingMessage): string | null {
  const cookie = uniqueHeader(req, 'cookie')
  if (!cookie || cookie.length > 16_384) return null
  const matches = cookie.split(';').map(p => p.trim()).filter(p => p.startsWith('oc_rt='))
  if (matches.length !== 1) return null
  const value = matches[0]?.slice(6) ?? ''
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null
  const decoded = Buffer.from(value, 'base64url')
  return decoded.length === 32 && decoded.toString('base64url') === value ? value : null
}

/** No rotation, last-used update, ensure-account, or grace/theft side effect. */
export async function findActiveRefreshSession(tokenHash: string, expectedUserId: string, runner: QueryRunner): Promise<ActiveBrowserSession | null> {
  if (!/^[a-f0-9]{64}$/.test(tokenHash) || !/^[1-9][0-9]*$/.test(expectedUserId)) return null
  const result = await runner.query<{
    id: string; role: string; refresh_session_id: string; refresh_family_id: string
  }>(`SELECT u.id::text AS id, u.role, rt.id::text AS refresh_session_id, rt.family_id::text AS refresh_family_id
       FROM refresh_tokens rt JOIN users u ON u.id = rt.user_id
      WHERE rt.token_hash = $1 AND rt.user_id = $2::bigint
        AND rt.revoked_at IS NULL AND rt.rotated_to_id IS NULL AND rt.expires_at > CURRENT_TIMESTAMP
        AND u.status = 'active' AND u.deleted_at IS NULL AND u.role IN ('user', 'admin') LIMIT 1`, [tokenHash, expectedUserId])
  const row = result.rows[0]
  if (!row || row.id !== expectedUserId || !['user', 'admin'].includes(row.role) || !UUID.test(row.refresh_family_id) || !/^[1-9][0-9]*$/.test(row.refresh_session_id)) return null
  return { id: row.id, role: row.role as 'user' | 'admin', refreshFamilyId: row.refresh_family_id, refreshSessionId: row.refresh_session_id }
}

/** Use only on /api/auth/system-actions/... so the existing Path=/api/auth cookie is present. */
export async function requireBrowserConfirmationPrincipal(req: IncomingMessage, deps: {
  jwtSecret: string | Uint8Array
  firstPartyOrigin: string | null
  runner: QueryRunner
}): Promise<BrowserConfirmationPrincipal> {
  const configured = normalizeConfirmationOrigin(deps.firstPartyOrigin ?? undefined)
  if (!configured || configured !== deps.firstPartyOrigin || req.method !== 'POST' || uniqueHeader(req, 'origin') !== configured ||
      uniqueHeader(req, 'sec-fetch-site') !== 'same-origin' ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(uniqueHeader(req, 'content-type') ?? '')) throw denied()
  if (!uniqueHeader(req, 'authorization')) throw denied()
  const bearer = extractBearer(req)
  const refresh = strictRefreshCookie(req)
  if (!bearer || !refresh) throw denied()
  let claims: AccessClaims
  try { claims = await verifyAccess(bearer, deps.jwtSecret) } catch { throw denied() }
  const active = await findActiveRefreshSession(refreshTokenHash(refresh), claims.sub, deps.runner)
  // A changed role must refresh its access identity before approving anything.
  if (!active || active.role !== claims.role) throw denied()
  return { ...active, accessJti: claims.jti, accessExpiresAt: claims.exp }
}


// ─── OCV5-1168: native confirmation path (device-bound ReauthProof) ───────────
//
// Web path above is untouched. A native caller (`X-OpenClaude-Client-Mode: native`) has no
// Sec-Fetch-Site / oc_rt; instead it proves a fresh local biometric / system-password gesture with a
// signature from its registered device key over (actionId, previewHash, nonce, timestamp, biometricAt,
// deviceId), on top of a valid access JWT and a still-live bound refresh family.

const deniedNative = () => new HttpError(403, 'REAUTH_PROOF_REQUIRED', '请在本机重新验证身份后再确认。')

export interface NativeConfirmationCaller { claims: AccessClaims; proof: ReauthProof }
export interface NativeConfirmationExpected {
  /** Explicit route operation (`challenge` / `confirm` / `deny` / `reconcile`). */
  operation: ReauthOperation
  /** Path action id. */
  actionId: string
  /** The pending action's preview hash (or the request body's, which the ledger re-checks). */
  previewHash: string
  /** When the request body names a device (challenge/confirm), the proof must be for that device. */
  deviceId?: string
  /** Optional explicit server challenge (e.g. confirm's ledger `nonce`) that proof.serverChallenge must match. */
  serverChallenge?: string
  /** Fail-closed default (`true`): reject unattested software keys; require an active `enrolled_cert`. */
  requireEnrolledCert?: boolean
}
export interface NativeConfirmationDeps {
  jwtSecret: string | Uint8Array
  runner: QueryRunner
  now?: () => number
  /** Test-only KMS key injection (production: loadKmsKey()). */
  kmsKey?: Buffer
}

/** Step 1 (cheap, pre-body): native marker, POST+JSON, single Bearer, access JWT, well-formed proof header. */
export async function authenticateNativeConfirmationCaller(
  req: IncomingMessage, deps: Pick<NativeConfirmationDeps, 'jwtSecret'>,
): Promise<NativeConfirmationCaller> {
  if (req.method !== 'POST' || !isNativeClientMode(req) ||
      singleHeader(req, NATIVE_CLIENT_MODE_HEADER)?.trim().toLowerCase() !== 'native' ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(uniqueHeader(req, 'content-type') ?? '')) throw deniedNative()
  if (!uniqueHeader(req, 'authorization')) throw deniedNative()
  const bearer = extractBearer(req)
  const proof = parseReauthProofHeader(singleHeader(req, NATIVE_REAUTH_PROOF_HEADER))
  if (!bearer || !proof) throw deniedNative()
  let claims: AccessClaims
  try { claims = await verifyAccess(bearer, deps.jwtSecret) } catch { throw deniedNative() }
  return { claims, proof }
}

/**
 * Step 2: bind the proof to the exact pending operation, verify the device signature against the
 * registered key (and live enrolled desktop cert when applicable), require the bound refresh family
 * to be live, then atomically burn the server challenge and client nonce.
 * Every failure is the same opaque 403 (no oracle for which check failed).
 */
export async function requireNativeConfirmationPrincipal(
  caller: NativeConfirmationCaller, expected: NativeConfirmationExpected, deps: NativeConfirmationDeps,
): Promise<BrowserConfirmationPrincipal> {
  const { claims, proof } = caller
  const nowMs = (deps.now ?? Date.now)()
  if (proof.operation !== expected.operation ||
      proof.actionId !== expected.actionId.toLowerCase() ||
      proof.userVerified !== true ||
      !constantTimeEqualUtf8(proof.previewHash, expected.previewHash) ||
      (expected.deviceId !== undefined && proof.deviceId !== expected.deviceId.toLowerCase()) ||
      (expected.serverChallenge !== undefined && !constantTimeEqualUtf8(proof.serverChallenge, expected.serverChallenge)) ||
      !isReauthProofFresh(proof, nowMs)) throw deniedNative()
  const binding = await loadNativeDeviceBinding(claims.sub, proof.deviceId, { runner: deps.runner, key: deps.kmsKey })
  if (!binding || binding.userId !== claims.sub || binding.deviceId !== proof.deviceId) throw deniedNative()
  // T2 R2 fail-closed trust anchor: software-only `registered_device` keys CANNOT approve high-risk
  // system actions by self-asserting `userVerified: true`. Require an enrolled device certificate
  // whose private-key possession was proven at bind time and is still active in `desktop_devices`.
  const requireEnrolled = expected.requireEnrolledCert ?? true
  if (requireEnrolled && binding.trustTier !== 'enrolled_cert') throw deniedNative()
  if (!verifyDeviceSignature(binding.publicKey, reauthSigningPayload(proof), proof.signature)) throw deniedNative()
  if (binding.trustTier === 'enrolled_cert') {
    const certLive = await verifyEnrolledDeviceCertActive(claims.sub, binding.deviceId, binding.certFp!, deps.runner)
    if (!certLive) throw deniedNative()
  }
  const live = await deps.runner.query<{ id: string; role: string; refresh_session_id: string; refresh_family_id: string }>(
    `SELECT u.id::text AS id, u.role, rt.id::text AS refresh_session_id, rt.family_id::text AS refresh_family_id
       FROM refresh_tokens rt JOIN users u ON u.id = rt.user_id
      WHERE rt.family_id = $1::uuid AND rt.user_id = $2::bigint
        AND rt.revoked_at IS NULL AND rt.rotated_to_id IS NULL AND rt.expires_at > CURRENT_TIMESTAMP
        AND u.status = 'active' AND u.deleted_at IS NULL AND u.role IN ('user', 'admin')
      ORDER BY rt.id DESC LIMIT 1`, [binding.familyId, claims.sub])
  const row = live.rows[0]
  if (!row || row.id !== claims.sub || row.role !== claims.role || row.refresh_family_id !== binding.familyId ||
      !UUID.test(row.refresh_family_id) || !/^[1-9][0-9]*$/.test(row.refresh_session_id)) throw deniedNative()
  // Last: only a cryptographically valid proof from a live registered device consumes the server challenge & nonce.
  const challengeValid = await consumeNativeReauthChallenge(
    proof.serverChallenge,
    { userId: claims.sub, actionId: proof.actionId, previewHash: proof.previewHash, deviceId: proof.deviceId, operation: proof.operation },
    { runner: deps.runner, key: deps.kmsKey },
  )
  if (!challengeValid) throw deniedNative()
  const first = await claimNativeNonce({ id: `${proof.deviceId}:${proof.nonce}`, ttlMs: REAUTH_NONCE_TTL_MS, runner: deps.runner, now: deps.now })
  if (!first) throw deniedNative()
  return {
    id: row.id, role: row.role as 'user' | 'admin', refreshFamilyId: row.refresh_family_id,
    refreshSessionId: row.refresh_session_id, accessJti: claims.jti, accessExpiresAt: claims.exp,
  }
}

/** Single-call convenience when the expected operation is known before the body is read. */
export async function requireNativeConfirmationPrincipalFromRequest(
  req: IncomingMessage, expected: NativeConfirmationExpected, deps: NativeConfirmationDeps,
): Promise<BrowserConfirmationPrincipal> {
  return requireNativeConfirmationPrincipal(await authenticateNativeConfirmationCaller(req, deps), expected, deps)
}

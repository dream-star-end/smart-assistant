/**
 * Shared fakes for the OCV5-1168 native auth tests (no PG): a faithful in-memory
 * `oauth_pending_states` + `refresh_tokens` / `users` / `desktop_devices` runner, plus req/res doubles.
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { QueryRunner } from '../../db/queries.js'
import type { CommercialHttpDeps, RequestContext } from '../../http/handlers.js'

export const TEST_KMS_KEY = Buffer.alloc(32, 0x3c)
process.env.OPENCLAUDE_KMS_KEY = TEST_KMS_KEY.toString('base64')
export const JWT_SECRET = 'native_auth_test_jwt_secret_that_is_long_enough_for_hs256'

export interface FakeFamily {
  userId: string
  familyId: string
  sessionId: string
  role: string
  /** live = unrevoked head row */
  live: boolean
  rawTokenHash?: string
}

export interface FakeEnrolledDevice {
  id: string
  userId: string
  certFp: string
  live: boolean
}

export interface FakeDb {
  runner: QueryRunner
  pending: Map<string, { payload: string; expires_at: Date }>
  families: FakeFamily[]
  enrolledDevices: FakeEnrolledDevice[]
  users: Map<string, { role: string; status: string }>
  sql: string[]
}

export function makeFakeDb(): FakeDb {
  const pending = new Map<string, { payload: string; expires_at: Date }>()
  const families: FakeFamily[] = []
  const enrolledDevices: FakeEnrolledDevice[] = []
  const users = new Map<string, { role: string; status: string }>()
  const sql: string[] = []
  const runner = {
    // biome-ignore lint/suspicious/noExplicitAny: test double
    async query(text: string, params: readonly unknown[] = []): Promise<any> {
      sql.push(text)
      if (text.includes('INSERT INTO oauth_pending_states')) {
        const [stateHash, payload, expiresAt] = params as [string, string, Date]
        const existing = pending.get(stateHash)
        const live = existing && existing.expires_at.getTime() > Date.now()
        if (text.includes('WHERE oauth_pending_states.expires_at <= now()')) {
          if (existing && live) return { rows: [], rowCount: 0 } // nonce replay
          pending.set(stateHash, { payload, expires_at: expiresAt })
          return { rows: [{ state_hash: stateHash }], rowCount: 1 }
        }
        if (text.includes('ON CONFLICT (state_hash) DO UPDATE')) {
          pending.set(stateHash, { payload, expires_at: expiresAt })
          return { rows: [], rowCount: 1 }
        }
        if (existing) throw new Error('duplicate key value violates unique constraint')
        pending.set(stateHash, { payload, expires_at: expiresAt })
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('DELETE FROM oauth_pending_states') && text.includes('RETURNING payload')) {
        const row = pending.get(params[0] as string)
        if (row && row.expires_at.getTime() > Date.now()) {
          pending.delete(params[0] as string)
          return { rows: [{ payload: row.payload }], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('DELETE FROM oauth_pending_states WHERE expires_at')) {
        const cutoff = (params[0] as Date).getTime()
        let n = 0
        for (const [k, v] of pending) if (v.expires_at.getTime() <= cutoff) { pending.delete(k); n++ }
        return { rows: [], rowCount: n }
      }
      if (text.includes('SELECT payload FROM oauth_pending_states')) {
        const row = pending.get(params[0] as string)
        return row && row.expires_at.getTime() > Date.now() ? { rows: [{ payload: row.payload }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM desktop_devices')) {
        const [deviceId, userId, certFp] = params as [string, string, string]
        const d = enrolledDevices.find((x) => x.live && x.id.toLowerCase() === deviceId.toLowerCase() && x.userId === userId && x.certFp === certFp)
        return { rows: d ? [{ id: d.id }] : [], rowCount: d ? 1 : 0 }
      }
      if (text.includes('SELECT u.role, u.status, rt.family_id::text AS refresh_family_id')) {
        const [hash, userId] = params as [string, string]
        const f = families.find((x) => x.live && x.userId === userId && x.rawTokenHash === hash)
        const u = users.get(userId)
        if (!f || !u) return { rows: [], rowCount: 0 }
        return { rows: [{ role: u.role, status: u.status, refresh_family_id: f.familyId }], rowCount: 1 }
      }
      if (text.includes('SELECT family_id::text AS family_id FROM refresh_tokens')) {
        const [hash, userId] = params as [string, string]
        const f = families.find((x) => x.live && x.userId === userId && x.rawTokenHash === hash)
        return { rows: f ? [{ family_id: f.familyId }] : [], rowCount: f ? 1 : 0 }
      }
      if (text.includes('SELECT rt.id::text AS id FROM refresh_tokens rt')) {
        const [familyId, userId] = params as [string, string]
        const f = families.find((x) => x.live && x.familyId === familyId && x.userId === userId)
        return { rows: f ? [{ id: f.sessionId }] : [], rowCount: f ? 1 : 0 }
      }
      if (text.includes('rt.family_id = $1::uuid')) {
        const [familyId, userId] = params as [string, string]
        const f = families.find((x) => x.live && x.familyId === familyId && x.userId === userId)
        const u = users.get(userId)
        if (!f || !u || u.status !== 'active') return { rows: [], rowCount: 0 }
        return { rows: [{ id: userId, role: u.role === 'changed' ? 'admin' : f.role, refresh_session_id: f.sessionId, refresh_family_id: f.familyId }], rowCount: 1 }
      }
      if (text.includes('FROM users WHERE id')) {
        const u = users.get(params[0] as string)
        return { rows: u ? [{ role: u.role, status: u.status }] : [], rowCount: u ? 1 : 0 }
      }
      throw new Error(`unexpected sql: ${text}`)
    },
  } as unknown as QueryRunner
  return { runner, pending, families, enrolledDevices, users, sql }
}

export function makeDeps(overrides: Partial<CommercialHttpDeps> = {}): CommercialHttpDeps {
  return { jwtSecret: JWT_SECRET, mailer: {} as CommercialHttpDeps['mailer'], redis: undefined, refreshCookieSecure: false, ...overrides } as CommercialHttpDeps
}

let ipSeq = 0
export function makeCtx(): RequestContext {
  const log = { info() {}, warn() {}, error() {}, debug() {}, child: () => log } as unknown as RequestContext['log']
  // unique client ip per call keeps the in-memory rate-limit fallback out of the way
  ipSeq += 1
  return { requestId: 'test-req', clientIp: `10.1.${Math.floor(ipSeq / 250)}.${ipSeq % 250}`, authBoundIp: '127.0.0.1', userAgent: 'test', log }
}

export interface FakeRes { statusCode: number; headers: Record<string, string | string[]>; body: string; res: ServerResponse }
export function makeRes(): FakeRes {
  const out: FakeRes = { statusCode: 200, headers: {}, body: '', res: null as unknown as ServerResponse }
  const res = {
    setHeader(name: string, value: string | string[]) { out.headers[name] = value },
    getHeader(name: string) { return out.headers[name] },
    end(chunk?: string) { if (chunk) out.body = chunk },
  } as unknown as ServerResponse
  Object.defineProperty(res, 'statusCode', { get: () => out.statusCode, set: (v: number) => { out.statusCode = v } })
  out.res = res
  return out
}

export function makeReq(opts: { method?: string; url?: string; headers?: Record<string, string>; body?: unknown }): IncomingMessage {
  const payload = opts.body === undefined ? '' : JSON.stringify(opts.body)
  const stream = Readable.from(payload.length > 0 ? [Buffer.from(payload)] : []) as unknown as IncomingMessage
  const headers: Record<string, string> = { host: 'test.example', ...(opts.headers ?? {}) }
  if (payload.length > 0) headers['content-type'] ??= 'application/json'
  const lower: Record<string, string> = {}
  const raw: string[] = []
  for (const [k, v] of Object.entries(headers)) { lower[k.toLowerCase()] = v; raw.push(k, v) }
  Object.assign(stream, { method: opts.method ?? 'GET', url: opts.url ?? '/', headers: lower, rawHeaders: raw, socket: { remoteAddress: '127.0.0.1' } })
  return stream
}

export interface DeviceKey {
  alg: 'ed25519' | 'p256'
  publicKey: string
  signer: (message: string) => string
  privateKey: KeyObject
}
export function makeDeviceKey(alg: 'ed25519' | 'p256'): DeviceKey {
  const pair = alg === 'ed25519' ? generateKeyPairSync('ed25519') : generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const publicKey = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')
  const signer = (message: string): string =>
    (alg === 'ed25519'
      ? sign(null, Buffer.from(message), pair.privateKey)
      : sign('sha256', Buffer.from(message), { key: pair.privateKey, dsaEncoding: 'ieee-p1363' })
    ).toString('base64url')
  return { alg, publicKey, signer, privateKey: pair.privateKey }
}

function derLen(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n])
  if (n < 0x100) return Buffer.from([0x81, n])
  return Buffer.from([0x82, (n >> 8) & 0xff, n & 0xff])
}
function derTlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content])
}
function derUtcTime(d: Date): Buffer {
  const p = (v: number) => String(v).padStart(2, '0')
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
  return derTlv(0x17, Buffer.from(s, 'ascii'))
}

export interface EnrolledCertFixture extends DeviceKey {
  certPem: string
  certFp: string
}

/** Pure-Node self-signed X.509 v3 certificate (Ed25519 or P-256) for enrolled_cert PoP tests. */
export function makeEnrolledCert(alg: 'ed25519' | 'p256', opts: { expired?: boolean } = {}): EnrolledCertFixture {
  const dk = makeDeviceKey(alg)
  const spkiDer = Buffer.from(dk.publicKey, 'base64url')
  const algId =
    alg === 'ed25519'
      ? derTlv(0x30, Buffer.from([0x06, 0x03, 0x2b, 0x65, 0x70])) // 1.3.101.112
      : derTlv(0x30, Buffer.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])) // ecdsa-with-SHA256
  const serial = derTlv(0x02, Buffer.concat([Buffer.from([0x01]), randomBytes(7)]))
  const cn = derTlv(0x30, derTlv(0x31, derTlv(0x30, Buffer.concat([Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]), derTlv(0x0c, Buffer.from('oc-test-device', 'utf8'))]))))
  const now = Date.now()
  const notBefore = new Date(now - (opts.expired ? 7200_000 : 3600_000))
  const notAfter = new Date(now + (opts.expired ? -3600_000 : 86400_000))
  const validity = derTlv(0x30, Buffer.concat([derUtcTime(notBefore), derUtcTime(notAfter)]))
  const version = derTlv(0xa0, derTlv(0x02, Buffer.from([0x02])))
  const tbs = derTlv(0x30, Buffer.concat([version, serial, algId, cn, validity, cn, spkiDer]))
  const sig =
    alg === 'ed25519'
      ? sign(null, tbs, dk.privateKey)
      : sign('sha256', tbs, dk.privateKey) // X.509 uses DER ECDSA sig
  const certDer = derTlv(0x30, Buffer.concat([tbs, algId, derTlv(0x03, Buffer.concat([Buffer.from([0x00]), sig]))]))
  const certFp = createHash('sha256').update(certDer).digest('hex')
  const b64 = certDer.toString('base64').replace(/.{1,64}/g, '$&\n')
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}-----END CERTIFICATE-----\n`
  return { ...dk, certPem, certFp }
}

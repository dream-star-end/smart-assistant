/**
 * Shared fakes for the OCV5-1168 native auth tests (no PG): a faithful in-memory
 * `oauth_pending_states` + `refresh_tokens` / `users` / `desktop_devices` runner, plus req/res doubles.
 */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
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

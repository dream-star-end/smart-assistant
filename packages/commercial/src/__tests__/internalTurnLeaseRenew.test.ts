import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { inspect } from 'node:util'
import { TURN_LEASE_TTL_MS, verifyTurnLease } from '@openclaude/protocol'
import type { Pool, PoolClient } from 'pg'
import { type ContainerIdentityRepo, hashSecret } from '../auth/containerIdentity.js'
import { makeTurnLeaseRenewHandler } from '../http/internalTurnLeaseRenew.js'
import { AuthoritySigner } from '../ws/authoritySigner.js'

const ORIGINAL = 1_780_000_000_000
const TURN_KEY = 'c'.repeat(64)
const SECRET = 'ab'.repeat(32)
const LEGACY_KEYS = ['authorityTurnId', 'auxModels', 'canonicalModel', 'connectionChallenge',
  'containerId', 'expiresAt', 'issuedAt', 'keyId', 'securityEpoch', 'uid', 'v']
class Req extends Readable {
  method = 'POST'
  headers = { authorization: `Bearer oc-v3.7.${SECRET}` }
  constructor(body: unknown) { super(); this.push(Buffer.from(JSON.stringify(body))); this.push(null) }
}
class Res {
  statusCode = 0
  headersSent = false
  chunks: Buffer[] = []
  setHeader(): void {}
  end(chunk?: string | Buffer): void {
    if (chunk !== undefined) this.chunks.push(Buffer.from(chunk))
    this.headersSent = true
  }
  json(): any { return JSON.parse(Buffer.concat(this.chunks).toString('utf8')) }
}
const identityRepo: ContainerIdentityRepo = {
  async findActiveByHostAndBoundIp() {
    return { id: 7, user_id: 42, bound_ip: '172.30.0.7', host_uuid: 'host-1', secret_hash: hashSecret(SECRET) }
  },
}
function mint(signer: AuthoritySigner) {
  return signer.signBundle({
    uid: 42, containerId: 7, connectionChallenge: 'challenge-1', canonicalModel: 'kimi-k3',
    engine: 'ccb', executionDescriptor: { capabilityProfile: {}, capabilitySchemaVersion: 1,
      contextWindow: 262_144, supportedEfforts: [], supportsVision: true },
    executionRevision: 'd'.repeat(64), securityEpoch: 9, auxModels: [],
  }, { now: ORIGINAL })
}
interface DbOpts {
  scope?: boolean; unrelatedScope?: boolean; selfhost?: boolean; remote?: boolean;
  terminal?: boolean; waived?: boolean; dispatch?: boolean; turnKey?: string | null
  status?: string; containerId?: number | null; canonicalModel?: string; dispatchAttemptNo?: number
  fenced?: boolean; epoch?: bigint; conflicting?: boolean; matching?: boolean; bindable?: string[]
}
function fakePool(opts: DbOpts = {}) {
  const sql: Array<{ text: string; params: readonly unknown[] }> = []
  let boundKey = opts.turnKey === undefined ? TURN_KEY : opts.turnKey
  let boundContainerId: string | null =
    opts.containerId === null ? null : String(opts.containerId ?? 7)
  const client = {
    async query(raw: any, params: readonly unknown[] = []) {
      const text = (typeof raw === 'string' ? raw : raw.text).replace(/\s+/g, ' ').trim()
      sql.push({ text, params })
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(text) || /pg_advisory_xact_lock/.test(text))
        return { rowCount: 0, rows: [] }
      if (/FROM server_authored_turn_anchor_map/.test(text))
        return { rowCount: opts.terminal ? 1 : 0, rows: opts.terminal ? [{}] : [] }
      if (/FROM turn_waivers/.test(text))
        return { rowCount: opts.waived ? 1 : 0, rows: opts.waived ? [{}] : [] }
      if (/FROM authority_turn_dispatches atd/.test(text)) {
        const found = opts.dispatch !== false
        return { rowCount: found ? 1 : 0, rows: found ? [{
          ...(opts.scope !== undefined ? { billing_request_id: 'req-1', dispatch_id: 'dispatch-1' } : {}),
          turn_key: boundKey, canonical_model: opts.canonicalModel ?? 'kimi-k3',
          attempt_no: 1, dispatch_attempt_no: opts.dispatchAttemptNo ?? 1,
          status: opts.status ?? 'accepted', terminal_at: null,
          producer_fenced_at: opts.fenced ? new Date(ORIGINAL) : null,
          agent_container_id: boundContainerId,
        }] : [] }
      }
      if (/UPDATE turn_dispatches td/.test(text)) {
        if (boundContainerId !== null) return { rowCount: 0, rows: [] }
        boundContainerId = String(params[2])
        return { rowCount: 1, rows: [] }
      }
      if (/FROM remote_lease_epoch_scope/.test(text)) {
        return { rowCount: 1, rows: [{ bound: true, allowed: opts.unrelatedScope ?? opts.scope }] }
      }
      if (/FROM request_finalize_journal/.test(text))
        return { rowCount: 1, rows: [{ conflicting: opts.conflicting ?? false,
          matching: opts.matching ?? false, bindable: opts.bindable ?? [] }] }
      if (/UPDATE authority_turn_dispatches/.test(text)) {
        if (boundKey !== null) return { rowCount: 0, rows: [] }
        boundKey = String(params[2])
        return { rowCount: 1, rows: [] }
      }
      if (/UPDATE request_finalize_journal/.test(text)) return { rowCount: 1, rows: [] }
      if (/FROM model_security_epoch/.test(text))
        return { rowCount: 1, rows: [{ epoch: String(opts.epoch ?? 9n) }] }
      throw new Error(`unhandled SQL: ${text}`)
    },
    release() {},
  } as unknown as PoolClient
  return { sql, pool: { async connect() { return client } } as unknown as Pool }
}
async function run(signer: AuthoritySigner, lease: string, now: number, opts: DbOpts = {}, key = TURN_KEY) {
  const db = fakePool(opts)
  const handler = makeTurnLeaseRenewHandler({ identityRepo, pgPool: db.pool, selfhostRemoteScopes: opts.selfhost,
    getSigner: () => signer, now: () => now })
  const req = new Req({
    turnKey: key,
    lease,
    ...(opts.remote !== undefined || opts.scope !== undefined
      ? { remote: opts.remote ?? opts.scope !== undefined }
      : {}),
  }); const res = new Res()
  await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse,
    { hostUuid: 'host-1', boundIp: '172.30.0.7' })
  return { res, sql: db.sql }
}
test('active exact dispatch recovers expired lease after 24h with strict legacy wire', async () => {
  const signer = AuthoritySigner.createEphemeral(); const initial = mint(signer)
  const now = ORIGINAL + 24 * 60 * 60_000
  const { res, sql } = await run(signer, initial.bundle.lease, now)
  assert.equal(res.statusCode, 200)
  const renewed = verifyTurnLease(res.json().lease, signer.publicKeyring(), now)
  assert.equal(renewed.expiresAt, now + TURN_LEASE_TTL_MS)
  assert.equal(renewed.authorityTurnId, initial.lease.authorityTurnId)
  assert.equal(renewed.originalIssuedAt, undefined)
  assert.deepEqual(Object.keys(JSON.parse(Buffer.from(res.json().lease, 'base64url').toString()).payload).sort(), LEGACY_KEYS)
  assert.equal(sql.some((q) => /FROM request_finalize_journal/.test(q.text)), false,
    'durably bound active dispatch survives journal GC and long tools')
  const dispatch = sql.find((q) => /FROM authority_turn_dispatches/.test(q.text))!
  assert.deepEqual(dispatch.params, [initial.lease.authorityTurnId, 42])
  assert.match(dispatch.text, /FOR UPDATE OF atd, td/)
  assert.equal(sql.at(-1)?.text, 'COMMIT')
})
test('consecutive renewals keep short windows without an absolute task deadline', async () => {
  const signer = AuthoritySigner.createEphemeral(); const initial = mint(signer)
  const first = await run(signer, initial.bundle.lease, ORIGINAL + 30 * 60_000)
  const now = ORIGINAL + 8 * 24 * 60 * 60_000
  const second = await run(signer, first.res.json().lease, now)
  assert.equal(second.res.statusCode, 200)
  assert.equal(verifyTurnLease(second.res.json().lease, signer.publicKeyring(), now).expiresAt, now + TURN_LEASE_TTL_MS)
})
test('nullable durable key binds once; a subsequent different key is rejected', async () => {
  const signer = AuthoritySigner.createEphemeral(); const initial = mint(signer)
  const { res, sql } = await run(signer, initial.bundle.lease, ORIGINAL + 60_000, { turnKey: null, matching: true })
  assert.equal(res.statusCode, 200)
  assert.ok(sql.some((q) => /UPDATE authority_turn_dispatches/.test(q.text) && /turn_key IS NULL/.test(q.text)))
  const other = await run(signer, initial.bundle.lease, ORIGINAL + 60_000, {}, 'd'.repeat(64))
  assert.equal(other.res.json().error.code, 'TURN_KEY_MISMATCH')
})
test('lease-only dispatch first binding works without a proxy journal', async () => {
  const signer = AuthoritySigner.createEphemeral()
  const { res, sql } = await run(signer, mint(signer).bundle.lease,
    ORIGINAL + 24 * 60 * 60_000, { turnKey: null })
  assert.equal(res.statusCode, 200)
  assert.ok(sql.some((q) => /UPDATE authority_turn_dispatches/.test(q.text)))
})
test('conflicting journal cannot first-bind a different durable turn key', async () => {
  const signer = AuthoritySigner.createEphemeral()
  const { res, sql } = await run(signer, mint(signer).bundle.lease, ORIGINAL + 60_000,
    { turnKey: null, conflicting: true })
  assert.equal(res.json().error.code, 'TURN_KEY_MISMATCH')
  assert.equal(sql.some((q) => /UPDATE authority_turn_dispatches/.test(q.text)), false)
})
test('expired historical journal without exact active dispatch cannot resurrect a turn', async () => {
  const signer = AuthoritySigner.createEphemeral()
  const { res } = await run(signer, mint(signer).bundle.lease, ORIGINAL + TURN_LEASE_TTL_MS + 1,
    { dispatch: false, matching: true })
  assert.equal(res.statusCode, 409)
  assert.equal(res.json().error.code, 'TURN_NOT_ACTIVE')
})
test('unexpired legacy Codex inflight journal can bind its first key', async () => {
  const signer = AuthoritySigner.createEphemeral()
  const { res, sql } = await run(signer, mint(signer).bundle.lease, ORIGINAL + 60_000,
    { dispatch: false, bindable: ['codex-1'] })
  assert.equal(res.statusCode, 200)
  assert.ok(sql.some((q) => /UPDATE request_finalize_journal/.test(q.text)))
})
test('terminal/waived/policy/container/model/attempt/fenced states cannot renew', async () => {
  const signer = AuthoritySigner.createEphemeral(); const initial = mint(signer)
  for (const [opts, code] of [
    [{ terminal: true }, 'TURN_FINALIZED'], [{ waived: true }, 'TURN_FINALIZED'],
    [{ epoch: 10n }, 'MODEL_CONFIG_CHANGED'], [{ status: 'terminal' }, 'TURN_NOT_ACTIVE'],
    [{ status: 'rejecting' }, 'TURN_NOT_ACTIVE'], [{ status: 'manual_reconcile' }, 'TURN_NOT_ACTIVE'],
    [{ containerId: 8 }, 'TURN_NOT_ACTIVE'], [{ canonicalModel: 'other' }, 'TURN_NOT_ACTIVE'],
    [{ dispatchAttemptNo: 2 }, 'TURN_NOT_ACTIVE'], [{ fenced: true }, 'TURN_NOT_ACTIVE'],
  ] as const) {
    const { res, sql } = await run(signer, initial.bundle.lease, ORIGINAL + 24 * 60 * 60_000, opts)
    assert.equal(res.statusCode, 409, inspect(opts))
    assert.equal(res.json().error.code, code, inspect(opts))
    assert.ok(sql.some((q) => q.text === 'ROLLBACK'))
  }
})
test('wrong signed container and forged expired lease are rejected before SQL', async () => {
  const signer = AuthoritySigner.createEphemeral(); const initial = mint(signer)
  const wrong = await run(signer, signer.signTurnLease({ ...initial.lease, containerId: 8 }),
    ORIGINAL + 24 * 60 * 60_000)
  assert.equal(wrong.res.json().error.code, 'LEASE_IDENTITY_MISMATCH')
  assert.equal(wrong.sql.length, 0)
  const wire = JSON.parse(Buffer.from(initial.bundle.lease, 'base64url').toString())
  wire.payload.uid = 43
  const forged = await run(signer, Buffer.from(JSON.stringify(wire)).toString('base64url'),
    ORIGINAL + 24 * 60 * 60_000)
  assert.equal(forged.res.json().error.code, 'LEASE_INVALID')
  assert.equal(forged.sql.length, 0)
})
test('legacy experimental originalIssuedAt is stripped while current short window rolls', async () => {
  const signer = AuthoritySigner.createEphemeral(); const initial = mint(signer)
  const { res } = await run(signer,
    signer.signTurnLease({ ...initial.lease, originalIssuedAt: ORIGINAL - 60_000 }),
    ORIGINAL + 24 * 60 * 60_000)
  assert.equal(res.statusCode, 200)
  assert.equal(verifyTurnLease(res.json().lease, signer.publicKeyring(),
    ORIGINAL + 24 * 60 * 60_000).originalIssuedAt, undefined)
})
test('cron-origin dispatch with null agent_container_id heals container binding and renews lease', async () => {
  const signer = AuthoritySigner.createEphemeral(); const initial = mint(signer)
  const now = ORIGINAL + 30 * 60_000
  const { res, sql } = await run(signer, initial.bundle.lease, now, { containerId: null })
  assert.equal(res.statusCode, 200)
  const renewed = verifyTurnLease(res.json().lease, signer.publicKeyring(), now)
  assert.equal(renewed.authorityTurnId, initial.lease.authorityTurnId)
  assert.equal(renewed.expiresAt, now + TURN_LEASE_TTL_MS)
  const heal = sql.find((q) => /UPDATE turn_dispatches td/.test(q.text))
  assert.ok(heal, 'heals null agent_container_id on turn_dispatches')
  assert.deepEqual(heal.params, [initial.lease.authorityTurnId, 42, 7])
  assert.equal(sql.at(-1)?.text, 'COMMIT')
})
test('reads model_security_epoch without FOR SHARE or FOR UPDATE row locks (OCV5-940)', async () => {
  const signer = AuthoritySigner.createEphemeral()
  const initial = mint(signer)
  const now = ORIGINAL + 30 * 60_000
  const db = fakePool()
  const origConnect = db.pool.connect.bind(db.pool)
  const poolWithReadOnlyEpochGuard = {
    async connect() {
      const client = await origConnect()
      const origQuery = client.query.bind(client)
      return {
        async query(raw: unknown, params?: unknown[]) {
          const text = (typeof raw === 'string' ? raw : (raw as { text: string }).text)
            .replace(/\s+/g, ' ')
            .trim()
          if (/FROM model_security_epoch/i.test(text) && /\bFOR\s+(SHARE|UPDATE)\b/i.test(text)) {
            throw new Error('permission denied for table model_security_epoch')
          }
          return origQuery(raw as string, params as unknown[])
        },
        release: () => client.release(),
      } as unknown as PoolClient
    },
  } as unknown as Pool
  const handler = makeTurnLeaseRenewHandler({
    identityRepo,
    pgPool: poolWithReadOnlyEpochGuard,
    getSigner: () => signer,
    now: () => now,
  })
  const req = new Req({ turnKey: TURN_KEY, lease: initial.bundle.lease })
  const res = new Res()
  await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse, {
    hostUuid: 'host-1',
    boundIp: '172.30.0.7',
  })
  assert.equal(res.statusCode, 200)
  const epochQuery = db.sql.find((q) => /FROM model_security_epoch/i.test(q.text))
  assert.ok(epochQuery, 'must query model_security_epoch')
  assert.doesNotMatch(epochQuery.text, /\bFOR\s+(SHARE|UPDATE)\b/i)
  assert.equal(epochQuery.text, 'SELECT epoch::text AS epoch FROM model_security_epoch WHERE id')
  const renewed = verifyTurnLease(res.json().lease, signer.publicKeyring(), now)
  assert.equal(renewed.expiresAt, now + TURN_LEASE_TTL_MS)
})

test('OCV5-1390: scoped remote renewal preserves signed epoch, never rebinds an old lease or widens other deployments', async () => {
  const signer = AuthoritySigner.createEphemeral()
  const initial = mint(signer)
  const now = ORIGINAL + 60_000
  const opts = { selfhost: true, epoch: 10n, scope: true }
  const renewed = await run(signer, initial.bundle.lease, now, opts)
  assert.equal(renewed.res.statusCode, 200)
  const lease = verifyTurnLease(renewed.res.json().lease, signer.publicKeyring(), now)
  assert.equal(lease.securityEpoch, 9)
  assert.equal(lease.authorityTurnId, initial.lease.authorityTurnId)
  assert.equal(lease.expiresAt, now + TURN_LEASE_TTL_MS)
  for (const [change, code] of [
    [{ scope: false }, 'REMOTE_LEASE_REVOKED'],
    [{ selfhost: false }, 'MODEL_CONFIG_CHANGED'],
    [{ turnKey: null }, 'MODEL_CONFIG_CHANGED'],
    [{ containerId: null }, 'MODEL_CONFIG_CHANGED'],
    [{ fenced: true }, 'TURN_NOT_ACTIVE'],
  ] as const) {
    const result = await run(signer, initial.bundle.lease, now, { ...opts, ...change })
    assert.equal(result.res.statusCode, 409)
    assert.equal(result.res.json().error.code, code)
    assert.equal(result.sql.at(-1)?.text, 'ROLLBACK')
  }
})

test('OCV5-1388: a plain active turn survives an unrelated selfhost epoch bump', async () => {
  const signer = AuthoritySigner.createEphemeral(); const initial = mint(signer)
  const now = ORIGINAL + 30 * 60_000
  const renewed = await run(signer, initial.bundle.lease, now, {
    selfhost: true,
    epoch: 10n,
    unrelatedScope: true,
  })
  assert.equal(renewed.res.statusCode, 200)
  const lease = verifyTurnLease(renewed.res.json().lease, signer.publicKeyring(), now)
  assert.equal(lease.securityEpoch, initial.lease.securityEpoch)
  assert.equal(lease.expiresAt, now + TURN_LEASE_TTL_MS)
  assert.equal(renewed.sql.some((q) => /FROM remote_lease_epoch_scope/.test(q.text)), true)

  const touched = await run(signer, initial.bundle.lease, now, {
    selfhost: true,
    epoch: 10n,
    unrelatedScope: false,
  })
  assert.equal(touched.res.statusCode, 409)
  assert.equal(touched.res.json().error.code, 'MODEL_CONFIG_CHANGED')
  assert.equal(touched.res.json().error.reason, 'turn_model_scope_touched_or_global_bump')
  assert.equal(touched.res.json().error.fromEpoch, 9)
  assert.equal(touched.res.json().error.currentEpoch, 10)
})

test('OCV5-1388: admitted remote turn survives consecutive unrelated epoch bumps, returns current securityEpoch, and surfaces structured 409 reason', async () => {
  const signer = AuthoritySigner.createEphemeral()
  const initial = mint(signer)
  const t1 = ORIGINAL + 25 * 60_000
  const r1 = await run(signer, initial.bundle.lease, t1, {
    selfhost: true,
    status: 'admitted',
    epoch: 10n,
    scope: true,
  })
  assert.equal(r1.res.statusCode, 200)
  assert.equal(r1.res.json().securityEpoch, 10)
  const lease1 = verifyTurnLease(r1.res.json().lease, signer.publicKeyring(), t1)
  assert.equal(lease1.securityEpoch, 9, 'signed envelope preserves admitted epoch for authority binding')

  const t2 = t1 + 25 * 60_000
  const r2 = await run(signer, r1.res.json().lease, t2, {
    selfhost: true,
    status: 'accepted',
    epoch: 11n,
    scope: true,
  })
  assert.equal(r2.res.statusCode, 200)
  assert.equal(r2.res.json().securityEpoch, 11)
  assert.equal(verifyTurnLease(r2.res.json().lease, signer.publicKeyring(), t2).expiresAt, t2 + TURN_LEASE_TTL_MS)

  const revoked = await run(signer, r2.res.json().lease, t2 + 60_000, {
    selfhost: true,
    status: 'accepted',
    epoch: 12n,
    scope: false,
  })
  assert.equal(revoked.res.statusCode, 409)
  assert.deepEqual(revoked.res.json().error, {
    code: 'REMOTE_LEASE_REVOKED',
    message: 'model security epoch changed',
    reason: 'remote_scope_touched_or_global_bump',
    fromEpoch: 9,
    currentEpoch: 12,
  })

  const disabled = await run(signer, initial.bundle.lease, t1, {
    selfhost: false,
    epoch: 10n,
    scope: true,
  })
  assert.equal(disabled.res.statusCode, 409)
  assert.equal(disabled.res.json().error.code, 'MODEL_CONFIG_CHANGED')
  assert.equal(disabled.res.json().error.reason, 'scoped_revalidation_disabled')
  assert.equal(disabled.res.json().error.fromEpoch, 9)
  assert.equal(disabled.res.json().error.currentEpoch, 10)
})

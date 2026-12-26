import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import test from 'node:test'
import type { Pool } from 'pg'
import { hashSecret, type ContainerIdentityRepo } from '../auth/containerIdentity.js'
import { signAccess } from '../auth/jwt.js'
import { resetPool, setPoolOverride } from '../db/index.js'
import {
  handleAdminAntigravityAccountPatch,
  handleAdminAntigravityAccountsList,
} from '../http/admin/antigravityAccounts.js'
import type { CommercialHttpDeps, RequestContext } from '../http/handlers.js'
import { requireUserVerifyDb } from '../http/requireUser.js'
import {
  admitActiveFileUser,
  admitContainerRequest,
  admitRequest,
  setVerifiedAdminForRequest,
} from '../middleware/requestAdmission.js'

test('container admission reads only this request header and always rechecks its listener binding', async () => {
  const secret = 'a'.repeat(64)
  const req = { headers: { authorization: 'Bearer oc-v3.12.' + secret } } as IncomingMessage
  const ctx = { hostUuid: 'local', boundIp: '127.0.0.2' }
  let checks = 0
  const repo: ContainerIdentityRepo = {
    async findActiveByHostAndBoundIp(host, ip) {
      checks++
      if (host !== 'local' || ip !== '127.0.0.2') return null
      return { id: 12, user_id: 91, host_uuid: host, bound_ip: ip, secret_hash: hashSecret(secret) }
    },
  }
  assert.equal((await admitContainerRequest(req, ctx, repo)).userId, 91)
  await assert.rejects(admitContainerRequest(req, { ...ctx, hostUuid: 'another' }, repo),
    { code: 'UNKNOWN_CONTAINER_IP' })
  await assert.rejects(admitContainerRequest(req, { ...ctx, boundIp: '127.0.0.3' }, repo),
    { code: 'UNKNOWN_CONTAINER_IP' })
  delete req.headers.authorization
  await assert.rejects(admitContainerRequest(req, ctx, repo), { code: 'BAD_TOKEN_FORMAT' })
  assert.equal(checks, 3)
})

test('file proxy policy preserves user-only DB semantics, original API and rejection identity', async () => {
  const failure = new Error('database unavailable')
  let attempts = 0
  const pool = {
    async query(sql: string, args: string[]) {
      assert.match(sql, /role = 'user'/)
      assert.match(sql, /status = 'active'/)
      assert.deepEqual(args, ['91'])
      attempts++
      if (attempts === 4) throw failure
      return attempts === 3 ? { rowCount: 0, rows: [] } : { rowCount: 1, rows: [{ id: '91' }] }
    },
  } as unknown as Pool
  assert.deepEqual(await requireUserVerifyDb('91', pool), { id: '91' })
  assert.equal(await admitActiveFileUser('91', pool), true)
  assert.equal(await admitActiveFileUser('91', pool), false)
  await assert.rejects(admitActiveFileUser('91', pool), e => e === failure)
})

test('admin-live never inherits the router handoff; admin-read does not query the DB', async t => {
  let reads = 0
  setPoolOverride({
    async query() {
      reads++
      return { rows: [{ role: 'user', status: 'active' }] }
    },
    async end() {},
  } as unknown as Pool)
  t.after(resetPool)
  const deps = { jwtSecret: 'admission-test-only'.repeat(3) }
  const { token } = await signAccess({ sub: '91', role: 'admin' }, deps.jwtSecret)
  const req = { headers: { authorization: 'Bearer ' + token } } as IncomingMessage
  setVerifiedAdminForRequest(req, { id: '17', role: 'admin', jti: 'handoff' })
  assert.equal((await admitRequest('admin-read', req, deps)).id, '91')
  assert.equal(reads, 0)
  await assert.rejects(admitRequest('admin-live', req, deps),
    { status: 403, message: 'admin role revoked in DB' })
  assert.equal(reads, 1)
})

test('handler injection sees the same request exactly once, before parsing or falling back', async () => {
  const failure = new Error('injected denial')
  const req = { headers: {} } as IncomingMessage
  const deps = { jwtSecret: 'fixture' } as CommercialHttpDeps
  let attempts = 0
  const overrides = {
    async verifyAdmin(request: IncomingMessage, secret: string | Uint8Array): Promise<never> {
      assert.equal(request, req)
      assert.equal(secret, deps.jwtSecret)
      attempts++
      throw failure
    },
  }
  for (const run of [handleAdminAntigravityAccountsList, handleAdminAntigravityAccountPatch]) {
    await assert.rejects(run(req, {} as ServerResponse, {} as RequestContext, deps, overrides), e => e === failure)
    await assert.rejects(run(req, {} as ServerResponse, {} as RequestContext, deps), { status: 401 })
  }
  assert.equal(attempts, 2)
})

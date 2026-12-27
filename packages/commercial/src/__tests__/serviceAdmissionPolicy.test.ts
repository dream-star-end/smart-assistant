import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import test from 'node:test'
import type { Pool } from 'pg'
import { requireAdmin, requireAdminVerifyDb } from '../admin/requireAdmin.js'
import { hashSecret, type ContainerIdentityRepo } from '../auth/containerIdentity.js'
import { signAccess } from '../auth/jwt.js'
import { IdentityError, makeContainerIdentityStrategy } from '../auth/proxyIdentity.js'
import { admitClaims } from '../auth/requestIdentity.js'
import { admitRequest } from '../auth/userAdmission.js'
import type { PricingCache } from '../billing/pricing.js'
import { resetPool, setPoolOverride } from '../db/index.js'
import { requireAuth } from '../http/auth.js'
import {
  handleAdminMarketplaceAiReviews,
  handleAdminMarketplaceFeatured,
  handleAdminMarketplaceFunnel,
  handleAdminMarketplacePending,
  handleAdminMarketplaceReview,
  handleAdminMarketplaceReviewBatch,
  handleAdminMarketplaceRevoke,
} from '../marketplace/marketplaceRoutes.js'
import { admitRequest as admitHttp, setVerifiedAdminForRequest } from '../middleware/requestAdmission.js'

const deps = { jwtSecret: 'service-admission-fixture'.repeat(2) }

test('claim-only routes accept a bearer, never the marketplace session cookie or router handoff', async () => {
  const { token } = await signAccess({ sub: '31', role: 'user' }, deps.jwtSecret)
  const req = { headers: { cookie: `oc_session=${token}` } } as IncomingMessage
  setVerifiedAdminForRequest(req, { id: '7', role: 'admin', jti: 'handoff' })
  assert.equal(admitHttp, admitRequest)
  await assert.rejects(admitClaims('signed-in', req, deps.jwtSecret), { status: 401 })
  req.headers.authorization = `Bearer ${token}`
  const user = await requireAuth(req, deps.jwtSecret)
  assert.equal(user.id, '31')
  assert.deepEqual(await admitHttp('signed-in', req, deps), user)
  await assert.rejects(admitClaims('admin-read', req, deps.jwtSecret), { status: 403 })
  await assert.rejects(requireAdmin(req, deps.jwtSecret), { status: 403 })
  assert.throws(() => admitClaims('other' as never, req, deps.jwtSecret), TypeError)
})

test('every marketplace admin route rechecks the live role before parsing or acting', async t => {
  const { token } = await signAccess({ sub: '71', role: 'admin' }, deps.jwtSecret)
  const req = { headers: { authorization: `Bearer ${token}` } } as IncomingMessage
  setVerifiedAdminForRequest(req, { id: '7', role: 'admin', jti: 'handoff' })
  let reads = 0
  setPoolOverride({
    async query(sql: string, args: string[]) {
      assert.equal(sql, 'SELECT role, status FROM users WHERE id = $1')
      assert.deepEqual(args, ['71'])
      reads++
      return { rows: [{ role: reads === 1 ? 'admin' : 'user', status: 'active' }] }
    },
    async end() {},
  } as unknown as Pool)
  t.after(resetPool)
  assert.equal((await requireAdmin(req, deps.jwtSecret)).id, '71')
  assert.equal(reads, 0)
  assert.equal((await requireAdminVerifyDb(req, deps.jwtSecret)).id, '71')
  const routes = [
    handleAdminMarketplaceFunnel, handleAdminMarketplacePending, handleAdminMarketplaceAiReviews,
    handleAdminMarketplaceReview, handleAdminMarketplaceReviewBatch,
    handleAdminMarketplaceRevoke, handleAdminMarketplaceFeatured,
  ]
  for (const route of routes) {
    await assert.rejects(route(req, {} as ServerResponse, deps), {
      status: 403, message: 'admin role revoked in DB',
    })
  }
  assert.equal(reads, 1 + routes.length)
})

test('proxy admission uses the current listener and repo and counts successful requests only', async () => {
  const secret = 'a'.repeat(64)
  const req = { headers: { authorization: `Bearer oc-v3.12.${secret}` } } as IncomingMessage
  const ctx = { hostUuid: 'local', boundIp: '127.0.0.2' }
  const recorded: string[] = []
  let repo: ContainerIdentityRepo = {
    async findActiveByHostAndBoundIp(host, ip) {
      if (host !== ctx.hostUuid || ip !== ctx.boundIp) return null
      return { id: 12, user_id: 91, host_uuid: host, bound_ip: ip, secret_hash: hashSecret(secret) }
    },
  }
  const strategy = makeContainerIdentityStrategy({
    get repo() { return repo },
    pricing: {} as PricingCache,
    loadUserModelAuthz: async () => { throw new Error('unexpected model authorization') },
    recordHostRequest: host => recorded.push(host),
  })
  assert.deepEqual(await strategy.resolve(req, ctx), { uid: 91n, containerId: 12n })
  await assert.rejects(strategy.resolve(req, { ...ctx, hostUuid: 'other' }),
    err => err instanceof IdentityError && err.code === 'UNKNOWN_CONTAINER_IP')
  const failure = new Error('repository unavailable')
  repo = { async findActiveByHostAndBoundIp() { throw failure } }
  await assert.rejects(strategy.resolve(req, ctx), err => err === failure)
  assert.deepEqual(recorded, [ctx.hostUuid])
})

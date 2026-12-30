import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import type { Pool } from 'pg'
import { signAccess } from '../auth/jwt.js'
import { dispatchConnectorsRoute } from '../connectors/handlers.js'
import { resetPool, setPoolOverride } from '../db/index.js'
import { handleAdminFlowPoolPatch, handleAdminPoolKeyCreate, handleAdminPoolKeyPatch } from '../http/admin/pools.js'
import { handleAdminPreviewSetting, handleAdminPutSetting, handleAdminRollbackSetting } from '../http/admin/settings.js'
import type { CommercialHttpDeps, RequestContext } from '../http/handlers.js'
import { handleAdminMarketplaceFeatured, handleAdminMarketplaceRevoke } from '../marketplace/marketplaceRoutes.js'
import { handleImportResearchIds } from '../research/libraryRoutes.js'

const jwtSecret = 'commercial-http-admission-order-test-only'
const deps = { jwtSecret } as CommercialHttpDeps
const ctx = {} as RequestContext
const res = {} as ServerResponse

function request(method: string, url: string, token?: string, body: unknown = {}): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    method, url, headers: token ? { authorization: 'Bearer ' + token } : {},
  }) as unknown as IncomingMessage
}

test('admin setting endpoints validate decimal epochs and reject stale preview, write and rollback', async t => {
  const statements: string[] = []
  const query = async (sql: string) => {
    statements.push(sql)
    if (sql.includes('SELECT role, status FROM users')) return { rows: [{ role: 'admin', status: 'active' }] }
    if (sql.includes('FROM config_sync_epoch')) return { rows: [{ epoch: '2' }] }
    return { rows: [] }
  }
  setPoolOverride({
    query,
    async connect() { return { query, release() {} } },
    async end() {},
  } as unknown as Pool)
  t.after(resetPool)
  const { token } = await signAccess({ sub: '77', role: 'admin' }, jwtSecret)
  const path = '/api/admin/settings/experience_guard_bash_count'
  for (const [run, method, suffix] of [
    [handleAdminPreviewSetting, 'POST', '/preview'],
    [handleAdminPutSetting, 'PUT', ''],
    [handleAdminRollbackSetting, 'POST', '/rollback'],
  ] as const) {
    const invoke = (expectedEpoch: unknown) =>
      run(request(method, path + suffix, token, { value: 120, mode: 'default', expectedEpoch }), res, ctx, deps)
    for (const epoch of [null, 0, '01', ' 1', '-2', '2e1', '9223372036854775808']) {
      await assert.rejects(invoke(epoch), { status: 400, code: 'VALIDATION' })
    }
    await assert.rejects(invoke('1'), { status: 409, code: 'CONFIG_EPOCH_CONFLICT' })
  }
  assert.equal(statements.filter(sql => sql === 'ROLLBACK').length, 2)
  assert.equal(statements.some(sql => /^(?:INSERT|UPDATE|DELETE|COMMIT)\b/.test(sql.trim())), false)
})

test('connector routing precedes auth; every protected action verifies before body or business IO', async t => {
  setPoolOverride({ query: () => assert.fail('unexpected DB query'), async end() {} } as unknown as Pool)
  t.after(resetPool)
  const confirm = '00000000-0000-0000-0000-000000000001'
  const routes: Array<[string, string, number]> = [
    ['GET', '', 401], ['POST', '/openapi/preview', 401], ['POST', '/webdav', 401],
    ['POST', '/feishu/oauth/start', 401], ['PATCH', '/github', 401], ['DELETE', '/12', 401],
    ['GET', '/confirmations/' + confirm, 401], ['POST', '/confirmations/' + confirm + '/approve', 401],
    ['GET', '/declarative/catalog', 401], ['GET', '/declarative/management', 401],
    ['POST', '/declarative/bind', 401], ['POST', '/declarative/oauth/start', 401],
    ['GET', '/declarative/connections', 401], ['PATCH', '/declarative/connections/bad-id', 401],
    ['DELETE', '/declarative/connections/3', 401], ['POST', '/declarative/connections/3/probe', 401],
    ['GET', '/confirmations/bad-id', 404], ['POST', '/declarative/catalog', 404],
    ['POST', '/oauth/callback', 405], ['GET', '/openapi/preview', 405],
  ]
  for (const [method, suffix, status] of routes) {
    const req = request(method, '/api/connectors' + suffix)
    await assert.rejects(dispatchConnectorsRoute(req, res, ctx, deps), { status }, method + ' ' + suffix)
    assert.equal(req.readableDidRead, false)
  }
  const { token } = await signAccess({ sub: '77', role: 'user' }, jwtSecret)
  const req = request('PATCH', '/api/connectors/declarative/connections/bad-id', token)
  await assert.rejects(dispatchConnectorsRoute(req, res, ctx, deps), { status: 404, code: 'CONNECTION_NOT_FOUND' })
})

test('library rejects the wrong method first and never falls back from a failed injected authenticator', async () => {
  let attempts = 0
  const failure = new Error('inactive')
  const auth = { jwtSecret, authenticate: async () => { attempts++; throw failure } }
  const { token } = await signAccess({ sub: '77', role: 'user' }, jwtSecret)
  await assert.rejects(handleImportResearchIds(request('GET', '/', token), res, ctx, auth), { status: 405 })
  assert.equal(attempts, 0)
  await assert.rejects(handleImportResearchIds(request('POST', '/', token), res, ctx, auth), err => err === failure)
  assert.equal(attempts, 1)
})

test('direct admin operations recheck DB role on each invocation before validation, reads or writes', async t => {
  let checks = 0
  setPoolOverride({
    async query(sql: string, params: unknown[]) {
      assert.match(sql, /SELECT role, status FROM users/)
      assert.deepEqual(params, ['77'])
      checks++
      return { rows: [{ role: checks === 1 ? 'admin' : 'user', status: 'active' }] }
    },
    async end() {},
  } as unknown as Pool)
  t.after(resetPool)
  const { token } = await signAccess({ sub: '77', role: 'admin' }, jwtSecret)
  const req = request('POST', '/not-a-resource', token)
  await assert.rejects(handleAdminPreviewSetting(req, res, ctx, deps), { status: 404 })
  for (const run of [
    handleAdminPreviewSetting, handleAdminRollbackSetting, handleAdminPutSetting,
    handleAdminFlowPoolPatch, handleAdminPoolKeyCreate, handleAdminPoolKeyPatch,
  ]) {
    await assert.rejects(run(req, res, ctx, deps), { status: 403, message: 'admin role revoked in DB' })
  }
  for (const run of [handleAdminMarketplaceRevoke, handleAdminMarketplaceFeatured]) {
    await assert.rejects(run(req, res, deps), { status: 403, message: 'admin role revoked in DB' })
  }
  assert.equal(checks, 9)
  assert.equal(req.readableDidRead, false)
})

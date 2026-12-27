import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, request, type Server } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { z } from 'zod'
import type { SystemActionDetail, SystemActionExecutor } from '@openclaude/protocol'
import { SystemActionStore } from '../../../storage/src/systemActions.js'
import { makeSystemActionsBrowserHandler } from '../system-assistant/browserHttp.js'
import { decodeConfirmationOrigin } from '../system-assistant/personalConfirmationOrigin.js'
import { SystemOperationRegistry } from '../system-assistant/operations.js'
import { SystemActionsService } from '../system-assistant/service.js'
import { signAccess, issueRefresh } from '../auth/jwt.js'
import { HttpError } from '../http/util.js'
import type { QueryRunner } from '../db/queries.js'
const origin = 'https://synthetic-browser.example'
const secret = 'synthetic-system-actions-http-secret-only'
async function fixture(t: import('node:test').TestContext, options: {
  executor?: SystemActionExecutor; owner?: string; uncertain?: boolean
  userId?: string; role?: 'user' | 'admin'; operation?: string
  personalConfirmationOrigin?: () => Promise<string | null>
} = {}) {
  let effects = 0
  let active = true
  let deleted = false
  let receiptReady = false
  let lookups = 0
  const refresh = issueRefresh()
  const family = randomUUID()
  const userId = options.userId ?? '765'
  const role = options.role ?? 'user'
  const operation = options.operation ?? 'fixture.notification'
  const access = await signAccess({ sub: userId, role }, secret)
  const ledger = new SystemActionStore({ dbPath: join(mkdtempSync(join(tmpdir(), 'oc-system-http-')), 'actions.db'), key: randomBytes(32) })
  t.after(() => ledger.close())
  const schema = z.object({ enabled: z.boolean() }).strict()
  const registry = new SystemOperationRegistry([{
    id: operation, version: 1, title: '隔离通知设置', topic: 'preferences', effect: 'write', executor: options.executor ?? 'master', roles: [role],
    input: { enabled: 'boolean' }, schema, frozenSchema: schema, authorize: async () => {}, authorizeExecution: async () => {},
    prepare: async (_actor, args) => ({ args, resourceKey: 'fixture-preferences', expectedVersion: '1', preview: {
      title: '隔离通知设置', description: '只修改本测试的内存计数。', scope: '独立测试', before: [], after: [], destructive: false,
      consequences: ['不登录产品、不发送消息、不访问真实账号。'], price: { kind: 'none', label: '无费用' },
    } }),
    execute: async () => { effects++; if (options.uncertain) throw new Error('synthetic lost effect reply'); return { summary: '隔离操作完成', completion: 'done' } },
  }])
  const service = new SystemActionsService(ledger, registry, randomUUID(), async binding => {
    lookups++; assert.equal(binding.userId, userId); assert.match(binding.requestHash!, /^[a-f0-9]{64}$/)
    return receiptReady ? { summary: '已核对隔离回执', completion: 'done' } : null
  })
  const proposal = await service.prepare({ userId: options.owner ?? userId, role, sessionId: 'synthetic-session', agentId: 'main' }, operation, { enabled: false }, randomUUID())
  const runner = { async query(sql: string, params: unknown[]) {
    assert.ok(sql.trimStart().startsWith('SELECT '))
    if (sql.includes('refresh_tokens')) {
      assert.deepEqual(params, [refresh.hash, userId])
      return { rows: active && !deleted ? [{ id: userId, role, refresh_session_id: '17', refresh_family_id: family }] : [] }
    }
    assert.deepEqual(params, [userId])
    return { rows: active && (!deleted || !sql.includes('deleted_at IS NULL')) ? [{ role }] : [] }
  } } as unknown as QueryRunner
  const handle = makeSystemActionsBrowserHandler({ service, runner, jwtSecret: secret, firstPartyOrigin: origin, personalConfirmationOrigin: options.personalConfirmationOrigin })
  const server: Server = createServer((req, res) => { void handle(req, res).catch(e => {
    res.statusCode = e instanceof HttpError ? e.status : 500
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ error: { code: e instanceof HttpError ? e.code : 'INTERNAL' } }))
  }) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  const port = address.port
  t.after(async () => { await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())) })
  async function call<T = SystemActionDetail>(path: string, body?: unknown, options: { token?: string; cookie?: boolean; origin?: string; site?: string } = {}) {
    const method = body === undefined ? 'GET' : 'POST'
    return await new Promise<{ status: number; body: T; cache: string | undefined }>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path, method, headers: {
        authorization: `Bearer ${options.token ?? access.token}`,
        ...(options.cookie === false ? {} : { cookie: `oc_rt=${refresh.token}` }),
        origin: options.origin ?? origin, 'sec-fetch-site': options.site ?? 'same-origin', 'content-type': 'application/json',
      } }, res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(chunk)); res.on('end', () => {
          try { resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString('utf8')), cache: res.headers['cache-control'] }) } catch (e) { reject(e) }
        })
      })
      req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body))
    })
  }
  const read = `/api/me/system-actions/${proposal.id}`
  const write = `/api/auth/system-actions/${proposal.id}`
  return { call, read, write, id: proposal.id, effects: () => effects, lookups: () => lookups, publishReceipt: () => { receiptReady = true }, deactivate: () => { active = false }, softDelete: () => { deleted = true } }
}
const personal = 'https://current-synthetic.trycloudflare.com'
const reverify = { role: 'admin' as const, userId: '3', operation: 'admin.pools.antigravity-reverify' }
test('the independent origin pin expires on a new systemd invocation and rejects non-canonical origins', () => {
  const invocation = 'b'.repeat(32)
  const pin = (value: string) => JSON.stringify({ invocation, origin: value })
  assert.equal(decodeConfirmationOrigin(pin(personal), invocation), personal)
  assert.equal(decodeConfirmationOrigin(pin(personal), 'c'.repeat(32)), null)
  assert.equal(decodeConfirmationOrigin('bad pin', invocation), null)
  for (const bad of [origin, 'https://*.trycloudflare.com', personal + '/path', personal + ':443',
    personal + '.example', personal.replace('https:', 'http:'), personal + '?test', personal + '\n']) {
    assert.equal(decodeConfirmationOrigin(pin(bad), invocation), null)
  }
})

test('only the exact live owner origin may confirm the review, with the original browser proof and nonce', async t => {
  let pin: string | null = personal
  const f = await fixture(t, { ...reverify, personalConfirmationOrigin: async () => pin })
  const input = { deviceId: randomUUID(), previewHash: (await f.call(f.read)).body.previewHash }
  const path = f.write + '/challenge'
  for (const headers of [
    { origin: 'https://other.trycloudflare.com' }, { origin: personal, cookie: false },
    { origin: personal, site: 'cross-site' },
  ]) assert.equal((await f.call(path, input, headers)).status, 403)
  const browser = { origin: personal }
  const challenge = await f.call<{ nonce: string }>(path, input, browser)
  assert.equal(challenge.status, 200)
  assert.equal((await f.call(f.read)).body.replySessionId, 'synthetic-session')
  assert.equal((challenge.body as { detail?: SystemActionDetail }).detail?.replySessionId, 'synthetic-session')
  const proof = { ...input, nonce: challenge.body.nonce }
  const confirm = f.write + '/confirm'
  assert.equal((await f.call(confirm, proof, { ...browser, cookie: false })).status, 403)
  pin = null
  assert.equal((await f.call(confirm, proof, browser)).status, 403)
  assert.equal(f.effects(), 0)
  pin = personal
  assert.equal((await f.call(confirm, proof, browser)).body.state, 'succeeded')
  assert.equal((await f.call(confirm, proof, browser)).body.state, 'succeeded')
  assert.equal((await f.call(f.read)).body.replySessionId, undefined)
  assert.equal(f.effects(), 1)
})

test('the pinned personal site keeps the same owner and role rules as the canonical site', async t => {
  const yes = { personalConfirmationOrigin: async () => personal }
  // The admin-domain policy rejects a non-admin before a browser card can even be created.
  await assert.rejects(fixture(t, { ...reverify, ...yes, role: 'user' }), { code: 'FORBIDDEN' })
  const standard = await fixture(t)
  const missing = { deviceId: randomUUID(), previewHash: (await standard.call(standard.read)).body.previewHash }
  assert.equal((await standard.call(standard.write + '/challenge', missing, { origin: personal })).status, 403)
  assert.equal((await standard.call(standard.write + '/challenge', missing)).status, 200)
  assert.equal(standard.effects(), 0)
  const f = await fixture(t, yes)
  const input = { deviceId: randomUUID(), previewHash: (await f.call(f.read)).body.previewHash }
  const browser = { origin: personal }
  const challenge = await f.call<{ nonce: string }>(f.write + '/challenge', input, browser)
  assert.equal(challenge.status, 200)
  const proof = { ...input, nonce: challenge.body.nonce }
  assert.equal((await f.call(f.write + '/confirm', proof, browser)).body.state, 'succeeded')
  assert.equal(f.effects(), 1)
  const foreign = await fixture(t, { ...yes, owner: '766' })
  assert.equal((await foreign.call(foreign.write + '/challenge', input, browser)).status, 404)
  assert.equal(foreign.effects(), 0)
})
test('only the real browser proof can approve; replay returns the original single effect and owner receipt', async t => {
  const f = await fixture(t)
  const deviceId = randomUUID()
  const detail = await f.call(f.read)
  assert.equal(detail.status, 200); assert.equal(detail.cache, 'no-store'); assert.equal(detail.body.state, 'prepared')
  assert.equal('args' in detail.body, false); assert.equal('nonce' in detail.body, false)
  assert.equal(detail.body.replySessionId, 'synthetic-session')
  assert.equal(detail.body.replyAgentId, 'main')
  const plainResult = await f.call(f.read + '/result')
  assert.equal(plainResult.status, 200)
  assert.equal('replySessionId' in plainResult.body || 'replyAgentId' in plainResult.body, false)
  const input = { deviceId, previewHash: detail.body.previewHash }
  assert.equal((await f.call(`${f.write}/challenge`, input, { cookie: false })).status, 403)
  assert.equal((await f.call(`${f.write}/challenge`, { ...input, args: { enabled: true } })).status, 400)
  const challenge = await f.call<{ nonce: string }>(`${f.write}/challenge`, input)
  assert.equal(challenge.status, 200)
  const proof = { ...input, nonce: challenge.body.nonce }
  assert.equal((await f.call(`${f.write}/confirm`, proof, { cookie: false })).status, 403)
  assert.equal(f.effects(), 0)
  const done = await f.call(`${f.write}/confirm`, proof)
  assert.equal(done.status, 200); assert.equal(done.body.state, 'succeeded')
  assert.equal((await f.call(`${f.write}/confirm`, proof)).body.state, 'succeeded')
  assert.equal(f.effects(), 1)
  assert.equal((await f.call(`${f.read}/result`)).body.result?.completion, 'done')
})
test('refreshing access identity invalidates the old sheet and requires a newly fetched challenge', async t => {
  const f = await fixture(t)
  const deviceId = randomUUID()
  const detail = await f.call(f.read)
  const input = { deviceId, previewHash: detail.body.previewHash }
  const old = await f.call<{ nonce: string }>(`${f.write}/challenge`, input)
  const fresh = await signAccess({ sub: '765', role: 'user' }, secret)
  const stale = await f.call(`${f.write}/confirm`, { ...input, nonce: old.body.nonce }, { token: fresh.token })
  assert.equal(stale.status, 409); assert.equal(f.effects(), 0)
  const next = await f.call<{ nonce: string }>(`${f.write}/challenge`, input, { token: fresh.token })
  assert.equal((await f.call(`${f.write}/confirm`, { ...input, nonce: next.body.nonce }, { token: fresh.token })).body.state, 'succeeded')
  assert.equal(f.effects(), 1)
})
test('inactive accounts and altered privileged route/body data never execute', async t => {
  const f = await fixture(t)
  assert.equal((await f.call(`${f.write}/confirm`, { userId: '765', operationId: 'fixture.notification' })).status, 400)
  assert.equal((await f.call(`${f.write}/execute`, {})).status, 404)
  assert.equal((await f.call(f.read.replace(f.id, randomUUID()))).status, 404)
  f.deactivate()
  assert.equal((await f.call(f.read)).status, 403)
  assert.equal((await f.call(`${f.write}/deny`, {})).status, 403)
  assert.equal(f.effects(), 0)
})

for (const executor of ['browser', 'control'] as const) test(`the master browser route does not release an unimplemented ${executor} executor`, async t => {
  const f = await fixture(t, { executor })
  const detail = await f.call(f.read)
  assert.equal(detail.status, 200)
  assert.equal('replySessionId' in detail.body || 'replyAgentId' in detail.body, false)
  const input = { deviceId: randomUUID(), previewHash: detail.body.previewHash }
  assert.equal((await f.call(`${f.write}/challenge`, input)).status, 503)
  assert.equal((await f.call(`${f.write}/confirm`, { ...input, nonce: 'a'.repeat(43) })).status, 503)
  assert.equal(f.effects(), 0)
})
test('an existing proposal belonging to a synthetic other owner is indistinguishable from a missing proposal', async t => {
  // Isolated ledger row only: this ID is never looked up in the product database.
  const f = await fixture(t, { owner: '8000000000000000000' })
  const actual = await f.call(f.read)
  const absent = await f.call(f.read.replace(f.id, randomUUID()))
  assert.equal(actual.status, 404); assert.deepEqual(actual.body, absent.body)
  assert.equal((await f.call(`${f.write}/deny`, {})).status, 404)
  assert.equal(f.effects(), 0)
})

test('soft-deleted active accounts cannot read an existing proposal preview or result', async t => {
  const f = await fixture(t)
  assert.equal((await f.call(f.read)).status, 200)
  f.softDelete()
  assert.equal((await f.call(f.read)).status, 403)
  assert.equal((await f.call(`${f.read}/result`)).status, 403)
  assert.equal(f.effects(), 0)
})
test('receipt reconciliation requires an independent browser gesture and never calls the business executor', async t => {
  const f = await fixture(t, { uncertain: true })
  const detail = await f.call(f.read)
  const input = { deviceId: randomUUID(), previewHash: detail.body.previewHash }
  const challenge = await f.call<{ nonce: string }>(`${f.write}/challenge`, input)
  assert.equal((await f.call(`${f.write}/confirm`, { ...input, nonce: challenge.body.nonce })).body.state, 'unknown')
  assert.equal(f.effects(), 1)
  assert.equal((await f.call(`${f.write}/reconcile`, {}, { cookie: false })).status, 403)
  assert.equal((await f.call(`${f.write}/reconcile`, { result: { completion: 'done' } })).status, 400)
  assert.equal(f.lookups(), 0)
  assert.equal((await f.call(`${f.write}/reconcile`, {})).body.state, 'unknown')
  f.publishReceipt()
  assert.equal((await f.call(`${f.write}/reconcile`, {})).body.state, 'succeeded')
  assert.equal((await f.call(`${f.write}/reconcile`, {})).body.state, 'succeeded')
  assert.equal(f.lookups(), 2)
  assert.equal(f.effects(), 1)
})
test('prepared, foreign and inactive records cannot invoke receipt reconciliation', async t => {
  const own = await fixture(t)
  assert.equal((await own.call(`${own.write}/reconcile`, {})).body.state, 'prepared')
  assert.equal(own.lookups(), 0)
  own.deactivate()
  assert.equal((await own.call(`${own.write}/reconcile`, {})).status, 403)
  const foreign = await fixture(t, { owner: '8000000000000000000' })
  assert.equal((await foreign.call(`${foreign.write}/reconcile`, {})).status, 404)
  assert.equal(foreign.lookups(), 0)
})

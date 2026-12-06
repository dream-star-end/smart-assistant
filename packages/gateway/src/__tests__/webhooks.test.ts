import * as assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { HIDDEN_SYSTEM_AGENT_IDS } from '../agentVisibility.js'
import {
  _handleWebhook,
  _handleWebhooksApi,
  _handleWebhookTest,
  type CronTaskWebhookHost,
} from '../cronTaskWebhook.js'
import { eventBus } from '../eventBus.js'
import { dispatchRoutes } from '../routes/routeTable.js'
import { WORKSPACE_API_ROUTES, type WorkspaceApiRoutesIo } from '../routes/workspaceApi.js'
import {
  MAX_WEBHOOK_LOGS,
  WebhookRouter,
  WebhookValidationError,
  resolveTemplate,
  summarizeWebhookPayload,
} from '../webhooks.js'

function makeReq(opts: {
  method: string
  headers?: Record<string, string>
  body?: string
}): IncomingMessage {
  const req = Readable.from(opts.body ? [Buffer.from(opts.body, 'utf8')] : []) as Readable & {
    method: string
    headers: Record<string, string>
  }
  req.method = opts.method
  req.headers = opts.headers ?? {}
  return req as unknown as IncomingMessage
}

function makeRes() {
  const res = new EventEmitter() as EventEmitter & {
    statusCode: number
    body: unknown
    errorMsg?: string
  }
  res.statusCode = 200
  res.body = null
  return res as unknown as ServerResponse & {
    statusCode: number
    body: any
    errorMsg?: string
  }
}

function makeHost(webhookRouter: WebhookRouter): CronTaskWebhookHost {
  return {
    webhookRouter,
    readBody: async (req: IncomingMessage) => {
      const chunks: Buffer[] = []
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
      }
      return Buffer.concat(chunks).toString('utf8')
    },
    sendJson: (res: ServerResponse, code: number, body: unknown) => {
      ;(res as any).statusCode = code
      ;(res as any).body = body
    },
    sendError: (res: ServerResponse, code: number, msg: string) => {
      ;(res as any).statusCode = code
      ;(res as any).body = { error: msg }
      ;(res as any).errorMsg = msg
    },
  } as unknown as CronTaskWebhookHost
}

describe('WebhookRouter', () => {
  let tmpDir: string
  let filePath: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'oc-webhooks-test-'))
    filePath = join(tmpDir, 'webhooks.yaml')
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('creates, gets, lists, updates, rotates secret, and removes webhooks with defaults and validation', async () => {
    const router = new WebhookRouter(filePath)
    await router.load()

    const created = await router.create({
      label: 'GitHub Push',
      description: 'Notify on push',
      prompt: 'Repo {{repository.full_name}} pushed',
    })
    assert.match(created.id, /^wh_[0-9a-f]{12}$/)
    assert.match(created.secret ?? '', /^whsec_[0-9a-f]{32}$/)
    assert.equal(created.label, 'GitHub Push')
    assert.equal(created.description, 'Notify on push')
    assert.equal(created.requireSignature, false)
    assert.equal(created.enabled, true)
    assert.equal(created.deliver, 'webchat')
    assert.equal(created.agent, 'main')
    assert.equal(created.fireCount, 0)
    assert.equal(created.endpoint, `/api/webhooks/${created.id}`)
    assert.equal(typeof created.createdAt, 'number')
    assert.equal(typeof created.updatedAt, 'number')

    // Validation failures
    await assert.rejects(
      () => router.create({ prompt: '   ' }),
      (err: unknown) => err instanceof WebhookValidationError && err.status === 400,
    )
    await assert.rejects(
      () => router.create({ id: 'x', prompt: 'too short id' }),
      (err: unknown) => err instanceof WebhookValidationError && err.status === 400,
    )
    await assert.rejects(
      () => router.create({ id: 'bad/id', prompt: 'slash id' }),
      (err: unknown) => err instanceof WebhookValidationError && err.status === 400,
    )
    await assert.rejects(
      () => router.create({ id: created.id, prompt: 'dup id' }),
      (err: unknown) => err instanceof WebhookValidationError && err.status === 409,
    )
    await assert.rejects(
      () => router.create({ prompt: 'bad deliver', deliver: 'slack' as any }),
      (err: unknown) => err instanceof WebhookValidationError && err.status === 400,
    )

    // Update + rotateSecret + disable
    const oldSecret = created.secret
    const updated = await router.update(created.id, {
      label: 'Renamed Hook',
      deliver: 'local',
      enabled: false,
      requireSignature: true,
      rotateSecret: true,
    })
    assert.ok(updated)
    assert.equal(updated.label, 'Renamed Hook')
    assert.equal(updated.deliver, 'local')
    assert.equal(updated.enabled, false)
    assert.equal(updated.requireSignature, true)
    assert.notEqual(updated.secret, oldSecret)
    assert.match(updated.secret ?? '', /^whsec_[0-9a-f]{32}$/)

    // get() finds disabled, find() does not
    assert.equal(router.get(created.id)?.id, created.id)
    assert.equal(router.find(created.id), null)

    // Missing update returns null
    assert.equal(await router.update('nonexistent', { label: 'x' }), null)

    // Remove
    assert.equal(await router.remove(created.id), true)
    assert.equal(await router.remove(created.id), false)
    assert.deepEqual(router.list(), [])
  })

  it('persists metadata and runtime state across reload and refuses corrupt YAML overwrite', async () => {
    const router = new WebhookRouter(filePath)
    await router.load()
    const wh = await router.create({
      id: 'deploy-hook',
      label: 'Deploy Hook',
      description: 'Prod deploys',
      prompt: 'Deploy {{env}}',
      deliver: 'local',
    })

    const res = await router.process(router.find(wh.id)!, JSON.stringify({ env: 'prod' }))
    assert.equal(res.ok, true)
    await router.recordExecutionResult(wh.id, 'error', 'agent crashed')

    // Reload from disk in fresh router
    const reloaded = new WebhookRouter(filePath)
    await reloaded.load()
    const persisted = reloaded.get('deploy-hook')
    assert.ok(persisted)
    assert.equal(persisted.label, 'Deploy Hook')
    assert.equal(persisted.description, 'Prod deploys')
    assert.equal(persisted.deliver, 'local')
    assert.equal(persisted.fireCount, 1)
    assert.equal(typeof persisted.lastFiredAt, 'number')
    assert.equal(persisted.lastStatus, 'error')
    assert.equal(persisted.lastError, 'agent crashed')

    // Recording 'ok' clears lastError and persists
    await reloaded.recordExecutionResult(wh.id, 'ok')
    const reloaded2 = new WebhookRouter(filePath)
    await reloaded2.load()
    const persisted2 = reloaded2.get('deploy-hook')
    assert.equal(persisted2?.lastStatus, 'ok')
    assert.equal(persisted2?.lastError, undefined)

    // Corrupt YAML must throw rather than overwrite
    await writeFile(filePath, 'webhooks:\n  - [unterminated', 'utf8')
    const broken = new WebhookRouter(filePath)
    await assert.rejects(() => broken.load(), /拒绝覆写以免丢配置/)
  })

  it('enforces signature/secret/bearer auth rules and supports legacy requireSignature=undefined', async () => {
    const router = new WebhookRouter(filePath)
    await router.load()

    // 1. requireSignature: false skips verification even with secret
    const openWh = await router.create({
      id: 'open-hook',
      secret: 'whsec_test_open',
      requireSignature: false,
      prompt: 'Event {{name}}',
    })
    const openRes = await router.process(router.find(openWh.id)!, JSON.stringify({ name: 'a' }))
    assert.equal(openRes.ok, true)

    // 2. requireSignature: true verifies HMAC, X-Webhook-Secret, or Bearer
    const strictWh = await router.create({
      id: 'strict-hook',
      secret: 'whsec_super_secret',
      requireSignature: true,
      prompt: 'Strict {{action}}',
    })
    const rawBody = JSON.stringify({ action: 'opened' })
    const validHmac = `sha256=${createHmac('sha256', 'whsec_super_secret').update(rawBody).digest('hex')}`

    // Missing all headers → rejected
    assert.deepEqual(await router.process(router.find(strictWh.id)!, rawBody, {}), {
      ok: false,
      error: 'missing signature',
    })
    // Wrong HMAC → rejected
    assert.deepEqual(
      await router.process(router.find(strictWh.id)!, rawBody, { signature: 'sha256=deadbeef' }),
      { ok: false, error: 'invalid signature' },
    )
    // Valid HMAC via object
    assert.deepEqual(
      await router.process(router.find(strictWh.id)!, rawBody, { signature: validHmac }),
      { ok: true },
    )
    // Valid HMAC via legacy string arg
    assert.deepEqual(await router.process(router.find(strictWh.id)!, rawBody, validHmac), {
      ok: true,
    })
    // Valid X-Webhook-Secret
    assert.deepEqual(
      await router.process(router.find(strictWh.id)!, rawBody, {
        secretHeader: 'whsec_super_secret',
      }),
      { ok: true },
    )
    // Valid Authorization: Bearer
    assert.deepEqual(
      await router.process(router.find(strictWh.id)!, rawBody, {
        authorization: 'Bearer whsec_super_secret',
      }),
      { ok: true },
    )
    // Wrong Bearer → rejected
    assert.deepEqual(
      await router.process(router.find(strictWh.id)!, rawBody, {
        authorization: 'Bearer wrong',
      }),
      { ok: false, error: 'invalid signature' },
    )

    // 3. Legacy definition with requireSignature=undefined and secret set
    await router.add({
      id: 'legacy-hook',
      secret: 'legacy-secret',
      agent: 'main',
      prompt: 'Legacy {{v}}',
    })
    const legacyWh = router.find('legacy-hook')!
    assert.equal((await router.process(legacyWh, rawBody)).ok, false)
    const legacySig = `sha256=${createHmac('sha256', 'legacy-secret').update(rawBody).digest('hex')}`
    assert.equal((await router.process(legacyWh, rawBody, legacySig)).ok, true)
  })

  it('test() triggers disabled and signature-protected webhooks and resolves default/custom payload', async () => {
    const router = new WebhookRouter(filePath)
    await router.load()
    await router.create({
      id: 'disabled-strict',
      prompt: 'Event={{event}} Msg={{message}}',
      enabled: false,
      requireSignature: true,
      deliver: 'webchat',
    })

    const events: any[] = []
    const onEvent = (ev: any) => {
      if (ev.webhookId === 'disabled-strict') events.push(ev)
    }
    eventBus.on('webhook.received', onEvent)
    try {
      // Default test payload
      const r1 = await router.test('disabled-strict')
      assert.equal(r1.ok, true)
      if (r1.ok) {
        assert.equal(r1.webhook.fireCount, 1)
        assert.equal(r1.webhook.lastStatus, 'ok')
      }
      assert.equal(events.length, 1)
      assert.match(events[0].payload.resolvedPrompt, /Event=test Msg=来自 OpenClaude 的测试事件/)

      // Custom payload
      const r2 = await router.test('disabled-strict', { event: 'deploy', message: 'v1.2.3' })
      assert.equal(r2.ok, true)
      assert.equal(events.length, 2)
      assert.equal(events[1].payload.resolvedPrompt, 'Event=deploy Msg=v1.2.3')

      // Non-existent webhook
      const r3 = await router.test('does-not-exist')
      assert.equal(r3.ok, false)
      if (!r3.ok) assert.equal(r3.notFound, true)
    } finally {
      eventBus.off('webhook.received', onEvent)
    }
  })

  it('HTTP handlers support full CRUD, test trigger, auth header extraction, and hidden agent rejection', async () => {
    const router = new WebhookRouter(filePath)
    await router.load()
    const host = makeHost(router)

    // POST /api/webhooks → 201 (returns one-time secret + metadata)
    const resCreate = makeRes()
    await _handleWebhooksApi.call(
      host,
      makeReq({
        method: 'POST',
        body: JSON.stringify({
          id: 'ci-build',
          label: 'CI Build',
          prompt: 'Build {{status}}',
          requireSignature: true,
          secret: 'whsec_http_secret',
        }),
      }),
      resCreate,
    )
    assert.equal(resCreate.statusCode, 201)
    assert.equal(resCreate.body.ok, true)
    assert.equal(resCreate.body.webhook.id, 'ci-build')
    assert.equal(resCreate.body.webhook.secret, 'whsec_http_secret')
    assert.equal(resCreate.body.webhook.hasSecret, true)
    assert.equal(resCreate.body.webhook.secretPreview, 'whsec_http••••')

    // GET /api/webhooks → 200, never leaks plaintext secret
    const resList = makeRes()
    await _handleWebhooksApi.call(host, makeReq({ method: 'GET' }), resList)
    assert.equal(resList.statusCode, 200)
    assert.equal(resList.body.webhooks.length, 1)
    assert.equal(resList.body.webhooks[0].secret, undefined)
    assert.equal(resList.body.webhooks[0].hasSecret, true)
    assert.equal(resList.body.webhooks[0].secretPreview, 'whsec_http••••')

    // Duplicate ID → 409
    const resDup = makeRes()
    await _handleWebhooksApi.call(
      host,
      makeReq({
        method: 'POST',
        body: JSON.stringify({ id: 'ci-build', prompt: 'dup' }),
      }),
      resDup,
    )
    assert.equal(resDup.statusCode, 409)

    // Missing prompt → 400
    const resBad = makeRes()
    await _handleWebhooksApi.call(
      host,
      makeReq({ method: 'POST', body: JSON.stringify({ id: 'no-prompt' }) }),
      resBad,
    )
    assert.equal(resBad.statusCode, 400)

    // Hidden system agent → 404
    const hiddenAgentId = [...HIDDEN_SYSTEM_AGENT_IDS][0]!
    const resHidden = makeRes()
    await _handleWebhooksApi.call(
      host,
      makeReq({
        method: 'POST',
        body: JSON.stringify({ id: 'sneaky', agent: hiddenAgentId, prompt: 'hi' }),
      }),
      resHidden,
    )
    assert.equal(resHidden.statusCode, 404)

    // PATCH /api/webhooks/:id → 200
    const resPatch = makeRes()
    await _handleWebhook.call(
      host,
      makeReq({
        method: 'PATCH',
        body: JSON.stringify({ label: 'CI Build v2', deliver: 'local' }),
      }),
      resPatch,
      'ci-build',
    )
    assert.equal(resPatch.statusCode, 200)
    assert.equal(resPatch.body.webhook.label, 'CI Build v2')
    assert.equal(resPatch.body.webhook.deliver, 'local')
    assert.equal(resPatch.body.webhook.secret, undefined)
    assert.equal(resPatch.body.webhook.hasSecret, true)
    assert.equal(resPatch.body.webhook.secretPreview, 'whsec_http••••')

    // POST /api/webhooks/:id with X-Webhook-Secret → 200
    const resFire = makeRes()
    await _handleWebhook.call(
      host,
      makeReq({
        method: 'POST',
        headers: { 'x-webhook-secret': 'whsec_http_secret' },
        body: JSON.stringify({ status: 'green' }),
      }),
      resFire,
      'ci-build',
    )
    assert.equal(resFire.statusCode, 200)
    assert.equal(resFire.body.ok, true)

    // POST /api/webhooks/:id with wrong auth → 403
    const resFireFail = makeRes()
    await _handleWebhook.call(
      host,
      makeReq({
        method: 'POST',
        headers: { authorization: 'Bearer wrong' },
        body: JSON.stringify({ status: 'red' }),
      }),
      resFireFail,
      'ci-build',
    )
    assert.equal(resFireFail.statusCode, 403)

    // POST /api/webhooks/:id/test → 200
    const resTest = makeRes()
    await _handleWebhookTest.call(
      host,
      makeReq({
        method: 'POST',
        body: JSON.stringify({ payload: { status: 'tested' } }),
      }),
      resTest,
      'ci-build',
    )
    assert.equal(resTest.statusCode, 200)
    assert.equal(resTest.body.ok, true)
    assert.equal(resTest.body.webhook.fireCount, 2)
    assert.equal(resTest.body.webhook.secret, undefined)
    assert.equal(resTest.body.webhook.hasSecret, true)

    // PATCH /api/webhooks/:id with rotateSecret=true returns one-time new secret
    const resRotate = makeRes()
    await _handleWebhook.call(
      host,
      makeReq({
        method: 'PATCH',
        body: JSON.stringify({ rotateSecret: true }),
      }),
      resRotate,
      'ci-build',
    )
    assert.equal(resRotate.statusCode, 200)
    assert.match(resRotate.body.webhook.secret ?? '', /^whsec_[0-9a-f]{32}$/)
    assert.notEqual(resRotate.body.webhook.secret, 'whsec_http_secret')
    assert.equal(resRotate.body.webhook.hasSecret, true)
    assert.match(resRotate.body.webhook.secretPreview ?? '', /^whsec_[0-9a-f]{4}••••$/)

    // DELETE /api/webhooks/:id → 200, then 404
    const resDel = makeRes()
    await _handleWebhook.call(host, makeReq({ method: 'DELETE' }), resDel, 'ci-build')
    assert.equal(resDel.statusCode, 200)
    assert.equal(resDel.body.ok, true)

    const resDel2 = makeRes()
    await _handleWebhook.call(host, makeReq({ method: 'DELETE' }), resDel2, 'ci-build')
    assert.equal(resDel2.statusCode, 404)
  })

  it('resolveTemplate handles nested paths and objects', () => {
    assert.equal(
      resolveTemplate('{{repo.name}} ({{commits.length}}) {{missing}}', {
        repo: { name: 'oc' },
        commits: [1, 2],
      }),
      'oc (2) {{missing}}',
    )
  })

  it('maintains a persisted 20-entry ring buffer per webhook, never stores plaintext secrets, and serves GET /api/webhooks/:id/logs', async () => {
    const router = new WebhookRouter(filePath)
    await router.load()

    const wh = await router.create({
      id: 'logs-hook',
      label: 'Logs Hook',
      secret: 'whsec_top_secret_999',
      requireSignature: true,
      prompt: 'Process {{event}}',
    })

    // 1. Rejected signature attempt is logged without leaking secret
    const rejected = await router.process(
      router.find(wh.id)!,
      JSON.stringify({ event: 'bad', secret: 'whsec_top_secret_999', token: 'abc' }),
      { secretHeader: 'whsec_wrong_guess' },
    )
    assert.equal(rejected.ok, false)

    // 2. Fire 25 valid triggers to verify 20-entry ring buffer cap
    for (let i = 1; i <= 25; i++) {
      const res = await router.process(
        router.find(wh.id)!,
        JSON.stringify({ event: `ev-${i}`, api_key: 'sk-leak', note: 'leak whsec_top_secret_999' }),
        { secretHeader: 'whsec_top_secret_999' },
      )
      assert.equal(res.ok, true)
    }

    // 3. Record execution result updates latest entry with error/duration/sessionId and redacts secret
    await router.recordExecutionResult(wh.id, 'error', 'failed with whsec_top_secret_999', {
      durationMs: 420,
      sessionId: 'sess-wh-42',
    })

    const logs = router.getLogs(wh.id)
    assert.equal(logs.length, MAX_WEBHOOK_LOGS)
    assert.equal(logs[0]?.status, 'error')
    assert.equal(logs[0]?.durationMs, 420)
    assert.equal(logs[0]?.sessionId, 'sess-wh-42')
    assert.match(logs[0]?.error ?? '', /\[REDACTED\]/)
    assert.doesNotMatch(logs[0]?.error ?? '', /whsec_top_secret_999/)
    assert.match(logs[0]?.payloadSummary ?? '', /ev-25/)
    assert.doesNotMatch(logs[0]?.payloadSummary ?? '', /whsec_top_secret_999/)
    assert.doesNotMatch(logs[0]?.payloadSummary ?? '', /sk-leak/)
    assert.match(logs[0]?.payloadSummary ?? '', /\[REDACTED\]/)
    // Oldest retained entry should be ev-6 (25 - 20 + 1)
    assert.match(logs[MAX_WEBHOOK_LOGS - 1]?.payloadSummary ?? '', /ev-6/)

    // 4. Reload from disk preserves logs and never leaks secret
    const reloaded = new WebhookRouter(filePath)
    await reloaded.load()
    const reloadedLogs = reloaded.getLogs(wh.id)
    assert.equal(reloadedLogs.length, MAX_WEBHOOK_LOGS)
    assert.equal(reloadedLogs[0]?.sessionId, 'sess-wh-42')
    assert.equal(reloadedLogs[0]?.durationMs, 420)
    assert.doesNotMatch(JSON.stringify(reloadedLogs), /whsec_top_secret_999/)

    // 5. Route dispatch GET /api/webhooks/:id/logs returns logs, 404 for unknown/hidden, 503 when uninitialized
    const makeIo = (wr: WebhookRouter | null) =>
      ({
        webhookRouter: wr,
        sendJson: (res: ServerResponse, code: number, body: unknown) => {
          ;(res as any).statusCode = code
          ;(res as any).body = body
        },
      }) as unknown as WorkspaceApiRoutesIo

    const resOk = makeRes()
    assert.equal(
      dispatchRoutes(
        WORKSPACE_API_ROUTES,
        makeIo(reloaded),
        makeReq({ method: 'GET' }),
        resOk,
        new URL('/api/webhooks/logs-hook/logs', 'http://gw.test'),
      ),
      true,
    )
    assert.equal(resOk.statusCode, 200)
    assert.equal(resOk.body.ok, true)
    assert.equal(resOk.body.webhookId, 'logs-hook')
    assert.equal(resOk.body.logs.length, MAX_WEBHOOK_LOGS)

    const res404 = makeRes()
    dispatchRoutes(
      WORKSPACE_API_ROUTES,
      makeIo(reloaded),
      makeReq({ method: 'GET' }),
      res404,
      new URL('/api/webhooks/missing/logs', 'http://gw.test'),
    )
    assert.equal(res404.statusCode, 404)

    const res503 = makeRes()
    dispatchRoutes(
      WORKSPACE_API_ROUTES,
      makeIo(null),
      makeReq({ method: 'GET' }),
      res503,
      new URL('/api/webhooks/logs-hook/logs', 'http://gw.test'),
    )
    assert.equal(res503.statusCode, 503)

    // Hidden system agent webhook returns 404 on logs
    const hiddenAgentId = [...HIDDEN_SYSTEM_AGENT_IDS][0]!
    await reloaded.add({
      id: 'hidden-logs-wh',
      agent: hiddenAgentId,
      prompt: 'secret',
    })
    const resHidden = makeRes()
    dispatchRoutes(
      WORKSPACE_API_ROUTES,
      makeIo(reloaded),
      makeReq({ method: 'GET' }),
      resHidden,
      new URL('/api/webhooks/hidden-logs-wh/logs', 'http://gw.test'),
    )
    assert.equal(resHidden.statusCode, 404)

    // Remove cleans up logs
    await reloaded.remove('logs-hook')
    assert.deepEqual(reloaded.getLogs('logs-hook'), [])

    // Direct helper check
    const summary = summarizeWebhookPayload(
      { authorization: 'Bearer secret', nested: { password: '123', ok: 'yes' } },
      'my_secret',
    )
    assert.doesNotMatch(summary, /Bearer secret/)
    assert.doesNotMatch(summary, /"123"/)
    assert.match(summary, /"ok":"yes"/)
  })
})

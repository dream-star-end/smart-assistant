import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { hashSecret } from '../auth/containerIdentity.js'
import { createLogger } from '../logging/logger.js'
import { bindEgressTrace } from '../http/egressTrace.js'
import { codexChildDispatchHint, codexNativeDispatchHint, codexThreadFields } from '../http/codexRelayTiming.js'
import { CODEX_RELAY_PREFIX, CODEX_UPSTREAM_AUTH_HEADER, makeCodexRelayHandler } from '../http/internalCodexRelay.js'

const parent = randomUUID(), turn = randomUUID(), child = randomUUID(), sub = randomUUID()
const metadata = { session_id: parent, root_turn_id: turn, parent_thread_id: parent, parent_turn_id: turn,
  thread_id: child, turn_id: sub, ignored: 'DO_NOT_LOG' }
const headers = { 'thread-id': child, 'x-codex-parent-thread-id': parent, 'x-codex-turn-metadata': JSON.stringify(metadata) }
const digest = (...ids: string[]) => createHash('sha256').update(JSON.stringify(ids)).digest('hex')
const member = digest(digest('root', parent, turn), child, sub)

test('native child diagnostics: do not infer a member from a root, invalid, ambiguous or nested identity', () => {
  assert.deepEqual(codexChildDispatchHint(headers), { nativeMemberHint: member })
  for (const delta of [{ parent_turn_id: randomUUID() }, { parent_thread_id: randomUUID() },
    { turn_id: turn }, { turn_id: 'not-a-uuid' }, { session_id: child }, { thread_id: parent }]) {
    assert.deepEqual(codexChildDispatchHint({ ...headers,
      'x-codex-turn-metadata': JSON.stringify({ ...metadata, ...delta }) }), {})
  }
  for (const raw of ['{', 'null', [headers['x-codex-turn-metadata']], ' '.repeat(8192) + headers['x-codex-turn-metadata']])
    assert.deepEqual(codexChildDispatchHint({ ...headers, 'x-codex-turn-metadata': raw }), {})
  assert.deepEqual(codexChildDispatchHint({ ...headers, 'thread-id': randomUUID() }), {})
  assert.deepEqual(codexChildDispatchHint({ ...headers, 'x-codex-parent-thread-id': undefined }), {})
  assert.deepEqual(codexThreadFields(headers), { codexSessionId: null, codexConversationId: null })
  assert.deepEqual(codexThreadFields({ session_id: parent, conversation_id: child }),
    { codexSessionId: parent, codexConversationId: child })
})

const rootMeta = { session_id: parent, thread_id: parent, turn_id: turn, root_turn_id: turn }
const rootHeaders = { 'thread-id': parent, 'x-codex-turn-metadata': JSON.stringify(rootMeta) }
test('an unambiguous root is never a child, and a malformed child is never a root', () => {
  assert.deepEqual(codexNativeDispatchHint(rootHeaders), { nativeRootHint: digest('root', parent, turn) })
  assert.deepEqual(codexNativeDispatchHint(headers), { nativeMemberHint: member })
  assert.deepEqual(codexNativeDispatchHint({ ...rootHeaders, 'x-codex-parent-thread-id': parent }), {})
  assert.deepEqual(codexNativeDispatchHint({ ...headers, 'x-codex-parent-thread-id': undefined }), {})
  for (const delta of [{ parent_turn_id: turn }, { parent_thread_id: parent }, { turn_id: sub },
    { thread_id: child }, { session_id: child }, { root_turn_id: 'untrusted', turn_id: 'untrusted' }]) {
    assert.deepEqual(codexNativeDispatchHint({ ...rootHeaders,
      'x-codex-turn-metadata': JSON.stringify({ ...rootMeta, ...delta }) }), {})
  }
})

for (const scenario of ['pre-header abort', 'normal', 'no trace', 'client id', 'not selfhost',
  'parent untyped', 'child untyped', 'untyped no trace', 'untyped error',
  'parent abort', 'parent done', 'child cancelled', 'not SSE', 'error HTTP'] as const) {
  test('actual relay native attempt: ' + scenario, { timeout: 12000 }, async t => {
    const secret = randomBytes(32).toString('hex')
    const trace = randomBytes(16).toString('hex')
    const ctx = { hostUuid: 'offline', boundIp: '127.0.0.1' }
    const events: Record<string, unknown>[] = []
    let sent = 0, signalAborted = false, projected!: Headers
    const abort = scenario === 'pre-header abort' || scenario === 'parent abort'
    const isRoot = scenario.startsWith('parent')
    const status = scenario === 'child cancelled' ? 'cancelled' : 'completed'
    const upstreamId = 'resp_' + randomUUID()
    const wire = ['created', status].map(type => 'data: ' + JSON.stringify({ type: 'response.' + type,
      response: { id: upstreamId, status: type === 'created' ? 'in_progress' : status,
        usage_metadata: { amount: '0.12345678901234567890', unit: 'DO_NOT_LOG', ignored: 'DO_NOT_LOG' },
        usage: { input_tokens: 20, output_tokens: 1, codex_rollout_budget_units: 0.5 } } }) + '\n\n').join('')
    const payload = JSON.stringify({ input: [], client_metadata: { 'x-codex-turn-metadata':
      JSON.stringify({ thread_source: 'thread_sample', other: 'DO_NOT_LOG' }) } })
    let resolveStart!: () => void, resolveEnd!: () => void
    const start = new Promise<void>(r => { resolveStart = r })
    const end = new Promise<void>(r => { resolveEnd = r })
    const handler = makeCodexRelayHandler({
      flavorIdentity: scenario === 'not selfhost'
        ? { status: 'ok', flavor: 'commercial', deployEnv: 'prod' }
        : { status: 'ok', flavor: 'selfhost', deployEnv: 'dogfood' },
      logger: createLogger({ out: line => events.push(JSON.parse(line)) }),
      identityRepo: { async findActiveByHostAndBoundIp() {
        return { id: 11, user_id: 42, bound_ip: ctx.boundIp, host_uuid: ctx.hostUuid, secret_hash: hashSecret(secret) }
      } },
      db: { async readContainerBinding() {
        return { userId: 42n, codexAccountId: 53n, state: 'active', provider: 'codex', accountStatus: 'active' }
      } },
      resolveDispatcher: async accountId => ({ accountId, proxyId: 4n, dispatcher: {} as never }),
      upstreamBaseUrl: 'https://example.invalid/v1',
      settleOnClientClose: scenario !== 'not selfhost',
      fetchImpl: async (_url, init) => {
        sent++
        projected = new Headers(init?.headers)
        let forwarded = ''
        for await (const chunk of init!.body as unknown as AsyncIterable<Buffer>) forwarded += chunk.toString()
        assert.equal(forwarded, payload)
        resolveStart()
        if (scenario.includes('untyped')) return new Response(Buffer.from(wire),
          { status: scenario === 'untyped error' ? 400 : 200 })
        if (!abort) return new Response(wire, { status: scenario === 'error HTTP' ? 400 : 200, headers: {
          'content-type': scenario === 'not SSE' ? 'text/plain' : 'text/event-stream; charset=utf-8',
        } })
        return new Promise<Response>((_, reject) => {
          init!.signal!.addEventListener('abort', () => {
            signalAborted = true
            reject(new DOMException('fixture closed', 'AbortError'))
          }, { once: true })
        })
      },
    })
    const server = createServer((req, res) => {
      if (!scenario.includes('no trace')) bindEgressTrace(req, 'codex-relay')
      void handler(req, res, ctx).then(resolveEnd)
    })
    t.after(() => { server.closeAllConnections(); server.close() })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    assert.ok(addr && typeof addr !== 'string')
    let responseId: unknown
    const req = request({ host: '127.0.0.1', port: addr.port, agent: false, method: 'POST',
      path: CODEX_RELAY_PREFIX + '/v1/responses', headers: {
        ...(isRoot ? rootHeaders : headers), authorization: 'Bearer oc-v3.11.' + secret, [CODEX_UPSTREAM_AUTH_HEADER]: 'Bearer offline',
        'x-openclaude-trace-id': trace, ...(scenario === 'client id' ? { 'x-request-id': 'a'.repeat(32) } : {}),
      } })
    req.on('error', () => { /* deliberate disconnect */ })
    const received = abort ? undefined : once(req, 'response')
    req.end(payload)
    await start
    if (!received) req.destroy()
    else {
      const [res] = await received
      responseId = res.headers['x-openclaude-relay-request-id']
      let text = ''
      for await (const part of res) text += part
      assert.equal(text, wire)
    }
    await end
    assert.equal(sent, 1)
    assert.equal(projected.has('x-codex-turn-metadata'), false)
    assert.equal(projected.has('x-openclaude-trace-id'), false)
    const rows = events.filter(e => e.msg === 'codex_relay_timing')
    const dispatches = rows.filter(e => e.stage === 'upstream_dispatch')
    assert.equal(dispatches.length, 1)
    const row = dispatches[0]!
    const personal = scenario !== 'not selfhost'
    assert.equal(row.usageHeaderHint, personal ? 'other' : undefined)
    assert.equal(rows.find(e => e.stage === 'request_context')?.usageBodyHint, personal ? 'sample' : undefined)
    const observations = rows.filter(e => e.usageAmountState !== undefined)
    if (!abort && personal && !['not SSE', 'untyped error', 'error HTTP'].includes(scenario)) {
      assert.equal(observations.length, 1)
      const observation = observations[0]!
      assert.equal(observation.usageAmountState, 'value')
      assert.equal(observation.usageAmount, '0.12345678901234567890')
      assert.equal(observation.usageAmountUnit, 'unknown')
      assert.equal(observation.usageBudgetUnits, 0.5)
      assert.equal(observation.usageTerminal, status)
      assert.equal(observation.usageResponseHash, createHash('sha256').update('codex-meter:' + upstreamId).digest('hex'))
      assert.equal(observation.requestId, row.requestId)
    } else assert.equal(observations.length, 0)
    const eligible = !isRoot && !['client id', 'no trace', 'untyped no trace', 'not selfhost'].includes(scenario)
    assert.equal(row.nativeRootHint, isRoot ? digest('root', parent, turn) : undefined)
    const proofs = rows.filter(e => e.nativeResponseStatus !== undefined)
    const matched = ['parent done', 'normal', 'child cancelled', 'parent untyped', 'child untyped'].includes(scenario)
    assert.equal(proofs.length, Number(matched))
    if (matched) {
      assert.equal(proofs[0].nativeStreamSource, scenario.includes('untyped') ? 'framed' : undefined)
      assert.equal(proofs[0].nativeResponseStatus, status)
      assert.equal(proofs[0].nativeResponseKey, createHash('sha256').update('codex-response:' + upstreamId).digest('hex'))
      assert.equal(proofs[0].requestId, row.requestId)
      assert.equal(proofs[0].inputTokens, 20)
      assert.equal(proofs[0].stage, status === 'cancelled' ? 'native_terminal' : 'usage')
    }
    assert.equal(rows.filter(e => e.nativeMemberHint !== undefined).length, eligible ? 1 : 0)
    assert.equal(row.nativeMemberHint, eligible ? member : undefined)
    assert.match(String(row.requestId), /^[0-9a-f]{32}$/)
    assert.equal(row.codexAccountId, '53')
    assert.equal(signalAborted, abort)
    if (abort) {
      assert.equal(rows.filter(e => e.stage === 'aborted' && e.requestId === row.requestId).length, 1)
      assert.equal(rows.some(e => e.stage === 'usage'), false)
    } else assert.equal(row.requestId, responseId)
    for (const raw of [secret, parent, turn, child, sub, upstreamId, 'DO_NOT_LOG']) assert.ok(!JSON.stringify(rows).includes(raw))
  })
}

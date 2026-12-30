import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { parseSystemActionReference, SYSTEM_HELP_CAPABILITY_V2 } from '@openclaude/protocol'
import { SystemActionStore } from '@openclaude/storage'
import {
  type McpCallerScope, issueDelegateContextToken, issueMcpCallerToken, withinMcpCallerScope,
} from '../delegateContext.js'
import { cleanupAntigravityLaunch, projectAntigravityPlatform } from '../engine/antigravityPlatform.js'
import { writeCodexDelegateContext } from '../engine/codexDelegateContext.js'
import { projectGrokPlatform } from '../engine/grokPlatform.js'
import { projectPiPlatform } from '../session/piPlatform.js'
import { cleanupZcodePlatformArtifacts, createZcodePlatformArtifacts } from '../engine/zcodePlatform.js'
import { writeDelegateContextTokenFile } from '../learningContextBuilder.js'
import { handleSystemHelpLocal } from '../systemHelpHttp.js'
import { SystemHelpRelay, SystemHelpRelayError } from '../systemHelpRelay.js'

// Use the actual MCP dispatcher without adding a gateway production project reference.
const memoryPath = '../../../mcp-memory/src/'
const { createMcpMemoryServer } = await import(memoryPath + 'memoryServer.js')
const { createMcpSessionContext } = await import(memoryPath + 'sessionContext.js')

const scope = (key: string): McpCallerScope => ({
  agentId: 'main', sessionKey: key, traceId: 'a'.repeat(32), callers: new Set(),
})
const prep = { kind: 'prepare', operationId: 'admin.pools.flow-enable', args: { slot: 1, music: true, recoverOnce: true } }

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'oc-proposal-test-'))
  const prev = process.env.OPENCLAUDE_HOME
  process.env.OPENCLAUDE_HOME = root
  const calls: Record<string, unknown>[] = []
  const store = new SystemActionStore({ dbPath: join(root, 'test.sqlite'), key: randomBytes(32) })
  const relay = new SystemHelpRelay(async raw => {
    const request = raw as Record<string, unknown>
    calls.push(request)
    if (request.kind === 'refresh') return { token: 'fixture-grant', expiresAt: Date.now() + 60_000 }
    assert.equal(request.grant, 'fixture-grant')
    if (request.kind === 'capabilities') return { protocolVersion: 2, capabilities: [SYSTEM_HELP_CAPABILITY_V2] }
    if (request.kind === 'catalog') {
      return {
        items: [{ id: prep.operationId }],
        next: 'next-id',
        ...(request.clientProtocolVersion === 2 ? { nextCursor: 'fixture-cursor-v2' } : {}),
        ...(request.topic ? { echoedTopic: request.topic } : {}),
        ...(request.effect ? { echoedEffect: request.effect } : {}),
        ...(request.query ? { echoedQuery: request.query } : {}),
      }
    }
    if (request.kind === 'read') {
      if (request.operationId === 'fixture.invalid') {
        throw new SystemHelpRelayError('UPSTREAM_REJECTED', {
          httpStatus: 400,
          upstreamCode: 'INVALID_INPUT',
          fields: [
            { path: 'theme', hint: 'expected "light" | "dark"' },
            { path: 'unsafe', hint: 'SELECT * FROM users WHERE id = 1' },
          ],
        })
      }
      return { status: 'review' }
    }
    if (request.kind === 'result') return store.get('765', String(request.proposalId))
    if (request.kind === 'lookup-by-key') return store.lookupByIdempotencyKey('765', 'test', String(request.idempotencyKey))
    if (request.kind === 'apply') {
      assert.equal(request.clientProtocolVersion, 2)
      const prepared = store.prepare({
        userId: '765', agentId: 'main', sessionId: 'test', operationId: String(request.operationId),
        operationTitle: '低风险更新', operationVersion: 1, executor: 'master', resourceKey: 'prefs:1',
        idempotencyKey: String(request.idempotencyKey), args: request.args,
        preview: { title: '低风险更新', scope: '个人偏好', description: '直接生效', before: [], after: [],
          price: { kind: 'none', label: '无费用' }, destructive: false, consequences: [] },
      })
      return { ...prepared, state: 'succeeded', result: { summary: '已直接生效', completion: 'done' } }
    }
    assert.equal(request.kind, 'prepare')
    assert.equal(request.clientProtocolVersion, 2)
    assert.equal(request.operationId, prep.operationId)
    assert.deepEqual(request.args, prep.args)
    return store.prepare({
      userId: '765', agentId: 'main', sessionId: 'test', operationId: prep.operationId,
      operationTitle: '恢复共享服务', operationVersion: 1, executor: 'master', resourceKey: 'pool:1',
      idempotencyKey: String(request.idempotencyKey), args: request.args,
      preview: { title: '恢复共享服务', scope: '允许名单', description: '验证后恢复', before: [], after: [],
        price: { kind: 'none', label: '无费用' }, destructive: false, consequences: ['共享额度'] },
    })
  })
  const server = createServer((req, res) => void handleSystemHelpLocal(req, res, relay))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const port = addr.port
  t.after(() => {
    server.closeAllConnections()
    server.close()
    store.close()
    if (prev === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_HOME')
    else process.env.OPENCLAUDE_HOME = prev
    rmSync(root, { recursive: true, force: true })
  })
  return { root, store, relay, port, calls }
}

async function connection(t: TestContext, file: string, engine: string, port: number, extra = {}) {
  const handle = createMcpMemoryServer(createMcpSessionContext({
    OPENCLAUDE_HOME: process.env.OPENCLAUDE_HOME, OPENCLAUDE_GATEWAY_PORT: String(port),
    OPENCLAUDE_DELEGATE_CONTEXT_FILE: file, OPENCLAUDE_ENGINE: engine,
    OPENCLAUDE_SESSION_KEY: 'untrusted-environment-not-authority', ...extra,
  }))
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'proposal-test', version: '1' })
  await Promise.all([handle.server.connect(b), client.connect(a)])
  t.after(async () => { await client.close(); await handle.server.close(); handle.dispose() })
  return {
    listed: (await client.listTools()).tools.some(x => x.name === 'system_proposal'),
    async call(input: Record<string, unknown>, blocked = false) {
      const result = await client.callTool({ name: 'system_proposal', arguments: input })
      const text = (result.content as Array<{ text: string }>)[0]!.text
      assert.equal(!!result.isError, blocked, text)
      assert.doesNotMatch(text, /fixture-grant|fixture-bootstrap|attempt-.*json/)
      return blocked ? null : JSON.parse(text)
    },
    async callRaw(input: Record<string, unknown>) {
      const result = await client.callTool({ name: 'system_proposal', arguments: input })
      const text = (result.content as Array<{ text: string }>)[0]!.text
      assert.doesNotMatch(text, /fixture-grant|fixture-bootstrap|attempt-.*json/)
      return { isError: !!result.isError, text }
    },
  }
}

async function project(t: TestContext, engine: string, owner: McpCallerScope, root: string, port: number) {
  const params = { agentId: owner.agentId, sessionKey: owner.sessionKey, traceId: owner.traceId,
    delegationDepth: 0, gatewayPort: port, gatewayToken: 'synthetic-local-only' }
  const file = join(root, engine + '-caller')
  switch (engine) {
    case 'codex':
      await writeCodexDelegateContext({ ...params, file, depth: 0 })
      return file
    case 'ccb':
      writeDelegateContextTokenFile({ ...params, delegateContextFile: file })
      return file
    case 'grok':
      return projectGrokPlatform(params).delegateContextFile!
    case 'pi': {
      const pi = projectPiPlatform(params)
      t.after(pi.cleanup)
      return join(pi.launchAgentDir, 'delegate-context')
    }
    case 'zcode': {
      const zcode = createZcodePlatformArtifacts(params)
      t.after(() => cleanupZcodePlatformArtifacts(zcode))
      return join(zcode.contextDir, 'delegate-context')
    }
    case 'antigravity': {
      const agy = projectAntigravityPlatform({ ...params, hostBin: null,
        credential: { accessToken: 'synthetic', accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() } })
      t.after(() => cleanupAntigravityLaunch(agy))
      return agy.delegateContextFile!
    }
    default: throw new Error('missing caller projection')
  }
}

for (const engine of ['codex', 'ccb', 'pi', 'grok', 'zcode', 'antigravity']) {
  test(engine + ': MCP → loopback → pending ledger entry and a renderable owner-only reference', async t => {
    const { root, store, relay, port } = await fixture(t)
    const session = {}
    const owner = scope('agent:main:webchat:dm:proposal-' + engine)
    t.after(relay.begin(session, 'fixture-bootstrap'))
    t.after(relay.openAttempt(session, owner.sessionKey, () => true, owner))
    const file = await withinMcpCallerScope(owner, () => project(t, engine, owner, root, port))
    const mcp = await connection(t, file, engine, port)
    assert.ok(mcp.listed)
    const { turnRef, catalog } = await mcp.call({ kind: 'catalog', topic: 'admin', effect: 'write', query: 'flow' })
    assert.equal(catalog.items[0].id, prep.operationId)
    assert.equal(catalog.nextCursor, 'fixture-cursor-v2')
    assert.equal(catalog.echoedTopic, 'admin')
    assert.equal(catalog.echoedEffect, 'write')
    assert.equal(catalog.echoedQuery, 'flow')
    assert.equal((await mcp.call({ kind: 'read', operationId: 'admin.pools.flow-status', turnRef })).status, 'review')
    const invalidErr = await mcp.callRaw({ kind: 'read', operationId: 'fixture.invalid', turnRef })
    assert.equal(invalidErr.isError, true)
    assert.match(invalidErr.text, /INVALID_INPUT/)
    assert.match(invalidErr.text, /theme: expected "light" \| "dark"/)
    assert.equal(invalidErr.text.includes('SELECT * FROM'), false)
    const request = { ...prep, turnRef, idempotencyKey: 'test-' + engine }
    const result = await mcp.call(request)
    const card = parseSystemActionReference(JSON.stringify(result.reference))
    assert.ok(card)
    assert.equal(store.detail('765', card.proposalId).preview?.scope, '允许名单')
    assert.throws(() => store.detail('766', card.proposalId))
    assert.deepEqual((await mcp.call(request)).reference, card)
    assert.equal((await mcp.call({ kind: 'lookup-by-key', turnRef, idempotencyKey: request.idempotencyKey })).proposalId, card.proposalId)
    assert.equal((await mcp.call({ kind: 'result', turnRef, proposalId: card.proposalId })).state, 'prepared')
    const applied = await mcp.call({
      kind: 'apply',
      operationId: 'preferences.update',
      args: { theme: 'dark' },
      turnRef,
      idempotencyKey: 'apply-' + engine,
    })
    assert.equal(applied.action.state, 'succeeded')
    assert.ok(parseSystemActionReference(JSON.stringify(applied.reference)))
    const caller = readFileSync(file, 'utf8').trim()
    for (const kind of ['confirm', 'execute', 'deny', 'refresh']) {
      await mcp.call({ ...request, kind }, true)
      await assert.rejects(relay.requestMcp(caller, { command: { ...prep, kind, idempotencyKey: 'other' }, turnRef }))
    }
    assert.equal(store.get('765', card.proposalId).state, 'prepared')
  })
}

test('warm connection: same-trace retries, late calls, unrelated callers and stale refs fail closed', async t => {
  const { root, store, relay, port } = await fixture(t)
  const session = {}
  const a = scope('session-a')
  const b = scope('session-a')
  t.after(relay.begin(session, 'fixture-bootstrap'))
  const close = relay.openAttempt(session, a.sessionKey, () => true, a)
  const file = await withinMcpCallerScope(a, () => project(t, 'codex', a, root, port))
  const previous = readFileSync(file, 'utf8').trim()
  const mcp = await connection(t, file, 'codex', port)
  const { turnRef } = await mcp.call({ kind: 'catalog' })
  const request = { ...prep, turnRef, idempotencyKey: 'stale' }
  t.after(relay.openAttempt(session, b.sessionKey, () => true, b))
  close()
  await mcp.call({ kind: 'catalog' }, true)
  await withinMcpCallerScope(b, () => project(t, 'codex', b, root, port))
  await mcp.call(request, true)
  const fresh = await mcp.call({ kind: 'catalog' })
  assert.notEqual(fresh.turnRef, turnRef)
  const input = { agentId: 'main', sessionKey: b.sessionKey, depth: 0, traceId: b.traceId }
  for (const caller of [previous, issueMcpCallerToken(input), withinMcpCallerScope(b, () => issueDelegateContextToken(input)),
    withinMcpCallerScope(a, () => issueMcpCallerToken(input)),
    withinMcpCallerScope(b, () => issueMcpCallerToken({ ...input, sessionKey: 'session-b' }))]) {
    await assert.rejects(relay.requestMcp(caller, { command: { kind: 'catalog' } }))
  }
  // Subagent caller (depth > 0) is allowed read-only kinds on its bound session, never prepare/apply.
  const subCaller = withinMcpCallerScope(b, () => issueMcpCallerToken({ ...input, depth: 1 }))
  const subCatalog = await relay.requestMcp(subCaller, { command: { kind: 'catalog' } }) as { turnRef: string }
  assert.equal(subCatalog.turnRef, fresh.turnRef)
  for (const writeKind of ['prepare', 'apply'] as const) {
    await assert.rejects(
      relay.requestMcp(subCaller, {
        command: { ...prep, kind: writeKind, idempotencyKey: 'sub-' + writeKind },
        turnRef: fresh.turnRef,
      }),
      (e: unknown) => e instanceof SystemHelpRelayError && e.details?.upstreamCode === 'FORBIDDEN',
    )
  }
  assert.equal(store.lookupByIdempotencyKey('765', 'test', 'stale'), null)
  assert.equal((await mcp.call({ ...request, turnRef: fresh.turnRef })).proposal.state, 'prepared')
  relay.endAttempt(session)
  await mcp.call({ kind: 'catalog' }, true)
  writeFileSync(file, 'not-a-caller')
  await mcp.call({ kind: 'catalog' }, true)
})

test('eval, training, assistant orchestrator and disabled callers cannot discover or invoke the tool', async t => {
  const { root, relay, port } = await fixture(t)
  const owner = scope('restricted')
  const session = {}
  t.after(relay.begin(session, 'fixture-bootstrap'))
  t.after(relay.openAttempt(session, owner.sessionKey, () => true, owner))
  const file = await withinMcpCallerScope(owner, () => project(t, 'ccb', owner, root, port))
  for (const extra of [{ OPENCLAUDE_SKILL_EVAL_MODE: '1' }, { OPENCLAUDE_SKILL_TRAIN_RUN_ID: 'training' },
    { OPENCLAUDE_ASSISTANT_ORCHESTRATOR: '1' },
    { OPENCLAUDE_MCP_MEMORY_DISABLE: 'system_proposal' }]) {
    const mcp = await connection(t, file, 'ccb', port, extra)
    assert.equal(mcp.listed, false)
    await mcp.call({ kind: 'catalog' }, true)
  }
})

test('advisor read-only and delegated callers allow read-only kinds and strictly block prepare/apply', async t => {
  const { root, relay, port, calls } = await fixture(t)
  const owner = scope('readonly-and-subagent')
  const session = {}
  t.after(relay.begin(session, 'fixture-bootstrap'))
  t.after(relay.openAttempt(session, owner.sessionKey, () => true, owner, { readOnly: true }))
  assert.equal(relay.activeAttemptContextFile(owner.sessionKey), undefined)
  const file = await withinMcpCallerScope(owner, () => project(t, 'ccb', owner, root, port))
  for (const extra of [{ OPENCLAUDE_ADVISOR_READ_ONLY: '1' }, { OPENCLAUDE_DELEGATION_DEPTH: '1' }]) {
    const mcp = await connection(t, file, 'ccb', port, extra)
    assert.equal(mcp.listed, true)
    const { turnRef, catalog } = await mcp.call({ kind: 'catalog' })
    assert.equal(catalog.items[0].id, prep.operationId)
    assert.equal((await mcp.call({ kind: 'read', operationId: 'admin.pools.flow-status', turnRef })).status, 'review')
    assert.equal(await mcp.call({ kind: 'lookup-by-key', turnRef, idempotencyKey: 'missing-key' }), null)
    for (const writeKind of ['prepare', 'apply']) {
      const blocked = await mcp.callRaw({ ...prep, kind: writeKind, turnRef, idempotencyKey: 'ro-blocked-' + writeKind })
      assert.equal(blocked.isError, true)
      assert.match(blocked.text, /FORBIDDEN/)
    }
  }
  assert.equal(calls.some(c => c.kind === 'prepare' || c.kind === 'apply'), false)
})

import './fixtures/isolatedGatewayHome.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { openManagedBroker } from '../engine/codexManagedBroker.js'
import { endpoint, requestManagedSpawn } from '../engine/codexManagedWire.js'
import { managedProcessFor, submitIsolatedCodexTurn } from '../engine/codexManagedTurn.js'
import { CodexAppServerRunner } from '../engine/codexAppServerRunner.js'
import { CodexChildTurns } from '../engine/codexChildTurns.js'

const call = { hook_event_name: 'PreToolUse', tool_name: 'collaborationspawn_agent',
  session_id: 'root', turn_id: 'turn', cwd: '/test', model: 'gpt-6.3-astra', tool_use_id: 'c',
  tool_input: { task_name: 'a', fork_turns: 'none', message: 'sensitive instruction' } }

test('parent stop drains exact child terminals, including a late bind, not ACK, another turn or timeout', async () => {
  const pending = new CodexChildTurns(() => {})
  const sent: string[] = []
  const start = (id: string) => {
    pending.receive('turn/started', { threadId: id, turn: { id, status: 'inProgress' } })
    pending.bind(id)
  }
  start('a')
  let done = false
  const drain = pending.stopAndDrain(async ({ turnId }) => sent.push(turnId), 2).then(ok => { done = ok })
  pending.receive('turn/completed', { threadId: 'a', turn: { id: 'a', status: 'interrupted' } })
  start('b')
  pending.receive('turn/completed', { threadId: 'b', turn: { id: 'wrong', status: 'interrupted' } })
  await Promise.resolve()
  assert.equal(done, false)
  assert.deepEqual(sent, ['a', 'b'])
  pending.receive('turn/completed', { threadId: 'b', turn: { id: 'b', status: 'completed' } })
  await drain
  assert.equal(done, true)
  const lost = new CodexChildTurns(() => assert.fail('must not synthesize a child result'))
  assert.equal(await lost.stopAndDrain(async () => undefined, 1, 10), false)
})

test('local broker only signs a validated grant; no content, unrelated tools, oversize calls or stale key',
  { skip: process.platform !== 'linux' }, async () => {
    const seen: unknown[] = []
    const broker = await openManagedBroker(p => { seen.push(p); return seen.length === 1 })
    try {
      assert.equal(await requestManagedSpawn(broker.key, call), true)
      assert.equal(await requestManagedSpawn(broker.key, call), false)
      for (const delta of [{ agent_id: 'child' }, { tool_name: 'collaborationfollowup_task' },
        { tool_input: { ...call.tool_input, role: 'expert' } }, { cwd: 'x'.repeat(5000) }]) {
        assert.equal(await requestManagedSpawn(broker.key, { ...call, ...delta }), false)
      }
      assert.equal(seen.length, 2)
      assert.ok(!JSON.stringify(seen).includes(call.tool_input.message))
    } finally { broker.close() }
    assert.equal(await requestManagedSpawn(broker.key, call), false)
    // After loss of the gateway, an arbitrary replacement cannot issue an allow.
    const fake = createServer(s => { s.resume(); s.on('end', () => s.end(Buffer.alloc(64))) })
    fake.listen(endpoint(broker.key))
    await once(fake, 'listening')
    try { assert.equal(await requestManagedSpawn(broker.key, call), false) }
    finally { fake.close() }
  })

test('process-scoped signatures: a relay cannot swap calls or replay a previously valid reply',
  { skip: process.platform !== 'linux' }, async () => {
    const { generateKeyPairSync, sign } = await import('node:crypto')
    const pair = generateKeyPairSync('ed25519')
    const key = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
    let signature: Buffer | undefined
    const server = createServer({ allowHalfOpen: true }, s => {
      const chunks: Buffer[] = []
      s.on('data', chunk => chunks.push(chunk))
      s.on('end', () => {
        signature ??= sign(null, Buffer.concat(chunks), pair.privateKey)
        s.end(signature)
      })
    })
    server.listen(endpoint(key))
    await once(server, 'listening')
    try {
      assert.equal(await requestManagedSpawn(key, call), true)
      assert.equal(await requestManagedSpawn(key, call), false)
      assert.equal(await requestManagedSpawn(key, { ...call, tool_use_id: 'd' }), false)
    } finally { server.close() }
  })

test('no effort/env implicit authority or takeover of pooled, stale, cancelled, remote, advisor or ordinary turns', async () => {
  const prior = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
  process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
  try {
    const parent = 'agent:main:webchat:dm:' + randomUUID()
    const owner = 'owner', turnKey = 't', message = 'm', model = call.model
    const permit = { parent, owner, turnKey, message, model, signal: new AbortController().signal, authorized: () => true }
    const opts = { sessionKey: parent, agentId: 'main', cwd: '/tmp', model, effortLevel: 'max' }
    const session = { ...opts, userId: owner, _currentTurnKey: turnKey, _runningClientMessageId: message,
      _collabModeTurn: 'team', runner: { engineId: 'codex', model } }
    for (const [state, grant, proc] of [
      [{}, { authorized: () => false }, {}], [{}, { signal: AbortSignal.abort() }, {}],
      [{}, { owner: 'else' }, {}], [{}, { message: 'else' }, {}], [{}, { turnKey: 'else' }, {}],
      [{ _collabModeTurn: 'solo' }, {}, {}], [{ _advisorTurn: {} }, {}, {}],
      [{ _turnReadOnly: true }, {}, {}], [{ parentSessionKey: 's' }, {}, {}],
      [{ runner: { ...session.runner, executionBackend: 'remote' } }, {}, {}],
      [{}, {}, { threadId: 'preheated' }], [{}, {}, { proc: {} }], [{}, {}, { processing: true }],
      [{}, {}, { opts: { ...opts, remote: {} } }], [{}, {}, { opts: { ...opts, delegationDepth: 1 } }],
      [{}, {}, { effortLevel: 'ultra' }], [{}, {}, { effortLevel: 'persistent' }],
    ] as const) {
      const current = { ...session, ...state }
      const host: any = { sessions: { getByKey: () => current }, _memberDelegateGuard: {} }
      const runner = new CodexAppServerRunner(opts)
      Object.assign(runner, proc)
      assert.ok(!managedProcessFor(runner))
      await assert.rejects(submitIsolatedCodexTurn(host, runner, { ...permit, ...grant }, 'test'), /DENIED/)
      assert.ok(!managedProcessFor(runner))
    }
  } finally {
    if (prior === undefined) delete process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prior
  }
})

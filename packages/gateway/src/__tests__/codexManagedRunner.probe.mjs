// Offline-only. Use a read-only runtime and network=none, empty tmpfs HOME,
// the managed fixture (or no requirements for the negative control). This
// exercises the *real* runner's spawn, stdio, pre-tool hook and teardown.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import Database from 'better-sqlite3'

assert.equal(process.env.OPENCLAUDE_HOME, '/tmp/probe')
assert.equal(process.env.HOME, '/tmp')
const { nativeRuns } = await import('../../dist/nativeRuns.js')
const { CodexAppServerRunner } = await import('../../dist/engine/codexAppServerRunner.js')
const { submitIsolatedCodexTurn } = await import('../../dist/engine/codexManagedTurn.js')
const { CcbMessageParser } = await import('../../dist/ccbMessageParser.js')
const { _checkDelegateResourceGate } = await import('../../dist/delegateGuard.js')
const { delegateConcurrencyCap } = await import('../../dist/delegateCapacity.js')
const { PerTurnDelegationGuard } = await import('../../dist/delegatePolicy.js')
const { NativeRunIndex, nativeKey } = await import('../../dist/nativeRunIndex.js')
const { resolveDelegateJobsDbPath } = await import('../../dist/delegateDurable.js')

function send(res, output, n) {
  const id = 'resp_' + randomUUID()
  const frames = [
    { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
    ...output.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
    { type: 'response.completed', response: { id, status: 'completed', output,
      usage: { total_tokens: n, input_tokens: n - 1, output_tokens: 1 } } },
  ]
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''))
}
const finish = (res, text, n) => send(res, [{ type: 'message', role: 'assistant', id: 'msg_' + text,
  content: [{ type: 'output_text', text }] }], n)

async function run(model, scenario) {
  const cwd = await mkdtemp('/tmp/oc-real-')
  process.env.CODEX_HOME = cwd
  const parent = 'agent:main:webchat:dm:' + randomUUID()
  const turnKey = randomUUID(), message = randomUUID(), owner = 'offline'
  const runner = new CodexAppServerRunner({ sessionKey: parent, agentId: 'main', cwd, model, effortLevel: 'max' })
  const session = { sessionKey: parent, agentId: 'main', userId: owner, _currentTurnKey: turnKey,
    _runningClientMessageId: message, _collabModeTurn: 'team', runner: { engineId: 'codex', model } }
  const ctx = { session, turnKey, attemptOrdinal: 0, clientMessageId: message }
  const cap = delegateConcurrencyCap(false)
  const host = { sessions: { getByKey: () => session }, _memberDelegateGuard: new PerTurnDelegationGuard(50),
    _activeDelegations: scenario === 'full' ? cap : scenario === 'last' ? cap - 1 : 0,
    _readDelegateMemoryPressure: () => null, _checkDelegateResourceGate }
  const controller = new AbortController()
  let authorized = scenario !== 'unauthorized'
  const permit = { parent, owner, model, message, turnKey, signal: controller.signal, authorized: () => authorized }
  const expected = scenario === 'pair' || scenario === 'stop' ? 2 : scenario === 'last' ? 1 : 0
  let root, followup, result, cancelled, stopped = false, parentDone = false
  const children = new Map()
  const check = () => {
    if (parentDone || !followup || children.size !== expected) return
    if (scenario === 'stop') {
      if (!stopped) { stopped = true; controller.abort() }
      return
    }
    // Keep the last *concurrent* slot busy until all three tool decisions
    // arrive. A completed child returns that slot but not its turn budget.
    if (scenario === 'last') {
      const [only] = children.values()
      if (!only.writableEnded) finish(only, 'only', 307)
    }
    if (nativeRuns.capacity(parent).active) return
    parentDone = true
    finish(followup, 'parent', 103)
  }
  const parser = new CcbMessageParser({ toolUseIdToName: new Map(),
    onEvent(e) {
      if (e.kind === 'block') {
        nativeRuns.observe(ctx, e.block)
        queueMicrotask(check)
      }
    }, onToolUse() {}, onFinish() {}, sessionTotals: { totalCostUSD: 0, turns: 0, _lastCcbCumulativeCost: 0 } })
  runner.on('message', m => {
    if (m.type === 'result') result = m
    parser.parse(m)
  })

  const server = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/responses')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    assert.equal(body.model, model)
    const thread = req.headers['thread-id']
    assert.ok(thread)
    if (!root) {
      assert.equal(thread, runner.threadId)
      assert.equal(body.reasoning.effort, 'max')
      assert.notEqual(scenario, 'missing')
      root = thread
      if (scenario === 'revoked') authorized = false
      if (scenario === 'stale') session._currentTurnKey = 'superseded'
      send(res, ['first', 'second', 'overflow'].map(name => ({
        type: 'function_call', namespace: 'collaboration', name: 'spawn_agent',
        id: 'fc_' + name, call_id: 'call_' + name,
        arguments: JSON.stringify({ task_name: name, fork_turns: 'none', message: 'offline-' + name }),
      })), 101)
    } else if (thread === root) {
      assert.ok(!followup)
      assert.equal(body.input.filter(x => x.call_id?.startsWith('call_') &&
        x.type.endsWith('_output') && JSON.stringify(x.output).includes('managed-access-denied')).length, 3 - expected)
      followup = res
    } else {
      assert.equal(req.headers['x-codex-parent-thread-id'], root)
      assert.ok(!children.has(thread) && children.size < expected, 'retry or unreserved child')
      assert.ok(nativeRuns.capacity(parent).spent > children.size, 'child HTTP before durable hold')
      children.set(thread, res)
      if (scenario === 'last') {
        assert.equal(host._checkDelegateResourceGate({ parentBucketKey: parent }).kind, 'concurrency')
      } else if (scenario === 'pair' && children.size === 2) {
        const [[id, first], [, sibling]] = children
        first.once('close', () => {
          cancelled = true
          assert.ok(!sibling.destroyed)
          finish(sibling, 'sibling', 307)
        })
        assert.ok(runner.nativeDelegation.children.interrupt(id, p => runner.sendRequest('turn/interrupt', p)))
      }
    }
    check()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  runner.setCodexRoute({ modelProvider: 'probe', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1' })
  const deadline = setTimeout(() => { throw new Error('timeout ' + scenario + ': ' + JSON.stringify({
    root: !!root, children: children.size, followup: !!followup, parentDone, capacity: nativeRuns.capacity(parent),
  })) }, 30000)
  try {
    const submit = () => submitIsolatedCodexTurn(host, runner, permit, 'offline test')
    if (scenario === 'unauthorized') await assert.rejects(submit(), /DENIED/)
    else {
      await submit()
      assert.ok(result, 'runner must emit a terminal result')
      if (scenario === 'missing') assert.match(result.result, /CODEX_MANAGED_TURN_DENIED/)
      else if (scenario === 'stop') {
        assert.ok(result.is_error && stopped)
        assert.ok([...children.values()].every(r => r.destroyed))
      } else assert.ok(!result.is_error && parentDone, String(result.result))
      await assert.rejects(submit(), /DENIED/)
      // A different process cannot reuse even a previously childless grant.
      const other = new CodexAppServerRunner({ sessionKey: parent, agentId: 'main', cwd, model, effortLevel: 'max' })
      await assert.rejects(submitIsolatedCodexTurn(host, other, permit, 'replay'), /DENIED/)
      assert.ok(!other.proc)
    }
    assert.ok(!runner.proc)
    assert.equal(children.size, expected)
    assert.equal(nativeRuns.capacity(parent).spent, expected)
    if (expected) {
      if (scenario !== 'stop') {
        assert.equal(!!cancelled, expected === 2)
        assert.equal(parser.completedTools.length, expected)
        const tokens = result.usage.input_tokens + result.usage.output_tokens
        assert.equal(tokens, 204)
        nativeRuns.noteParent(parent, turnKey, tokens)
      }
      nativeRuns.finish(parent, turnKey)
      const path = resolveDelegateJobsDbPath() + '.native'
      const index = new NativeRunIndex(path)
      const db = new Database(path, { readonly: true })
      try {
        const row = index.recover(nativeKey(parent, message))
        assert.equal(row.calls, expected)
        assert.equal(row.pending, 0)
        assert.equal(row.stop_requested, Number(scenario === 'stop'))
        const states = db.prepare('SELECT states FROM native_receipt WHERE owner=?').all(row.owner)
          .flatMap(r => JSON.parse(r.states)).sort()
        const status = scenario === 'stop' ? ['interrupted', 'interrupted'] :
          expected === 2 ? ['completed', 'interrupted'] : ['completed']
        assert.deepEqual(states, status)
        assert.equal(db.prepare('SELECT count(*) AS n FROM native_hold WHERE owner=? AND matched=1').get(row.owner).n, expected)
        assert.deepEqual(index.usage(row.owner), { parentTokens: scenario === 'stop' ? null : 204,
          childTokens: expected === 1 ? 307 : null, missing: scenario === 'stop' ? 2 : expected - 1,
          coverage: 'unknown', total: null })
      } finally { db.close(); index.close() }
    }
    console.log('MANAGED_RUNNER_OK', model, scenario, children.size)
  } finally {
    clearTimeout(deadline)
    nativeRuns.finish(parent, turnKey)
    server.closeAllConnections()
    server.close()
    await rm(cwd, { recursive: true, force: true })
  }
}
for (const model of ['gpt-6.3-astra', 'gpt-6.2-sol']) {
  for (const scenario of process.argv.includes('--missing') ? ['missing'] :
    ['pair', 'last', 'full', 'unauthorized', 'revoked', 'stale', 'stop']) await run(model, scenario)
}

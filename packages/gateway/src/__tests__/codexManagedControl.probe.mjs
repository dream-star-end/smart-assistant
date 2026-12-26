/**
 * Offline certification, not a runtime switch. Only run inside --network none
 * with a fresh HOME, the compiled gateway and the read-only /etc/codex/requirements.toml
 * from fixtures plus /opt/gate.mjs. Synthetic Responses only. No inherited auth.
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { measure } from './codexNativeControl.probe.mjs'

assert.equal(process.env.OPENCLAUDE_HOME, '/tmp/probe')
assert.equal(process.env.HOME, '/tmp')
const { nativeRuns } = await import('../../dist/engine/nativeRuns.js')
const { nativeKey, NativeRunIndex } = await import('../../dist/engine/nativeRunIndex.js')
const { resolveDelegateJobsDbPath } = await import('../../dist/delegateDurable.js')
const { CodexAppServerRunner } = await import('../../dist/engine/codexAppServerRunner.js')
const { CcbMessageParser } = await import('../../dist/ccbMessageParser.js')
const { bindCodexManagedAdmission } =
  await import('../../dist/engine/codexManagedAdmission.js')
const { CodexRelayEvidence } = await import('../../dist/engine/codexRelayEvidence.js')
const { _checkDelegateResourceGate } = await import('../../dist/delegateGuard.js')
const { delegateConcurrencyCap } = await import('../../dist/delegateCapacity.js')
const { PerTurnDelegationGuard } = await import('../../dist/delegatePolicy.js')

async function run(model, scenario, nativeExec = true) {
  const cwd = await mkdtemp('/tmp/oc-gate-')
  const parent = 'agent:main:webchat:dm:' + randomUUID()
  const key = randomUUID()
  const session = { sessionKey: parent, agentId: 'main', userId: 'probe', _currentTurnKey: key,
    _runningClientMessageId: randomUUID(), _collabModeTurn: 'team', runner: { engineId: 'codex', model } }
  const ctx = { session, turnKey: key, attemptOrdinal: 0, clientMessageId: session._runningClientMessageId }
  const runner = new CodexAppServerRunner({ sessionKey: parent, agentId: 'main', cwd })
  const parser = new CcbMessageParser({ toolUseIdToName: new Map(),
    onEvent(e) { if (e.kind === 'block') nativeRuns.observe(ctx, e.block) },
    onToolUse() {}, onFinish() {}, sessionTotals: { totalCostUSD: 0, turns: 0, _lastCcbCumulativeCost: 0 } })
  runner.on('message', m => parser.parse(m))
  const expected = scenario === 'pair' ? 2 : scenario === 'last' ? 1 : 0
  const cap = delegateConcurrencyCap(false)
  const host = { sessions: { getByKey: () => session }, _memberDelegateGuard: new PerTurnDelegationGuard(50),
    _activeDelegations: scenario === 'full' ? cap : scenario === 'last' ? cap - 1 : 0,
    _readDelegateMemoryPressure: () => null, _checkDelegateResourceGate }
  let scope, admit, root, problem
  const grants = new Set(), calls = new Map(), starts = new Map(), posts = new Map(), pre = new Set()
  const links = []
  const evidence = new CodexRelayEvidence(row => links.push(row))
  const secret = randomBytes(24).toString('hex')
  const gate = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, secret)
      const bytes = []
      for await (const chunk of req) bytes.push(chunk)
      const p = JSON.parse(Buffer.concat(bytes))
      if (p.hook_event_name === 'PreToolUse') {
        if (!admit?.(p)) return res.writeHead(403).end()
        assert.equal(admit(p), false, 'same id replay')
        grants.add(p.tool_use_id)
        if (scenario === 'last') assert.equal(host._checkDelegateResourceGate({ parentBucketKey: parent }).kind, 'concurrency')
      } else if (p.hook_event_name === 'PreModelRequest') {
        pre.add(p.request_id)
      } else if (p.hook_event_name === 'PostModelRequest') {
        assert.ok(pre.has(p.request_id))
        assert.equal(p.session_id, root)
        assert.equal(p.turn_id, starts.get(p.thread_id))
        posts.set(p.request_id, [p.thread_id, p.status, p.token_usage?.total_tokens ?? null])
        gate.emit('posted')
      }
      res.end('grant')
    } catch (e) { problem = e; gate.emit('posted'); res.writeHead(403).end() }
  })
  try {
    if (scenario !== 'offline') {
      gate.listen(cwd + '/gate')
      await once(gate, 'listening')
    }
    await measure(cwd, model, true, undefined, {
      nativeExec,
      scenario, expected, env: { PROBE_KEY: secret, PROBE_FAULT: scenario },
      tasks: scenario === 'pair' ? ['cancelled', 'sibling', 'overflow'] : ['cancelled', 'sibling'],
      arm(init, thread, listing, requirements, started) {
        root = thread
        scope = { version: init.userAgent.split(' ')[0].split('/')[1], listing, requirements, thread, cwd, started,
          command: 'node /opt/gate.mjs', authorized: () => scenario !== 'unauthorized' }
      },
      frame(method, p) {
        if (method === 'turn/started') {
          starts.set(p.threadId, p.turn.id)
          if (p.threadId === root) {
            Object.assign(runner, { threadId: root, activeTurnId: p.turn.id, currentTurnCompleter: {} })
            admit = bindCodexManagedAdmission(host, parent, { ...scope, turn: p.turn.id })
            assert.ok(admit, 'managed attestation and owner')
          }
        }
        if (p.threadId && (p.threadId !== root || p.item?.type === 'subAgentActivity')) {
          runner.handleLine(JSON.stringify({ jsonrpc: '2.0', method, params: p }))
        }
        if (method === 'item/started' && p.threadId === root && p.item.type === 'subAgentActivity' && p.item.kind === 'started') {
          assert.ok(grants.has(p.item.id), 'activity before grant')
          calls.set(p.item.agentThreadId, p.item.id)
        }
        if (method === 'turn/completed' && calls.has(p.threadId))
          evidence.bound(root, starts.get(root), p.threadId, p.turn.id, p.turn.status)
      },
      wire(req) {
        const thread = req.headers['thread-id']
        if (thread !== root) assert.ok(grants.has(calls.get(thread)), 'request without a bound grant')
        evidence.observe(req.headers, randomBytes(16).toString('hex'))
      },
      async verify(children, cancelTarget, sibling) {
        assert.equal(grants.size, expected)
        assert.deepEqual(new Set(children.keys()), grants)
        assert.equal(nativeRuns.capacity(parent).spent, expected)
        if (scenario === 'offline') return
        const childRequests = expected === 2 ? 3 : expected
        while (!problem && posts.size < 2 + childRequests) await once(gate, 'posted')
        if (problem) throw problem
        assert.equal(pre.size, posts.size)
        const rows = [...posts.values()]
        assert.deepEqual(rows.filter(r => r[0] === root).map(r => r[2]).sort(), [101, 103])
        if (expected) {
          const byThread = new Map(rows.map(([t, ...rest]) => [t, rest]))
          const first = expected === 2 ? cancelTarget : [...children.values()][0]
          assert.deepEqual(byThread.get(first), expected === 2 ? ['cancelled', null] : ['completed', 307])
          if (expected === 2) assert.deepEqual(rows.filter(r => r[0] === sibling)
            .map(r => r.slice(1)).sort(), [['completed', 107], ['completed', 200]])
          assert.equal(links.filter(r => r.request).length, 2 + childRequests)
          assert.equal(links.filter(r => r.request && r.member).length, childRequests)
          assert.equal(parser.completedTools.length, expected)
          nativeRuns.noteParent(parent, key, rows.filter(r => r[0] === root).reduce((n, r) => n + r[2], 0))
          nativeRuns.finish(parent, key)
          const index = new NativeRunIndex(resolveDelegateJobsDbPath() + '.native')
          try {
            const journal = index.recover(nativeKey(parent, ctx.clientMessageId))
            assert.equal(journal?.calls, expected)
            assert.equal(journal.pending, 0)
            assert.deepEqual(index.usage(journal.owner), { parentTokens: 204, childTokens: expected === 1 ? 307 : null,
              missing: expected === 2 ? 1 : 0, coverage: 'unknown', total: null })
          } finally { index.close() }
          assert.equal(admit({ hook_event_name: 'PreToolUse', tool_name: 'collaborationspawn_agent',
            session_id: root, turn_id: starts.get(root), cwd, model, tool_use_id: 'late',
            tool_input: { message: 'late', task_name: 'late', fork_turns: 'none' } }), false)
        }
      },
    })
  } finally {
    gate.closeAllConnections()
    gate.close()
    nativeRuns.finish(parent, key)
    await rm(cwd, { recursive: true, force: true })
  }
}

for (const model of ['gpt-6.3-astra', 'gpt-6.2-sol']) {
  for (const scenario of ['pair', 'last', 'full', 'unauthorized', 'offline', 'crash', 'timeout']) await run(model, scenario)
  await run(model, 'pair', false)
}

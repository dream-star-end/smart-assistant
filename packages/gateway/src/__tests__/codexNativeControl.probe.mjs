/**
 * Offline only: run with node .../codexNativeControl.probe.mjs /absolute/path/to/codex.
 * Generate real app-server child threads against one synthetic Responses server.
 * No credential inheritance, user projects, actual inference, or permission to
 * enable an engine. Held requests are released by events, not a timer.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

const binary = process.argv[2]
assert.ok(binary && isAbsolute(binary))
const bounded = (promise, label) => Promise.race([promise, new Promise((_, reject) => {
  setTimeout(() => reject(new Error('timeout: ' + label)), 15_000).unref()
})])

export async function measure(cwd, model, enabled, resume, control) {
  const expected = control?.expected ?? (enabled ? 2 : 0)
  let advertisesSpawn
  const pending = new Map()
  const children = new Map()
  let cancelTarget, sibling
  const frames = []
  const usage = new Map()
  const bodies = new Map()
  const server = createServer()
  let sequence = 0
  let root
  let leaf
  let leafVerified = false
  let parentFollowup
  let failure
  let wake
  const notify = () => { wake?.(); wake = undefined }
  const wait = (condition, label) => bounded((async () => {
    while (!failure && !condition()) await new Promise(resolve => { wake = resolve })
    if (failure) throw failure
  })(), label)
  const fail = err => { failure = err; notify() }

  function send(res, items, tokens) {
    const id = 'response_' + ++sequence
    const events = [
      { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
      ...items.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
      { type: 'response.completed', response: { id, status: 'completed', output: items,
        usage: { input_tokens: tokens - 1, output_tokens: 1, total_tokens: tokens } } },
    ]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
  }
  const message = text => [{ type: 'message', id: 'msg_' + text, role: 'assistant',
    content: [{ type: 'output_text', text }] }]

  server.on('request', async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses') return res.writeHead(404).end()
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      assert.equal(body.model, model)
      const thread = req.headers['thread-id']
      control?.wire(req, res)
      assert.ok(thread)
      if (thread !== root) {
        assert.ok(enabled, 'disabled CLI issued a child request')
        assert.equal(req.headers['x-codex-parent-thread-id'], root)
        if (leaf && thread === leaf) {
          assert.equal(leafVerified, false)
          const output = id => body.input.find(x => x.call_id === id && x.type.endsWith('_output'))?.output
          assert.match(output('leaf_nested'), /managed-access-denied/)
          const result = output('leaf_exec')
          if (control.nativeExec) {
            assert.ok(Array.isArray(result))
            assert.match(result[0].text, /^Script completed/)
            assert.deepEqual(result[1], { type: 'input_text', text: 'offline-native-result' })
          } else assert.match(result, /code-mode host is disabled/)
          leafVerified = true
          send(res, message('sibling'), 200)
          notify()
          return
        }
        assert.ok(!bodies.has(thread) && bodies.size < 2, 'child retry or overflow')
        bodies.set(thread, res)
        res.on('close', notify)
      } else if (!frames.includes('calls')) {
        // A resumed thread retains historical function_call items. Only current
        // tool definitions, outbound effort and actual child requests count.
        const definitions = body.input.filter(item => item.type === 'additional_tools')
        advertisesSpawn = JSON.stringify(definitions).includes('"name":"spawn_agent"')
        if (!resume) assert.equal(advertisesSpawn, enabled)
        assert.equal(body.reasoning?.effort, enabled ? 'xhigh' : 'max')
        frames.push('calls')
        const tools = (control?.tasks ?? ['cancelled', 'sibling']).map(name => ({
          type: 'function_call', namespace: 'collaboration', name: 'spawn_agent',
          id: 'fc_' + name, call_id: 'call_' + name,
          arguments: JSON.stringify({ task_name: name, fork_turns: 'none', message: 'offline-' + name }),
        }))
        send(res, tools, 101)
      } else {
        assert.ok(!parentFollowup, 'unexpected parent retry')
        parentFollowup = res
      }
      notify()
    } catch (err) { res.writeHead(400).end(); fail(err) }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/v1'
  // A temporary user hook without a trusted deployment must not count as a hard gate.
  if (!control) await writeFile(join(cwd, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [
    { hooks: [{ type: 'command', command: 'exit 2' }] },
  ] } }))
  const effort = enabled ? 'ultra' : 'max'
  const cfg = [
    'model_provider="probe"', 'model_providers.probe={name="probe",wire_api="responses",base_url="' + base + '"}',
    'mcp_servers={}', 'features.apps=false', 'features.plugins=false', 'analytics.enabled=false',
    'check_for_update_on_startup=false', 'agents.max_depth=1', 'agents.max_threads=3',
    'agents.enabled=' + enabled, 'features.multi_agent=' + enabled, 'features.multi_agent_v2=' + enabled,
    ...(control ? ['features.hooks=true', 'features.code_mode_host=' + control.nativeExec] : []),
  ]
  const proc = spawn(binary, ['app-server', ...cfg.flatMap(flag => ['-c', flag]), '--listen', 'stdio://'],
    { cwd, env: { PATH: process.env.PATH, HOME: cwd, CODEX_HOME: cwd, OPENAI_API_KEY: 'offline-only', ...control?.env } })
  proc.on('error', fail)
  proc.stderr.resume()
  const lines = createInterface({ input: proc.stdout })
  function rpc(method, params) {
    return bounded(new Promise((resolve, reject) => {
      const id = ++sequence
      pending.set(id, { resolve, reject })
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    }), method)
  }
  lines.on('line', line => {
    try {
      const { id, method, result, error, params: p } = JSON.parse(line)
      if (pending.has(id)) {
        const h = pending.get(id)
        pending.delete(id)
        if (error) h.reject(new Error(error.message))
        else h.resolve(result)
        return
      }
      if (!p) return
      control?.frame(method, p)
      if (method === 'item/started' && p.threadId === root &&
          p.item?.type === 'subAgentActivity' && p.item.kind === 'started') {
        assert.equal(p.item.model, model)
        children.set(p.item.id, p.item.agentThreadId)
      }
      if (method === 'thread/tokenUsage/updated') usage.set(p.threadId, p.tokenUsage.total.totalTokens)
      if (method === 'turn/started' || method === 'turn/completed') {
        frames.push({ method, thread: p.threadId, turn: p.turn.id, status: p.turn.status })
      }
      notify()
    } catch (err) { fail(err) }
  })
  const started = thread => frames.find(f => f.thread === thread && f.method === 'turn/started')
  const terminal = thread => frames.find(f => f.thread === thread && f.method === 'turn/completed')
  try {
    const init = await rpc('initialize', { clientInfo: { name: 'native-control', version: '1' }, capabilities: { experimentalApi: true } })
    proc.stdin.write('{"jsonrpc":"2.0","method":"initialized"}\n')
    const startedThread = await rpc(resume ? 'thread/resume' : 'thread/start', { cwd, model,
      approvalPolicy: 'never', sandbox: 'read-only', ...(resume ? { threadId: resume.id } : { ephemeral: false }),
      ...(control && { ephemeral: true }) })
    const { thread } = startedThread
    if (resume) assert.equal(thread.id, resume.id)
    root = thread.id
    const listing = await rpc('hooks/list', { cwds: [cwd] })
    const hook = listing.data[0].hooks.find(h => h.eventName === 'preToolUse')
    if (control) control.arm(init, root, listing, (await rpc('configRequirements/read', {})).requirements,
      startedThread)
    else assert.equal(hook?.trustStatus, 'untrusted')
    await rpc('turn/start', { threadId: root, input: [{ type: 'text', text: 'offline control' }], effort,
      collaborationMode: { mode: 'default', settings: { model, reasoning_effort: effort, developer_instructions: null } },
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
    })
    await wait(() => parentFollowup, 'parent followup')
    if (expected === 1) {
      const [only] = children.values()
      assert.ok(only)
      await wait(() => started(only) && bodies.has(only), 'only reserved child')
      send(bodies.get(only), message('only'), 307)
      await wait(() => terminal(only), 'only child finished')
      assert.equal(terminal(only).status, 'completed')
    } else if (expected === 2) {
      await wait(() => bodies.size === 2 && children.size === 2 &&
        [...children.values()].every(t => started(t) && bodies.has(t)), 'two bound children')
      // Parallel PreToolUse invocations may reserve in any order. Select
      // the interrupt target by actual activity, never by request ordinal.
      const [a, b] = children.values()
      assert.ok(a && b && a !== b)
      cancelTarget = a
      sibling = b
      if (control) {
        for (const id of [a, b]) {
          const { thread: child } = await rpc('thread/read', { threadId: id, includeTurns: false })
          assert.equal(child.parentThreadId, root)
          assert.equal(child.model, model)
          assert.equal(child.ephemeral, true)
          assert.equal(child.source.subAgent.thread_spawn.depth, 1)
        }
      }
      const target = { threadId: a, turnId: started(a).turn }
      await rpc('turn/interrupt', target)
      await wait(() => terminal(a) && bodies.get(a).destroyed, 'confirmed interrupt and HTTP disconnect')
      assert.equal(terminal(a).turn, target.turnId)
      assert.equal(terminal(a).status, 'interrupted')
      assert.ok(!terminal(b) && !bodies.get(b).destroyed)
      if (control) {
        // Tool definitions can survive disablement. Exercise actual invocation,
        // including the built-in JS runtime, not just the advertised schema.
        leaf = b
        send(bodies.get(b), [
          { type: 'function_call', namespace: 'collaboration', name: 'spawn_agent',
            call_id: 'leaf_nested', id: 'fc_nested',
            arguments: JSON.stringify({ task_name: 'nested', message: 'offline leaf', fork_turns: 'none' }) },
          { type: 'custom_tool_call', namespace: 'functions', name: 'exec',
            call_id: 'leaf_exec', id: 'fc_exec', input: 'text("offline-native-result")' },
        ], 107)
      } else send(bodies.get(b), message('sibling'), 307)
      await wait(() => terminal(b), 'sibling result')
      if (control) assert.ok(leafVerified)
      assert.equal(terminal(b).turn, started(b).turn)
      assert.equal(terminal(b).status, 'completed')
      assert.equal(usage.get(b), 307)
      assert.equal(usage.has(a), false)
    }
    send(parentFollowup, message('parent'), 103)
    await wait(() => terminal(root), 'parent result')
    assert.equal(terminal(root).status, 'completed')
    const prior = resume?.tokens ?? 0
    assert.equal(usage.get(root), 204 + prior)
    assert.equal(children.size, expected)
    assert.equal(bodies.size, children.size)
    assert.equal(frames.filter(f => f.method === 'turn/started').length, 1 + children.size)
    assert.equal(frames.filter(f => f.method === 'turn/completed').length, 1 + children.size)
    if (control) await bounded(control.verify(children, cancelTarget, sibling), 'managed evidence')
    console.log(JSON.stringify({ cli: init.userAgent.split(' ')[0], model, enabled, scenario: control?.scenario,
      children: children.size, nestedDenied: leaf ? leafVerified : undefined,
      nativeExec: leaf ? control.nativeExec : undefined,
      hook: hook.trustStatus, effort, resumed: !!resume, advertisesSpawn, parentTokens: usage.get(root) - prior, cancelledTokens: usage.get(cancelTarget) ?? null,
      siblingTokens: usage.get(sibling) ?? null, interruptedAndDisconnected: expected === 2, billing: 'unknown' }))
    return { id: root, tokens: usage.get(root) }
  } finally {
    lines.close()
    server.closeAllConnections()
    server.close()
    proc.stdin.end()
    if (proc.exitCode === null && proc.signalCode === null) {
      const closed = once(proc, 'exit')
      proc.kill()
      await bounded(closed, 'exit')
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) for (const model of ['gpt-6.3-astra', 'gpt-6.2-sol']) {
  const cwd = await mkdtemp(join(tmpdir(), 'oc-native-control-'))
  try {
    await measure(cwd, model, false)
    const first = await measure(cwd, model, true)
    await measure(cwd, model, false, first)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

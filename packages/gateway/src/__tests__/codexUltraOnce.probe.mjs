// Personal dogfood acceptance: mount a read-only runtime in a disposable,
// network=none container with an empty HOME. Only synthetic prompts are used.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp } from 'node:fs/promises'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'

assert.deepEqual(Object.keys(networkInterfaces()), ['lo'])
assert.equal(process.env.HOME, '/tmp')
assert.equal(process.env.OPENCLAUDE_HOME, '/tmp/probe')
const { CodexAppServerRunner } = await import('../../dist/engine/codexAppServerRunner.js')
const { CcbMessageParser } = await import('../../dist/ccbMessageParser.js')
const { allowsUltraTurn } = await import('../../dist/inbound/precheck.js')
const { buildLeaderSubmitOptions } = await import('../../dist/inbound/finalizeInbound.js')
const { codexTransportModelId, isClientMessageId } = await import('@openclaude/protocol')
for (const model of ['gpt-6.3-astra', 'gpt-6.3-astra-400k', 'gpt-6.3-astra-1m', 'gpt-6.2-sol']) {
  const transportModel = codexTransportModelId(model) ?? model
  const cwd = await mkdtemp('/tmp/oc-real-')
  process.env.CODEX_HOME = cwd
  const sid = randomUUID()
  const parent = `agent:main:webchat:dm:${sid}`
  const runner = new CodexAppServerRunner({ sessionKey: parent, agentId: 'main', cwd, model, effortLevel: 'max' })
  const turns = []
  const parentWire = []
  const childThreads = new Set()
  const nativeCards = []
  const nativeResults = []
  const pids = []
  let activeText
  let activeEffort
  let last
  let spawnTurnPending = false
  let parser
  let heldFollowup
  let childrenCompleted = 0
  const realSend = runner.sendRequest.bind(runner)
  runner.sendRequest = async (method, params, ...rest) => {
    if (method === 'turn/start') {
      const s = params.collaborationMode.settings
      turns.push([params.effort, s.reasoning_effort, params.model, params.serviceTierForTurn])
    }
    return realSend(method, params, ...rest)
  }
  const makeParser = () => new CcbMessageParser({
    toolUseIdToName: new Map(),
    onEvent(ev) {
      if (ev.kind === 'block' && ev.block.kind === 'tool_use' && ev.block.toolName === 'Agent' &&
          ev.block.inputJson?.nativeDelegation) {
        nativeCards.push(structuredClone(ev.block.inputJson.nativeDelegation))
      }
      if (ev.kind === 'block' && ev.block.kind === 'tool_result') {
        nativeResults.push(ev.block)
      }
    },
    onToolUse() {},
    onFinish() {},
    sessionTotals: { totalCostUSD: 0, turns: 0, _lastCcbCumulativeCost: 0 },
  })
  runner.on('message', m => {
    parser?.parse(m)
    if (m.type === 'result') last = m
  })
  const server = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/responses')
    const chunks = []
    for await (const b of req) chunks.push(b)
    const body = JSON.parse(Buffer.concat(chunks))
    assert.equal(body.model, transportModel)
    assert.ok(!body.service_tier || body.service_tier === 'default')
    const wireJson = JSON.stringify(body)
    const modeChunk = wireJson.includes('<multi_agent_mode>')
      ? wireJson.split('<multi_agent_mode>').at(-1).split('</multi_agent_mode>')[0]
      : ''
    const isChild = Boolean(req.headers['x-codex-parent-thread-id'])
    const sendSse = (target, output, usage = { input_tokens: 5, output_tokens: 1, total_tokens: 6 }) => {
      const id = `resp_${randomUUID()}`
      const frames = [
        { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
        ...output.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
        { type: 'response.completed', response: { id, status: 'completed', output, usage } },
      ]
      target.writeHead(200, { 'content-type': 'text/event-stream' })
      target.end(frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join(''))
    }
    if (isChild) {
      assert.equal(req.headers['x-codex-parent-thread-id'], runner.threadId)
      childThreads.add(String(req.headers['thread-id']))
      sendSse(res, [{ type: 'message', role: 'assistant', id: `msg_${randomUUID()}`,
        content: [{ type: 'output_text', text: 'child-ok' }] }],
        { input_tokens: 70, output_tokens: 7, total_tokens: 77 })
      childrenCompleted++
      if (childrenCompleted === 2 && heldFollowup) {
        const reply = heldFollowup
        heldFollowup = undefined
        setTimeout(() => sendSse(reply, [{ type: 'message', role: 'assistant', id: `msg_${randomUUID()}`,
          content: [{ type: 'output_text', text: 'parent-merged-ok' }] }]), 50)
      }
      return
    }
    assert.ok(JSON.stringify(body.input).includes(activeText))
    if (activeEffort === 'ultra') {
      assert.match(wireJson, /"name":"(?:collaboration[.])?spawn_agent"|\btype spawn_agent\b/)
      assert.match(modeChunk, /should do so using collaboration tools/i)
    } else {
      assert.doesNotMatch(modeChunk, /should do so using collaboration tools/i)
      if (parentWire.length === 0) {
        assert.doesNotMatch(wireJson, /"name":"(?:collaboration[.])?spawn_agent"/)
      }
    }
    if (spawnTurnPending) {
      spawnTurnPending = false
      parentWire.push(body.reasoning.effort)
      sendSse(res, [
        { type: 'function_call', namespace: 'collaboration', name: 'spawn_agent', id: 'fc_a', call_id: 'call_a',
          arguments: JSON.stringify({ task_name: 'worker_a', fork_turns: 'none', message: 'Check sample A' }) },
        { type: 'function_call', namespace: 'collaboration', name: 'spawn_agent', id: 'fc_b', call_id: 'call_b',
          arguments: JSON.stringify({ task_name: 'worker_b', fork_turns: 'none', message: 'Check sample B' }) },
      ], { input_tokens: 10, output_tokens: 2, total_tokens: 12 })
      return
    }
    if (activeEffort === 'ultra' && turns.length === 2 && childrenCompleted < 2) {
      heldFollowup = res
      return
    }
    if (!parentWire.length || turns.length > parentWire.length) {
      parentWire.push(body.reasoning.effort)
    }
    sendSse(res, [{ type: 'message', role: 'assistant', id: `msg_${randomUUID()}`,
      content: [{ type: 'output_text', text: 'ok' }] }])
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  runner.setCodexRoute({ modelProvider: 'probe', baseUrl: `http://127.0.0.1:${server.address().port}/v1` })
  const deadline = setTimeout(() => { throw new Error(`timeout: ${model}`) }, 60000)
  try {
    const collabMode = model === 'gpt-6.3-astra' ? 'solo' : 'team'
    const sequence = ['max', 'ultra', 'ultra', 'max']
    for (let i = 0; i < sequence.length; i++) {
      const effortLevel = sequence[i]
      activeEffort = effortLevel
      spawnTurnPending = i === 1
      activeText = `Read this synthetic sample: ${randomUUID()}`
      const clientMessageId = randomUUID()
      assert.ok(isClientMessageId(clientMessageId))
      const frame = { type: 'inbound.message', channel: 'webchat', peer: { kind: 'dm', id: sid },
        agentId: 'main', clientMessageId, content: { text: activeText }, model, effortLevel, collabMode }
      if (effortLevel === 'ultra') assert.ok(allowsUltraTurn(frame, model, undefined, 'main', parent))
      const opts = buildLeaderSubmitOptions({ frame, sessionKey: parent, agent: { id: 'main' }, teamMode: collabMode === 'team',
        turnOpts: { safeClientMessageId: clientMessageId, safeServiceTier: null }, session: {} })
      last = undefined
      parser = makeParser()
      await runner.submit(frame.content.text, clientMessageId, opts.collabAgentPolicy)
      assert.ok(last && !last.is_error, String(last?.result))
      if (i === 1) {
        assert.ok(last.usage.total_tokens >= 18, 'billed turn usage must include parent and child thread tokens')
      }
      assert.equal(runner.effortLevel, 'max')
      const argv = runner.proc.spawnargs
      assert.deepEqual(argv.filter(arg => arg.startsWith('model_context_window=')),
        model === 'gpt-6.3-astra-400k' ? ['model_context_window=421053'] : [],
        'Ultra must preserve the selected context tier on every app-server spawn')
      assert.deepEqual(argv.filter(arg => arg.startsWith('features.multi_agent_v2=')),
        [`features.multi_agent_v2=${effortLevel === 'ultra'}`])
      pids.push(runner.proc?.pid ?? null)
    }
    assert.deepEqual(turns.map(t => t[1]), ['max', 'ultra', 'ultra', 'max'])
    assert.equal(turns[1][0], 'ultra')
    assert.equal(turns[2][0], 'ultra')
    assert.ok(turns.every(t => t[2] === transportModel && t[3] === 'default'))
    assert.deepEqual(parentWire, ['max', 'xhigh', 'xhigh', 'max'])
    assert.notEqual(pids[0], pids[1], 'max -> ultra must respawn with multi-agent v2')
    assert.equal(pids[1], pids[2], 'consecutive ultra must reuse warm multi-agent process')
    assert.notEqual(pids[2], pids[3], 'ultra -> max must respawn without multi-agent')
    assert.equal(childThreads.size, 2, 'Ultra turn must execute 2 native child threads')
    assert.ok(nativeCards.some(c => c.engine === 'codex' && c.members.some(m => m.actualModel === transportModel && m.state === 'completed')),
      'native Agent card snapshot must surface actualModel and completed state')
    assert.equal(nativeResults.filter(r => r.output === '子任务完成 1/1' && !r.isError).length, 2,
      'both native Agent cards must complete cleanly')
    console.log('ULTRA_LIVE_PATH_OK', model, collabMode, JSON.stringify(turns), parentWire.join('/'), `children=${childThreads.size}`)
  } finally {
    clearTimeout(deadline)
    await runner.shutdown()
    server.closeAllConnections()
    server.close()
  }
}

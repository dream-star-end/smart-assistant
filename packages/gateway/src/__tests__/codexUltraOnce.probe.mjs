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
const { allowsUltraTurn } = await import('../../dist/inbound/precheck.js')
const { buildLeaderSubmitOptions } = await import('../../dist/inbound/finalizeInbound.js')
const { isClientMessageId } = await import('@openclaude/protocol')
for (const model of ['gpt-6.3-astra', 'gpt-6.2-sol']) {
  const cwd = await mkdtemp('/tmp/oc-real-')
  process.env.CODEX_HOME = cwd
  const sid = randomUUID(), parent = 'agent:main:webchat:dm:' + sid
  const runner = new CodexAppServerRunner({ sessionKey: parent, agentId: 'main', cwd, model, effortLevel: 'max' })
  const turns = [], wire = []
  let activeText, last
  const realSend = runner.sendRequest.bind(runner)
  runner.sendRequest = async (method, params, ...rest) => {
    if (method === 'turn/start') {
      const s = params.collaborationMode.settings
      turns.push([params.effort, s.reasoning_effort, params.model, params.serviceTierForTurn])
    }
    return realSend(method, params, ...rest)
  }
  runner.on('message', m => { if (m.type === 'result') last = m })
  const server = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/responses')
    assert.ok(wire.length < 3)
    const chunks = []
    for await (const b of req) chunks.push(b)
    const body = JSON.parse(Buffer.concat(chunks))
    assert.equal(body.model, model)
    assert.ok(JSON.stringify(body.input).includes(activeText))
    // The current Responses dialect can omit tools and carry additional_tools
    // inside input fragments instead. Check every definition in the envelope.
    assert.doesNotMatch(JSON.stringify(body), /"name":"(?:collaboration[.])?spawn_agent"/)
    assert.ok(!body.service_tier || body.service_tier === 'default')
    wire.push(body.reasoning.effort)
    const id = 'resp_' + randomUUID()
    const output = [{ type: 'message', role: 'assistant', id: 'msg_' + randomUUID(),
      content: [{ type: 'output_text', text: 'ok' }] }]
    const frames = [
      { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
      { type: 'response.output_item.done', output_index: 0, item: output[0] },
      { type: 'response.completed', response: { id, status: 'completed', output,
        usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } } },
    ]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join(''))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  runner.setCodexRoute({ modelProvider: 'probe', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1' })
  const deadline = setTimeout(() => { throw new Error('timeout: ' + model) }, 40000)
  try {
    const collabMode = model === 'gpt-6.3-astra' ? 'solo' : 'team'
    for (const effortLevel of ['max', 'ultra', 'max']) {
      activeText = 'Read this synthetic sample: ' + randomUUID()
      const clientMessageId = randomUUID()
      assert.ok(isClientMessageId(clientMessageId))
      const frame = { type: 'inbound.message', channel: 'webchat', peer: { kind: 'dm', id: sid },
        agentId: 'main', clientMessageId, content: { text: activeText }, model, effortLevel, collabMode }
      if (effortLevel === 'ultra') assert.ok(allowsUltraTurn(frame, model, undefined, 'main', parent))
      const opts = buildLeaderSubmitOptions({ frame, sessionKey: parent, agent: { id: 'main' }, teamMode: collabMode === 'team',
        turnOpts: { safeClientMessageId: clientMessageId, safeServiceTier: null }, session: {} })
      last = undefined
      await runner.submit(frame.content.text, clientMessageId, opts.collabAgentPolicy)
      assert.ok(last && !last.is_error, String(last?.result))
      assert.equal(runner.effortLevel, 'max')
    }
    assert.deepEqual(turns.map(t => t[1]), ['max','ultra','max'])
    assert.equal(turns[1][0], 'ultra')
    assert.ok(turns.every(t => t[2] === model && t[3] === 'default'))
    assert.deepEqual(wire, ['max', 'xhigh', 'max'])
    console.log('ULTRA_LIVE_PATH_OK', model, collabMode, JSON.stringify(turns), wire.join('/'))
  } finally {
    clearTimeout(deadline)
    await runner.shutdown()
    server.closeAllConnections()
    server.close()
  }
}

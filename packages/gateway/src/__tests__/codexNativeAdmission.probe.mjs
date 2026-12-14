/**
 * Local transport probe for a pinned Codex CLI. No model, credentials,
 * tool calls or remote endpoints; intentionally NOT an execution certificate.
 * Run: node packages/gateway/src/__tests__/codexNativeAdmission.probe.mjs /path/to/codex
 */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'

const binary = process.argv[2]
assert.ok(binary && isAbsolute(binary), 'specify the pinned local CLI path')
const models = ['gpt-6.3-astra', 'gpt-6.2-sol']
const timeout = (promise, stage) => Promise.race([promise, new Promise((_, reject) => {
  setTimeout(() => reject(new Error('timed out: ' + stage)), 12_000).unref()
})])
async function capture(model, arm, flags) {
  const cwd = await mkdtemp(join(tmpdir(), 'oc-native-probe-'))
  const bodies = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    if (req.method !== 'POST' || !req.url.endsWith('/responses')) {
      res.writeHead(404).end()
      return
    }
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const tools = JSON.stringify(body.tools)
    const input = JSON.stringify([body.input, body.instructions])
    // Each request includes previous mode instructions as history. Test the
    // LAST effective policy, not a substring anywhere in the conversation.
    const mode = input.split('<multi_agent_mode>').at(-1).split('</multi_agent_mode>')[0]
    bodies.push({ model: body.model, effort: body.reasoning?.effort,
      // Code-mode CLI embeds schemas in the input rather than body.tools.
      spawn: /"name":"spawn_agent"/.test(tools) || /"name":"spawn_agent"|\btype spawn_agent\s*=/.test(input),
      proactive: /should do so using collaboration tools/i.test(mode) })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: {"type":"response.completed","response":{"id":"probe","status":"completed","output":[]}}\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/v1'
  const proc = spawn(binary, ['app-server', '-c', 'model_provider="probe"',
    '-c', 'model_providers.probe={name="Probe",base_url="' + base + '",wire_api="responses"}',
    '-c', 'mcp_servers={}', '-c', 'features.apps=false', '-c', 'features.plugins=false',
    '-c', 'analytics.enabled=false', '-c', 'check_for_update_on_startup=false',
    ...flags.flatMap(flag => ['-c', flag]), '--listen', 'stdio://'],
  { cwd, env: { PATH: process.env.PATH, HOME: cwd, CODEX_HOME: cwd, OPENAI_API_KEY: 'local-probe-only' } })
  let serial = 0
  let waiting
  let done
  const lines = createInterface({ input: proc.stdout })
  proc.stderr.resume()
  lines.on('line', line => {
    const frame = JSON.parse(line)
    if (frame.method === 'turn/completed') done?.(frame.params.turn.status)
    if (frame.id !== undefined && frame.id === waiting?.id) {
      if (frame.error) waiting.reject(new Error(frame.error.message))
      else waiting.resolve(frame.result)
    }
  })
  const request = (method, params) => timeout(new Promise((resolve, reject) => {
    const id = ++serial
    waiting = { id, resolve, reject }
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  }), method)
  try {
    const init = await request('initialize', {
      clientInfo: { name: 'admission-probe', version: '1' }, capabilities: { experimentalApi: true },
    })
    proc.stdin.write('{"jsonrpc":"2.0","method":"initialized"}\n')
    const { thread } = await request('thread/start', {
      cwd, model, approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true,
    })
    for (const [effort, nested] of [['max', 'max'], ['ultra', 'ultra'], ['max', 'ultra'], ['max', 'max']]) {
      const completed = new Promise(resolve => { done = resolve })
      await request('turn/start', {
        threadId: thread.id, input: [{ type: 'text', text: 'Reply OK; do not call tools.' }], effort,
        collaborationMode: { mode: 'default', settings: { model, reasoning_effort: nested, developer_instructions: null } },
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
      })
      assert.equal(await timeout(completed, 'turn/completed'), 'completed')
    }
    console.log(JSON.stringify({ cli: init.userAgent.split(' ')[0], arm, model, bodies }))
    assert.equal(bodies.length, 4)
    if (arm === 'disabled') {
      assert.ok(bodies.every(b => !b.spawn && !b.proactive), 'collaboration present despite deny configuration')
    } else {
      assert.ok(bodies.every(b => b.spawn), 'expected a positive spawn schema control')
      assert.deepEqual(bodies.map(b => b.proactive), [false, true, true, false])
    }
    assert.ok(bodies.every(b => b.model === model))
    assert.equal(bodies[0].effort, 'max')
    // Codex Ultra is a local collaboration policy; never infer successful
    // delegation from the requested effort. Record the actual wire value.
    assert.ok(bodies[1].effort)
    assert.equal(bodies[2].effort, bodies[1].effort, 'collaborationMode overrides top-level effort')
    assert.equal(bodies[3].effort, 'max')
  } finally {
    lines.close()
    proc.stdin.end()
    if (proc.exitCode === null && proc.signalCode === null) {
      const closed = once(proc, 'exit')
      proc.kill()
      await timeout(closed, 'exit')
    }
    server.closeAllConnections()
    server.close()
    await rm(cwd, { recursive: true, force: true })
  }
}
for (const model of models) {
  await capture(model, 'baseline', ['features.multi_agent_v2=false'])
  await capture(model, 'v2', ['agents.enabled=true', 'features.multi_agent_v2=true'])
  await capture(model, 'disabled', ['agents.enabled=false', 'features.multi_agent=false', 'features.multi_agent_v2=false'])
}

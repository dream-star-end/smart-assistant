/** Local loopback only. These checks are capability observations, never model authorization. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

async function inspect(engine, leaf = false, deny = false) {
  const cwd = await mkdtemp(join(tmpdir(), 'oc-surface-'))
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  const calls = []
  const hooks = []
  let denied = false
  const env = {
    HOME: cwd, PATH: process.env.PATH, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1',
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
    DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: 'offline-only', CLAUDE_CONFIG_DIR: cwd,
    PI_CODING_AGENT_DIR: cwd, PI_SKIP_VERSION_CHECK: '1',
    CLOUD_CODE_URL: base, AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  }
  const pi = engine === 'pi'
  const agy = engine === 'antigravity'
  const model = pi ? 'gemini-4-hydrogen' : agy ? 'gemini-4-hydrogen-high' : 'deepseek-v4-flash'
  const args = pi ? ['--provider', 'probe', '--model', model, '--no-extensions', '--no-skills',
    '--no-session', '--no-prompt-templates', '-p', 'offline fixture']
    : agy ? ['--model', model, '--output-format', 'stream-json', '--print-timeout', '6s', '-p', 'offline fixture']
    : ['--model', model, '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config',
      '--no-chrome', '--permission-mode', 'dontAsk', ...(leaf ? ['--disallowedTools', 'Agent', 'Task'] : []),
      '-p', 'offline fixture']
  if (deny) {
    const tokenFile = join(cwd, 'offline-token')
    await writeFile(tokenFile, 'octh1.fixture', { mode: 0o600 })
    const runner = fileURLToPath(new URL('../efficiencyHookRunner.cjs', import.meta.url))
    const command = [process.execPath, runner, '--protocol=ccb', '--mode=off', '--broker-url=' + base,
      '--broker-token-file=' + tokenFile].map(t => "'" + t.replaceAll("'", "'\\''") + "'").join(' ')
    args.unshift('--settings', JSON.stringify({ hooks: { PreToolUse: [{
      matcher: 'Bash|Shell|^Agent$|^Task$', hooks: [{ type: 'command', command, timeout: 6 }],
    }] } }))
  }
  if (pi) await writeFile(join(cwd, 'models.json'), JSON.stringify({ providers: {
    probe: { baseUrl: base + '/v1', api: 'openai-completions', apiKey: 'offline-only', models: [{ id: model }] },
  } }))
  if (agy) {
    const cli = join(cwd, '.gemini', 'antigravity-cli')
    await mkdir(cli, { recursive: true })
    await writeFile(join(cli, 'antigravity-oauth-token'), JSON.stringify({ auth_method: 'consumer',
      token: { access_token: 'offline-only', token_type: 'Bearer', expiry: '2099-01-01T00:00:00Z' } }), { mode: 0o600 })
  }
  server.on('request', async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    let body = {}
    try { body = JSON.parse(Buffer.concat(chunks).toString()) } catch { /* non-JSON discovery */ }
    if (req.url === '/internal/v3/tool-broker/hook-evaluate') {
      hooks.push([body.toolName, body.callId])
      return res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({ decision: 'deny', reason: 'fixture-budget-denied' }))
    }
    const tools = (body.tools ?? body.request?.tools ?? []).flatMap(t => t.functionDeclarations?.map(f => f.name) ?? [t.name ?? t.function?.name]).filter(Boolean)
    calls.push({ path: req.url.split('?')[0], model: body.model, count: tools.length,
      native: tools.filter(t => /^(Agent|Task|spawn_agent|invoke_subagent)$/i.test(t)) })
    if (agy && !leaf) {
      const path = req.url.split('?')[0]
      const result = path.endsWith('loadCodeAssist') ? { cloudaicompanionProject: 'fixture', currentTier: { id: 'free-tier' } } :
        path.endsWith('listExperiments') ? { experiments: [] } :
        path.endsWith('fetchAvailableModels') ? { models: { [model]: { displayName: model, model: model } },
          modelSorts: [{ name: 'fixture', groups: [{ modelIds: [model] }] }] } :
        path.endsWith('fetchUserInfo') ? { email: 'fixture@example.invalid', name: 'fixture' } :
        path.endsWith('fetchAdminControls') || path.endsWith('retrieveUserQuotaSummary') ? {} : null
      if (result) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
    }
    if (agy) return res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":{"code":403,"message":"offline"}}')
    if (pi) {
      const start = { id: 'offline', model, object: 'chat.completion.chunk', created: 1 }
      const data = [{ ...start, choices: [{ index: 0, delta: { role: 'assistant', content: 'fixture' }, finish_reason: null }] },
        { ...start, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 21, completion_tokens: 1, total_tokens: 22 } }]
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      return res.end(data.map(x => 'data: ' + JSON.stringify(x) + '\n\n').join('') + 'data: [DONE]\n\n')
    }
    if (!req.url.includes('/messages')) return res.writeHead(404).end()
    if (deny && JSON.stringify(body.messages).includes('fixture-budget-denied')) denied = true
    const launch = deny && calls.length === 1
    const message = { id: 'msg_offline', role: 'assistant', model, type: 'message', stop_reason: null,
      usage: { input_tokens: 21, output_tokens: 0 }, content: [] }
    const data = [{ type: 'message_start', message },
      { type: 'content_block_start', index: 0, content_block: launch ?
        { type: 'tool_use', id: 'toolu_fixture', name: 'Agent', input: {} } : { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: launch ?
        { type: 'input_json_delta', partial_json: JSON.stringify({ description: 'offline', prompt: 'mock child only' }) }
        : { type: 'text_delta', text: 'fixture' } },
      { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: launch ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' }]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(data.map(x => 'event: ' + x.type + '\ndata: ' + JSON.stringify(x) + '\n\n').join(''))
  })
  try {
    const proc = spawn(engine, args, { cwd, env, timeout: 15_000 })
    let out = ''
    proc.stdin.end()
    for (const stream of [proc.stdout, proc.stderr]) stream.on('data', data => { out += data.toString().slice(0, 512) })
    const [code] = await once(proc, 'close')
    const evidence = agy ? { discovery: [...new Set(calls.map(c => c.path))] } : { calls }
    console.log(JSON.stringify({ engine, leaf, code, ...evidence, hooks, denied, fixture: out.includes('fixture') }))
    if (agy) {
      assert.equal(code, 1)
      assert.ok(calls.some(c => c.path.includes('loadCodeAssist')))
      if (!leaf) {
        assert.ok(calls.some(c => c.path.includes('fetchAvailableModels')))
        assert.ok(out.includes('invalid model selection'))
      }
      assert.ok(calls.every(c => !c.native.length && !/generateContent/i.test(c.path)))
      return
    }
    assert.equal(code, 0)
    assert.ok(out.includes('fixture'))
    const requests = calls.filter(c => c.count > 0)
    assert.equal(requests.length, deny ? 2 : 1)
    assert.equal(requests[0].model, model)
    assert.deepEqual(requests[0].native, pi || leaf ? [] : ['Agent'])
    if (deny) {
      assert.deepEqual(hooks, [['Agent', 'toolu_fixture']])
      assert.ok(denied, 'broker denial must return to the parent without a child request')
    }
  } finally {
    server.closeAllConnections()
    server.close()
    await rm(cwd, { recursive: true, force: true })
  }
}

await inspect('claude', false, true)
await inspect('claude')
await inspect('claude', true)
await inspect('pi')
await inspect('antigravity', true)
await inspect('antigravity')

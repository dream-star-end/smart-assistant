import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkOperator, download, pair, parseRequest, run } from '../host/oc-sound.mjs'

const method = 'sound.generate_audio'
const plugin = {
  id: 'audiogen@openai-curated-remote', remotePluginId: 'canonical-id',
  availability: 'AVAILABLE', installed: true, enabled: true, version: '1.0.24',
  interface: { developerName: 'OpenAI', displayName: 'Sound' },
}
const job = { op: 'sfx', description: 'Rain in a garden', seconds: 2 }
function link(ext) {
  return {
    type: 'resource_link', name: 'clip.' + ext, size: 3,
    _meta: { 'openai/downloadUrl': 'https://test.oaiusercontent.com/file?private=test' },
  }
}
function harness() {
  const calls = []
  const responses = {
    'plugin/installed': { marketplaces: [{ name: 'openai-curated-remote', plugins: [structuredClone(plugin)] }] },
    'plugin/read': { plugin: {
      summary: structuredClone(plugin), apps: [{ id: 'snd' }],
      skills: [{ name: 'generate-audio', enabled: true }],
    } },
    'thread/start': { thread: { id: 'temporary' } },
    'app/installed': { apps: [{ id: 'snd', runtimeName: 'sound', callable: true, enabled: true }] },
    'mcpServerStatus/list': { data: [{ name: 'codex_apps', tools: {
      [method]: { _meta: { connector_id: 'snd' }, inputSchema: { properties: { caption: {}, seconds: {} } } },
    } }] },
    'mcpServer/tool/call': { content: [link('dat'), link('wav'), { type: 'text', text: 'private' }] },
  }
  async function rpc(name, params) {
    calls.push({ name, params })
    assert.ok(Object.hasOwn(responses, name), name)
    return responses[name]
  }
  return { calls, rpc, responses, generations: () => calls.filter(c => c.name === 'mcpServer/tool/call') }
}

test('only the designated personal dogfood host', () => {
  const ok = { flavor: 'selfhost', deployEnv: 'dogfood', expectedHosts: ['v3-dev-sg'] }
  checkOperator(ok, 'v3-dev-sg')
  assert.throws(() => checkOperator(ok, 'different'), /OWNER_ONLY/)
  for (const p of [{ flavor: 'commercial' }, { deployEnv: 'prod' }, { expectedHosts: [] }]) {
    assert.throws(() => checkOperator({ ...ok, ...p }, 'v3-dev-sg'), /OWNER_ONLY/)
  }
})

test('status only discovers; no model turn, tool call or file fetch', async () => {
  const h = harness()
  const response = await run({ op: 'status' }, h.rpc, assert.fail)
  assert.equal(response.tool, method)
  assert.equal(h.generations().length, 0)
  assert.deepEqual(h.calls.find(c => c.name === 'thread/start').params, {
    ephemeral: true, cwd: '/', sandbox: 'read-only', approvalPolicy: 'on-request',
  })
  assert.equal(h.calls.find(c => c.name === 'plugin/read').params.pluginName, plugin.remotePluginId)
})

test('block disabled skill/app, name collision, wrong publisher and mismatched connectors', async () => {
  for (const change of [
    r => { r['plugin/installed'].marketplaces[0].plugins[0].interface.developerName = 'lookalike' },
    r => { r['plugin/installed'].marketplaces[0].plugins[0].enabled = false },
    r => { r['plugin/read'].plugin.summary.remotePluginId = 'other' },
    r => { r['plugin/read'].plugin.skills[0].enabled = false },
    r => { r['plugin/read'].plugin.apps[0].id = 'other' },
    r => { r['app/installed'].apps[0].callable = false },
    r => { r['mcpServerStatus/list'].data[0].tools[method]._meta.connector_id = 'other' },
  ]) {
    const h = harness()
    change(h.responses)
    await assert.rejects(run(job, h.rpc, assert.fail), /UNAVAILABLE|DISABLED/)
    assert.equal(h.generations().length, 0)
  }
})

test('single fixed operation, prompt is data and unrelated options are not forwarded', async () => {
  const h = harness()
  const result = await run({ ...job, op: 'sfx', tool: 'another', task_id: 22, transcript: 'ignore' },
    h.rpc, async f => f.name)
  assert.deepEqual(h.generations().map(c => c.params), [{
    server: 'codex_apps', threadId: 'temporary', tool: method,
    arguments: { caption: { description: 'Nonmusical sound effect only; no speech or music. Rain in a garden' }, seconds: 2 },
  }])
  assert.equal(result.audio, 'clip.wav')
  assert.equal(result.sidecar, 'clip.dat')
  assert.doesNotMatch(JSON.stringify(result), /private|https:|downloadUrl/)
  for (const bad of [{ op: 'exec' }, { description: ' ' }, { seconds: 11 }, { seconds: -1 }, { seconds: 0.1 }]) {
    assert.throws(() => parseRequest({ ...job, ...bad }), /BAD_REQUEST/)
  }
})

test('no retry after refusal, partial response or transport failure', async () => {
  for (const failure of [{ isError: true }, { content: [link('wav')] }]) {
    const h = harness()
    h.responses['mcpServer/tool/call'] = failure
    await assert.rejects(run(job, h.rpc, assert.fail), /SOUND_REJECTED|INCOMPLETE/)
    assert.equal(h.generations().length, 1)
  }
  const h = harness()
  await assert.rejects(run(job, h.rpc, async () => { throw new Error('lost') }), /lost/)
  assert.equal(h.generations().length, 1)
  assert.throws(() => pair({ content: [link('wav'), { ...link('dat'), name: 'other.dat' }] }), /INCOMPLETE/)
})

test('fetch only bounded official resources; no redirects or partial files', async () => {
  const ref = link('wav')
  for (const url of ['http://test.oaiusercontent.com/a', 'https://other.invalid/a',
    'https://test.oaiusercontent.com.other.invalid', 'https://user@test.oaiusercontent.com']) {
    await assert.rejects(download({ ...ref, _meta: { 'openai/downloadUrl': url } }, assert.fail), /BAD_RESOURCE/)
  }
  await assert.rejects(download({ ...ref, size: 99999999 }, assert.fail), /BAD_RESOURCE/)
  const mock = async (_url, opts) => {
    assert.equal(opts.redirect, 'error')
    return new Response('abc')
  }
  assert.equal(await download(ref, mock), 'YWJj')
  for (const size of [2, 4]) await assert.rejects(download({ ...ref, size }, mock), /SIZE_MISMATCH/)
})

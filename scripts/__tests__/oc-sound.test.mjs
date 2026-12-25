import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkOperator, download, pair, parseRequest, run, runStudio } from '../host/oc-sound.mjs'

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

test('studio: only owner, no arbitrary operation or shared voice capabilities', async () => {
  const h = harness()
  await assert.rejects(runStudio({ uid: '4', ...job }, h.rpc), /OWNER_ONLY/)
  assert.equal(h.calls.length, 0)
  const info = await runStudio({ uid: '3', op: 'status' }, h.rpc, assert.fail)
  assert.deepEqual(info, { ok: true, version: plugin.version, voice: false })
  for (const bad of [{ op: 'clone' }, { op: 'voice' }, { op: 'ambient', seconds: 16 }, { op: 'music', seconds: 61 }])
    await assert.rejects(runStudio({ ...job, uid: '3', ...bad }, h.rpc, assert.fail), /BAD_REQUEST|BAD_VOICE/)
  assert.equal(h.generations().length, 0)
})

test('studio routes effects, ambience and original instrumental prompts to Sound only', async () => {
  for (const [op, seconds, match] of [
    ['sfx', 15, /Nonmusical/], ['ambient', 1, /ambient/], ['music', 60, /instrumental.*No vocals/],
  ]) {
    const h = harness()
    const result = await runStudio({ ...job, uid: '3', op, seconds, tool: 'wrong', voice_id: 'untrusted' },
      h.rpc, async f => f.name)
    assert.equal(h.generations().length, 1)
    const { params } = h.generations()[0]
    assert.equal(params.tool, method)
    assert.equal(params.arguments.seconds, seconds)
    assert.match(params.arguments.caption.description, match)
    assert.equal(params.arguments.voice_id, undefined)
    assert.equal(result.sidecar, 'clip.dat')
    assert.doesNotMatch(JSON.stringify(result), /private|downloadUrl/)
  }
})

test('studio uses public voicecaster list only and cannot forward arbitrary IDs', async () => {
  const h = harness()
  const registry = h.responses['mcpServerStatus/list'].data[0].tools
  for (const name of ['sound.list_voices', 'sound.extend_audio']) registry[name] = { _meta: { connector_id: 'snd' } }
  const voice = { uid: '3', op: 'voice', description: '欢迎。', seconds: 4, style: '', profile: 'female', voice_id: 'private' }
  const rpc = async (name, params) => {
    const result = await h.rpc(name, params)
    return params.tool === 'sound.list_voices' ? { content: [{ type: 'text', text: JSON.stringify({
      source: 'voicecaster', voices: [
        { voice_id: 'voice_other', description: 'English female' },
        { voice_id: 'voice_match', description: 'Mandarin female' },
      ],
    }) }] } : result
  }
  await runStudio(voice, rpc, async f => f.name)
  assert.deepEqual(h.generations().map(c => c.params.tool), ['sound.list_voices', 'sound.extend_audio'])
  assert.deepEqual(h.generations()[0].params.arguments, { source: 'voicecaster' })
  const args = h.generations()[1].params.arguments
  assert.equal(args.voice_id, 'voice_match')
  assert.deepEqual(args.transcript, [{ text: voice.description, throughout: true }])
  await assert.rejects(runStudio({ ...voice, profile: 'other' }, rpc), /BAD_VOICE/)
  registry['sound.extend_audio']._meta.connector_id = 'wrong'
  await assert.rejects(runStudio(voice, rpc), /BAD_VOICE/)
  assert.equal(h.generations().length, 2)
})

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

// OCV5-361: Intelligent UI toggle reaches spawn-time prompts (CCB/Codex) on the next turn.
// A runner that recorded `promptIntelligentUi` (the INTELLIGENT_UI text fingerprint, or false) is
// restarted under the turn lock when the master-side slot no longer matches; unknown (fetch failure /
// non-recording engine) never restarts. OCV5-375: input prediction shares the slot, so turning only it
// off changes the content while the slot stays — that must restart too.
// The master fetch itself is covered in intelligentUi.test.ts; here it is replaced by a stub.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, test, type TestContext } from 'node:test'
import type { OpenClaudeConfig } from '@openclaude/storage'

const home = await mkdtemp(join(tmpdir(), 'oc-iui-restart-'))
process.env.OPENCLAUDE_HOME = home
delete process.env.OC_RUNTIME_CHANNEL
delete process.env.OPENCLAUDE_V3_MASTER_BASE_URL
delete process.env.OPENCLAUDE_V3_CONTAINER_TOKEN
const { closeSessionsDb } = await import('@openclaude/storage')
const { SessionManager } = await import('../sessionManager.js')
const { engineFailureJournal } = await import('../engine/failureJournal.js')
const { __resetIntelligentUiDesiredCacheForTests, __setIntelligentUiDesiredFetchForTests } = await import(
  '../intelligentUiDesired.js'
)

after(async () => {
  __resetIntelligentUiDesiredCacheForTests()
  await closeSessionsDb()
  // The intentional submitTurn throws queue journal writes outside session.lock.
  await engineFailureJournal.drain()
  await rm(home, { recursive: true, force: true })
})

const ON = 'a'.repeat(64)
const ON_NO_PREDICTION = 'b'.repeat(64)
let desired: string | false | undefined
let fetches = 0
beforeEach(() => {
  __resetIntelligentUiDesiredCacheForTests()
  fetches = 0
  __setIntelligentUiDesiredFetchForTests(async () => {
    fetches += 1
    return desired
  })
})

let serial = 0
async function run(t: TestContext, opts: { applied?: string | false; channel?: string }) {
  const id = ++serial
  const dir = join(home, 'fx-' + id)
  await mkdir(dir, { recursive: true })
  const config = {
    version: 1, gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
    auth: { mode: 'subscription', claudeCodePath: '' }, sessions: { dbPath: '' },
    defaults: { model: 'glm-5.3-zai' },
  } as unknown as OpenClaudeConfig
  const sm = new SessionManager(config)
  const session = await sm.getOrCreate({
    sessionKey: `agent:main:${opts.channel ?? 'webchat'}:dm:iui-${id}`,
    agent: { id: 'main', model: 'grok-build', cwd: dir },
    model: 'grok-build',
    executionAuthority: { engine: 'grok', canonicalModel: 'grok-build', source: 'local_catalog' },
    workspaceCwd: dir,
  })
  // Stand-in for a CCB/Codex runner that recorded its spawn-time prompt.
  if (opts.applied !== undefined) {
    Object.defineProperty(session.runner, 'promptIntelligentUi', { get: () => opts.applied, configurable: true })
  }
  const calls: string[] = []
  t.mock.method(session.runner, 'shutdown', async () => { calls.push('shutdown') })
  t.mock.method(session.runner, 'submitTurn', () => {
    calls.push('submitTurn')
    throw new Error('stop-after-submit')
  })
  // The stub throws inside submitTurn, before the turn can settle, so the turn's 30-minute idle timer is
  // never cleared and kept this file's process alive (CI cancelled the gateway job, OCV5-380). Fake it.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await sm.submit(session, 'hi', () => {}).catch(() => {})
  await session.lock
  return calls
}

test('on → off: runner restarted before the turn', { timeout: 15000 }, async (t) => {
  desired = false
  assert.deepEqual((await run(t, { applied: ON })).slice(0, 2), ['shutdown', 'submitTurn'])
})

test('off → on: runner restarted before the turn', { timeout: 15000 }, async (t) => {
  desired = ON
  assert.deepEqual((await run(t, { applied: false })).slice(0, 2), ['shutdown', 'submitTurn'])
})

test('only input prediction turned off (slot stays, text changes): runner restarted', { timeout: 15000 }, async (t) => {
  desired = ON_NO_PREDICTION
  assert.deepEqual((await run(t, { applied: ON })).slice(0, 2), ['shutdown', 'submitTurn'])
})

test('unchanged: no restart', { timeout: 15000 }, async (t) => {
  desired = ON
  const calls = await run(t, { applied: ON })
  assert.equal(calls.includes('shutdown'), false)
  assert.ok(calls.includes('submitTurn'))
})

test('master unreachable (undefined): never restarts — failure is not "off"', { timeout: 15000 }, async (t) => {
  desired = undefined
  const calls = await run(t, { applied: ON })
  assert.equal(calls.includes('shutdown'), false)
  assert.ok(calls.includes('submitTurn'))
})

test('engines that rebuild per turn (no record): no lookup, no restart', { timeout: 15000 }, async (t) => {
  desired = false
  const calls = await run(t, {})
  assert.equal(calls.includes('shutdown'), false)
  assert.equal(fetches, 0)
})

test('non-webchat session: no lookup, no restart', { timeout: 15000 }, async (t) => {
  desired = ON
  const calls = await run(t, { applied: false, channel: 'wechat' })
  assert.equal(calls.includes('shutdown'), false)
  assert.equal(fetches, 0)
})

test('assistant orchestrator session: applied=false matches orchestrator prompt and never restarts for global IUI or URL/keyword toolsets', { timeout: 15000 }, async (t) => {
  const { registerAssistantOrchestratorChecker } = await import('../engine/assistantOrchestratorHook.js')
  const { extractTurnOptions } = await import('../inbound/precheck.js')
  desired = ON
  const id = ++serial
  const dir = join(home, `fx-orch-${id}`)
  await mkdir(dir, { recursive: true })
  const sessionKey = `agent:main:webchat:dm:web-assistant-iui-${id}`
  registerAssistantOrchestratorChecker((key) => key === sessionKey)
  try {
    const config = {
      version: 1,
      gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
      auth: { mode: 'subscription', claudeCodePath: '' },
      sessions: { dbPath: '' },
      defaults: { model: 'glm-5.3-zai', toolsets: ['core'] },
      toolsets: { core: [], browser: ['browser'], 'web-context': ['web-context'] },
    } as unknown as OpenClaudeConfig
    const sm = new SessionManager(config)
    const session = await sm.getOrCreate({
      sessionKey,
      agent: { id: 'main', model: 'grok-build', cwd: dir },
      model: 'grok-build',
      executionAuthority: { engine: 'grok', canonicalModel: 'grok-build', source: 'local_catalog' },
      workspaceCwd: dir,
    })
    Object.defineProperty(session.runner, 'promptIntelligentUi', { get: () => false, configurable: true })
    const calls: string[] = []
    t.mock.method(session.runner, 'shutdown', async () => { calls.push('shutdown') })
    t.mock.method(session.runner, 'submitTurn', () => {
      calls.push('submitTurn')
      throw new Error('stop-after-submit')
    })
    t.mock.timers.enable({ apis: ['setTimeout'] })
    await sm.submit(session, 'hi', () => {}, undefined, undefined, undefined, undefined, {
      promptProof: { scope: 'session', privacy: false, intelligentUi: ON },
    } as any).catch(() => {})
    await session.lock
    assert.equal(calls.includes('shutdown'), false)
    assert.equal(fetches, 0)

    const host = { deps: { config }, lastActiveChannel: new Map() } as any
    const routeBuilders = {
      buildCodex: () => null,
      buildGrok: () => null,
      buildZcode: () => null,
      buildAntigravity: () => null,
    }
    const frame = {
      channel: 'webchat',
      peer: { id: `web-assistant-iui-${id}`, kind: 'dm' },
      content: { text: '打开网页 https://example.com 用浏览器搜索一下' },
    } as any
    const orchOpts = extractTurnOptions(host, frame, { id: 'main', toolsets: ['core'] } as any, sessionKey, undefined, undefined, routeBuilders)
    assert.deepEqual(orchOpts.effectiveToolsets, ['core'])

    const normalKey = `agent:main:webchat:dm:webmy-normal-${id}`
    const normalOpts = extractTurnOptions(host, frame, { id: 'main', toolsets: ['core'] } as any, normalKey, undefined, undefined, routeBuilders)
    assert.deepEqual(normalOpts.effectiveToolsets, ['core', 'browser'])
  } finally {
    registerAssistantOrchestratorChecker(null)
  }
})

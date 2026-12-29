import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import type { TurnParams } from '../engine/engineAdapter.js'
import type { PermissionRequest } from '../engine/engineEvents.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import { DESKTOP_COMPUTER_TOOL } from '../execEnv/desktopComputer.js'
import {
  desktopComputerTurnSettings, desktopToolHostEnvironment, laneStandbySelection,
  standbyToolHostInheritance,
} from '../gatewayRuntimeSettings.js'
import { desktopShellEnvironment } from '../execEnv/desktopNodeToolHelpers.js'
import { DesktopNodeToolHost } from '../execEnv/desktopNodeToolHost.js'
import { compileCc5ToolCatalog } from '../execEnv/remoteToolCatalog.js'
import { RemoteLaneToolBroker } from './containerLaneBroker.js'
import {
  applyToolCallObservedStarted, completeAdapterToolResult, createAdapterTurnStreamState,
  rawUsageFromCounters,
} from './remoteAdapterHelpers.js'
import {
  buildWireCatalogTools, desktopComputerPortForTurn, handleLaneHostPermission,
  spawnOrClaimLaneToolHost,
} from './remoteToolHostLifecycle.js'

const env = { OPENCLAUDE_DESKTOP_EXEC_ENV: '1', OC_DESKTOP_COMPUTER_USE: '1' }
const main = { agentId: 'main', sessionKey: 'agent:main:webchat:dm:desktop-window' } as EngineCreateOpts
const identity = { nativeSessionId: 'desktop-test', toolUseId: 'desktop-call', turnKey: 'a'.repeat(64) }
const pending = { reason: 'computer-risk', summary: '在当前应用中输入一行文字' }
const typed = { action: 'type', frame: 'frame-1', text: 'private-user-input' }
const observed = { content: [{ type: 'text', text: 'window-label-private' }], isError: false }
const screenshot = {
  content: [...observed.content, { type: 'image', data: 'cHJpdmF0ZQ==', mimeType: 'image/jpeg' }],
  isError: false,
}
type Message = Record<string, unknown>

class Parent extends EventEmitter {
  requests: Message[] = []
  prepare?: Message = { ok: true, approval: pending }
  execute?: Message = { ok: true, result: observed }
  postMessage(request: Message): void {
    this.requests.push(structuredClone(request))
    const reply = request.phase === 'prepare' ? this.prepare : request.phase === 'execute' ? this.execute : null
    if (reply) this.reply(request, reply)
  }
  reply(request: Message, reply: Message) {
    this.emit('message', { data: { type: 'clarvy:computer-result', id: request.id, phase: request.phase, ...reply } })
  }
  phases() { return this.requests.map(item => item.phase) }
}

async function workspace(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'oc-computer-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  return { cwd, mcpConfigPath: null, settingsPath: null, disallowedTools: [] as string[] }
}
const allow = async () => ({ behavior: 'allow' })

it('separates host selection, desktop launch, shell and standby inputs with no ambient fallback on {}', () => {
  const base = {
    ...env, PATH: 'base-path', HOME: 'base-home', OC_CC5_TOOLHOST_STANDBY: '0',
    OPENCLAUDE_ENGINE_CWD: '/workspace', OPENCLAUDE_PROJECT_ROOTS_FILE: '/roots',
    OPENCLAUDE_DEFAULT_WORKSPACE: '/home', OPENCLAUDE_ADD_DIRS: '/data', OPENCLAUDE_GIT_BASH: 'bash',
    OC_TOOL_BROKER_TOKEN: 'private', NODE_OPTIONS: 'host-only', CLARVY_PRIVATE: 'local-only',
    oc_desktop_computer_use: '0', ANTHROPIC_AUTH_TOKEN: 'not-for-tools',
  }
  const overlay = { PATH: 'turn-path', OPENCLAUDE_ENGINE_CWD: '/workspace/turn', ELECTRON_RUN_AS_NODE: '1' }
  assert.deepEqual(laneStandbySelection(base), { OC_CC5_TOOLHOST_STANDBY: '0', OPENCLAUDE_DESKTOP_EXEC_ENV: '1' })
  const projected = desktopToolHostEnvironment(overlay, base)
  assert.deepEqual(projected, {
    ...env, PATH: 'turn-path', HOME: 'base-home',
    OPENCLAUDE_ENGINE_CWD: '/workspace/turn', OPENCLAUDE_PROJECT_ROOTS_FILE: '/roots',
    OPENCLAUDE_DEFAULT_WORKSPACE: '/home', OPENCLAUDE_ADD_DIRS: '/data', OPENCLAUDE_GIT_BASH: 'bash',
  })
  assert.deepEqual(desktopShellEnvironment(projected), desktopShellEnvironment({ ...base, ...overlay }))
  assert.deepEqual(desktopToolHostEnvironment({}, {}), {})
  assert.equal(standbyToolHostInheritance(base).OC_TOOL_BROKER_TOKEN, undefined)
  assert.equal(standbyToolHostInheritance(base).ANTHROPIC_AUTH_TOKEN, undefined)
  assert.equal(standbyToolHostInheritance(base).PATH, 'base-path')
})

it('projects only the two live desktop switches and never widens turn eligibility', () => {
  const port = new Parent()
  const source = { ...env, HOME: 'unrelated', PATH: 'ignored' }
  const read = () => desktopComputerTurnSettings(source)
  assert.deepEqual(read(), env)
  assert.equal(desktopComputerPortForTurn(main, {}, false, read(), port), port)
  assert.equal(desktopComputerPortForTurn(main, {}, true, read(), port), undefined)
  source.OC_DESKTOP_COMPUTER_USE = '0'
  assert.equal(desktopComputerPortForTurn(main, {}, false, read(), port), undefined)
  source.OC_DESKTOP_COMPUTER_USE = '1'
  source.OPENCLAUDE_DESKTOP_EXEC_ENV = '0'
  assert.equal(desktopComputerPortForTurn(main, {}, false, read(), port), undefined)
  assert.equal(desktopComputerPortForTurn(main, {}, false, desktopComputerTurnSettings({}), port), undefined)
})

it('publishes Computer only in a live interactive desktop main lane, never as a shell capability', async t => {
  const profile = await workspace(t)
  const port = new Parent()
  assert.equal(desktopComputerPortForTurn(main, {}, false, env, port), port)
  assert.equal(desktopComputerPortForTurn(main, {}, true, env, port), undefined)
  for (const overrides of [
    { agentId: 'advisor' }, { sessionKey: 'agent:main:webchat:group:g' },
    { sessionKey: 'agent:main:webchat:dm:p:delegate:1' }, { sessionKey: 'agent:main:cron:dm:a' },
    { delegationDepth: 1 }, { workload: 'cron' }, { hermeticNoTools: true }, { skillEvalMode: true }, { permissionMode: 'plan' },
  ]) assert.equal(desktopComputerPortForTurn({ ...main, ...overrides }, {}, false, env, port), undefined)
  assert.deepEqual(desktopShellEnvironment({ ...env, PATH: 'valid', oc_desktop_computer_use: '1' }), { PATH: 'valid' })
  const disabled = [
    new DesktopNodeToolHost(profile, allow, env),
    new DesktopNodeToolHost(profile, undefined, env, { computerPort: port }),
    new DesktopNodeToolHost(profile, allow, { ...env, OPENCLAUDE_DESKTOP_EXEC_ENV: '0' }, { computerPort: port }),
    new DesktopNodeToolHost(profile, allow, { ...env, OC_DESKTOP_COMPUTER_USE: '0' }, { computerPort: port }),
    new DesktopNodeToolHost({ ...profile, disallowedTools: ['Computer'] }, allow, env, { computerPort: port }),
  ]
  for (const host of disabled) {
    assert.equal((await host.tools()).some(tool => tool.name === 'Computer'), false)
    assert.equal((await host.execute('Computer', { action: 'list' }, identity)).isError, true)
    await host.close()
  }
  assert.deepEqual(port.requests, [])
  for (const driverId of ['ccb', 'codex', 'antigravity']) {
    const { host } = await spawnOrClaimLaneToolHost({
      executionRoot: profile.cwd, profile, driverId, laneOptions: {}, env: {}, baseEnv: env, onPermission: allow,
      computerPort: desktopComputerPortForTurn(main, {}, false, env, port),
    })
    const catalog = compileCc5ToolCatalog(await host.tools())
    assert.equal(catalog.clientNameByRemoteName.mcp__ocbridge__Computer, 'Computer')
    assert.deepEqual(buildWireCatalogTools(catalog).filter(tool => tool.name === 'Computer'), [DESKTOP_COMPUTER_TOOL])
    await host.close()
  }
})

it('forwards one exact permission frame per prepared action, not user input, then sends identity only', async t => {
  const port = new Parent()
  const requests: PermissionRequest[] = []
  const turn = {
    abort: new AbortController(), cancelRequested: false, onPermission: async (req: PermissionRequest) => {
      requests.push(req)
      return { behavior: 'allow', updatedInput: req.input }
    },
  }
  const host = new DesktopNodeToolHost(await workspace(t), raw => handleLaneHostPermission({
    raw, turn, isStopping: () => false,
  }), env, { computerPort: port })
  t.after(() => host.close())
  for (const reason of ['computer-access', 'computer-capture', 'computer-risk', 'computer-critical']) {
    port.prepare = { ok: true, approval: { ...pending, reason, unsafe: 'ignored' } }
    assert.deepEqual(await host.execute('Computer', typed, identity), observed)
    const req = requests.at(-1)!
    assert.deepEqual(req, {
      requestId: req.requestId, toolName: 'Computer', toolUseId: identity.toolUseId,
      input: { computerReason: reason, summary: pending.summary },
    })
    const [prepare, execute] = port.requests.slice(-2)
    assert.deepEqual(prepare, { type: 'clarvy:computer', phase: 'prepare', id: prepare.id,
      sessionId: identity.nativeSessionId, toolUseId: identity.toolUseId, turnKey: identity.turnKey, args: typed })
    assert.deepEqual(execute, { type: 'clarvy:computer', phase: 'execute', id: prepare.id,
      sessionId: identity.nativeSessionId, toolUseId: identity.toolUseId, turnKey: identity.turnKey })
  }
  assert.equal(requests.length, 4)
  assert.equal(new Set(port.requests.map(r => r.id)).size, 4)
  assert.equal(port.listenerCount('message'), 0)
})

it('fails closed on missing approvals, altered decisions, stale replies, malformed actions and unexpected images', async t => {
  const profile = await workspace(t)
  for (const reply of [
    { behavior: 'deny' }, { behavior: 'allow', updatedInput: { ...typed } }, {},
  ]) {
    const port = new Parent()
    const host = new DesktopNodeToolHost(profile, async () => reply, env, { computerPort: port })
    assert.equal((await host.execute('Computer', typed, identity)).isError, true)
    assert.deepEqual(port.phases(), ['prepare', 'cancel'])
    assert.equal(port.listenerCount('message'), 0)
    await host.close()
  }
  const port = new Parent()
  const host = new DesktopNodeToolHost(profile, allow, env, { computerPort: port })
  t.after(() => host.close())
  for (const args of [
    { action: 'bash' }, { action: 'open', command: 'invalid' }, { ...typed, text: 'x\x00y' },
    { action: 'click', x: -1, y: 0 }, { action: 'scroll', delta: 0 }, { action: 'key', key: 'alt+f4' },
    { action: 'click', frame: 'frame-1', ref: 'c0' }, { action: 'click', frame: 'frame-1', ref: 'c1000' },
  ]) assert.equal((await host.execute('Computer', args, identity)).isError, true)
  assert.deepEqual(port.requests, [])
  for (const approval of [undefined, { ...pending, reason: 'invalid' }, { ...pending, summary: 'x\ny' }]) {
    port.prepare = { ok: true, approval }
    assert.equal((await host.execute('Computer', typed, identity)).isError, true)
    assert.deepEqual(port.phases().slice(-2), ['prepare', 'cancel'])
  }
  port.prepare = undefined
  port.execute = { ok: true, result: screenshot }
  const pendingCall = host.execute('Computer', { action: 'list' }, identity)
  await tick()
  const active = port.requests.at(-1)!
  port.reply(active, { ok: true, phase: 'execute', approval: null })
  port.reply(active, { ok: true, id: 'other', approval: null })
  await tick()
  assert.equal(port.requests.at(-1), active)
  port.reply(active, { ok: true, approval: null })
  assert.equal((await pendingCall).isError, true)
  assert.deepEqual(port.phases().slice(-3), ['prepare', 'execute', 'cancel'])
})

it('serializes the display across sessions and releases IPC on abort, denial and close without replay', async t => {
  const profile = await workspace(t)
  const port = new Parent()
  for (const phase of ['prepare', 'approval', 'execute']) {
    port.requests.length = 0
    port.prepare = phase === 'prepare' ? undefined : { ok: true, approval: phase === 'approval' ? pending : null }
    port.execute = undefined
    const host = new DesktopNodeToolHost(profile, () => new Promise(() => {}), env, { computerPort: port })
    const another = new DesktopNodeToolHost(profile, allow, env, { computerPort: port })
    const ctrl = new AbortController()
    const call = host.execute('Computer', typed, identity, { signal: ctrl.signal })
    await host.waitReady()
    await tick()
    assert.equal((await another.execute('Computer', typed, { ...identity, nativeSessionId: 'other' })).isError, true)
    const rejected = assert.rejects(call, /CC5_TOOLHOST_CALL_CANCELLED/)
    if (phase === 'approval') await host.close()
    else ctrl.abort()
    await rejected
    assert.deepEqual(port.phases(), phase === 'execute' ? ['prepare', 'execute', 'cancel'] : ['prepare', 'cancel'])
    assert.equal(port.listenerCount('message'), 0)
    port.reply(port.requests[0], { ok: true, approval: null })
    assert.equal(port.requests.at(-1)?.phase, 'cancel')
    await Promise.all([host.close(), another.close()])
  }
})

it('delivers text and JPEG through the real lane broker but never stores them in its durable receipt', async t => {
  const profile = await workspace(t)
  const port = new Parent()
  port.prepare = { ok: true, approval: { ...pending, reason: 'computer-capture' } }
  port.execute = { ok: true, result: screenshot }
  const host = new DesktopNodeToolHost(profile, allow, env, { computerPort: port })
  t.after(() => host.close())
  const broker = new RemoteLaneToolBroker({
    operationId: 'desktop-test', sessionKey: main.sessionKey, walDir: join(profile.cwd, 'wal'),
  })
  t.after(() => broker.dispose())
  const call = {
    host, callId: identity.toolUseId, clientToolName: 'Computer', arguments: { action: 'screenshot', frame: 'private-frame' },
    schema: DESKTOP_COMPUTER_TOOL.inputSchema, authorityTurnId: 'sample-turn', turnKey: identity.turnKey,
    nativeSessionUuid: identity.nativeSessionId, readOnly: false,
  }
  assert.deepEqual(await broker.executeHostTool(call), screenshot)
  assert.equal((await broker.executeHostTool(call)).isError, true)
  assert.deepEqual(port.phases(), ['prepare', 'execute'])
  const names = await readdir(profile.cwd, { recursive: true, withFileTypes: true })
  const files = names.filter(f => f.isFile())
  assert.ok(files.length)
  for (const file of files) {
    const receipt = await readFile(join(file.parentPath, file.name), 'utf8')
    assert.doesNotMatch(receipt, /window-label-private|private-frame|cHJpdmF0ZQ==/)
  }
})

it('chat stream and recoverable tool state do not retain typing, screen labels or images', () => {
  const events: unknown[] = []
  const params: TurnParams = {
    input: 'test', sessionTotals: { totalCostUSD: 0, turns: 0 },
    onEvent: event => { events.push(event) }, toolUseIdToName: new Map(),
  }
  const state = createAdapterTurnStreamState(rawUsageFromCounters({}))
  const base = { state, callId: 'a', toolName: 'Computer', nextOrdinal: () => 1 }
  applyToolCallObservedStarted({ ...base, arguments: typed, params })
  completeAdapterToolResult({ ...base, content: screenshot.content, isError: false, finalized: false, onEvent: params.onEvent })
  const serialized = JSON.stringify([events, state.toolsById.get('a')])
  assert.match(serialized, /"action":"type"/)
  assert.doesNotMatch(serialized, /private-user-input|frame-1|window-label-private|cHJpdmF0ZQ==/)
})

it('accepts multiline text, expanded everyday keys and 3-digit control/window refs', async t => {
  const profile = await workspace(t)
  const port = new Parent()
  port.prepare = { ok: true, approval: null }
  port.execute = { ok: true, result: observed }
  const host = new DesktopNodeToolHost(profile, allow, env, { computerPort: port })
  t.after(() => host.close())
  for (const args of [
    { action: 'type', frame: 'frame-1', text: 'https://example.com\nalice@example.com\t20261229' },
    { action: 'key', frame: 'frame-1', key: 'backspace' },
    { action: 'key', frame: 'frame-1', key: 'delete' },
    { action: 'key', frame: 'frame-1', key: 'space' },
    { action: 'key', frame: 'frame-1', key: 'home' },
    { action: 'key', frame: 'frame-1', key: 'end' },
    { action: 'key', frame: 'frame-1', key: 'pageup' },
    { action: 'key', frame: 'frame-1', key: 'pagedown' },
    { action: 'key', frame: 'frame-1', key: 'primary+z' },
    { action: 'key', frame: 'frame-1', key: 'primary+t' },
    { action: 'key', frame: 'frame-1', key: 'primary+w' },
    { action: 'click', frame: 'frame-1', ref: 'c120' },
    { action: 'focus', frame: 'frame-1', ref: 'w105' },
  ]) {
    assert.deepEqual(await host.execute('Computer', args, identity), observed)
  }
})


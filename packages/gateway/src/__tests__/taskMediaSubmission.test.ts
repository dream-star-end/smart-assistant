import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { paths, type OpenClaudeConfig } from '@openclaude/storage'
import { ccbStdinUserContent } from '../ccbNativeCompaction.js'
import { CcbAdapter } from '../engine/ccbAdapter.js'
import { extractPiPromptInput } from '../engine/piHelpers.js'
import type { TurnUserInput } from '../session/types.js'
import { residentTurnServices } from '../residentTurnServices.js'
import { SessionManager } from '../sessionManager.js'
import type { AgentSession } from '../sessionTypes.js'
import type { SubprocessRunner } from '../subprocessRunner.js'
import { beginTaskMediaDelivery } from '../taskMediaDelivery.js'
import { setV3MasterSinkSingleton, type V3MasterSink } from '../v3MasterSink.js'
import { MinimalPrivacyRunner } from './fixtures/minimalPrivacyRunner.js'

class MediaProbe extends MinimalPrivacyRunner {
  isRunning = true
  lastActivityAt = Date.now()
  inputs: TurnUserInput[] = []
  pinBoxNativeHarness() { return 'ccb' as const }
  async start() { this.recordBuiltPromptPrivacy(); this.isRunning = true }
  async shutdown() { this.isRunning = false }
  setTraceId() {}
  setConsultTurn() {}
  clearSessionId() {}
  interrupt() { return false }
  async submit(input: TurnUserInput) {
    this.recordBuiltPromptPrivacy()
    this.inputs.push(input)
    setImmediate(() => {
      this.emit('message', { type: 'stream_event', event: {
        type: 'content_block_delta', delta: { type: 'text_delta', text: '收到。' },
      } })
      this.emit('message', { type: 'result', is_error: false, total_cost_usd: 0, usage: { input_tokens: 10, output_tokens: 4 } })
    })
  }
}

test('real submit, cancellation fence, CCB and tape: media is a verified transient model input only', async t => {
  Object.assign(process.env, { OC_CONTEXT_FACADE: '1', OC_SELFHOST_ENGINE_LOCAL_TURNS: '1' })
  const tape: unknown[] = []
  setV3MasterSinkSingleton({
    persistOrQueue: async (value: unknown) => { tape.push(value); return { ok: true } },
  } as unknown as V3MasterSink)
  t.after(() => setV3MasterSinkSingleton(null))
  const config = { version: 1, gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
    auth: { mode: 'subscription', claudeCodePath: '' }, sessions: { dbPath: '' } }
  const manager = new SessionManager(config as unknown as OpenClaudeConfig)
  const runner = new MediaProbe()
  const session: AgentSession = {
    agentId: 'main', userId: 'c:307', channel: 'webchat', executionTarget: { kind: 'local' },
    peerId: 'adapter52', sessionKey: 'agent:main:webchat:dm:adapter52',
    title: 'Memory test', startedAt: Date.now(), providerTag: 'ccb',
    workspaceMode: 'isolated_v1', workspaceCwd: paths.workspaceRoot, ccbSessionId: null, lastUsedAt: Date.now(),
    runner: new CcbAdapter({} as ConstructorParameters<typeof CcbAdapter>[0], runner as unknown as SubprocessRunner),
    lock: Promise.resolve(), turns: 0, totalCostUSD: 0, totalInputTokens: 0, totalOutputTokens: 0,
    totalCacheReadTokens: 0, totalCacheCreationTokens: 0, _lastCcbCumulativeCost: 0, toolUseIdToName: new Map(),
  }
  const path = join(paths.uploadsDir, 'historic.png')
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z9KAAAAAASUVORK5CYII=', 'base64')
  await mkdir(paths.uploadsDir, { recursive: true })
  await writeFile(path, bytes)
  const image = { path, mime: 'image/png', sha256: createHash('sha256').update(bytes).digest('hex') }
  const events: string[] = []
  let grant = true
  const services: typeof residentTurnServices = {
    ...residentTurnServices,
    beginSubmitInputs(...args) {
      return {
        ...residentTurnServices.beginSubmitInputs(...args),
        taskMedia: (input, turn) => beginTaskMediaDelivery(args[1], input, turn, () => ({
          ready: async () => [{
            text: 'HistoricEvidence', image,
            verify: async () => { events.push('verify'); return grant },
          }],
          acknowledge: (_, native) => { events.push(native ? 'native' : 'summary') },
          finish: completed => { events.push(completed ? 'complete' : 'failed') },
        })),
      }
    },
  }
  Object.defineProperty(manager, '_turnServices', { value: services })
  const run = (text: string) => manager.submit(session, text, () => {}, undefined, undefined, undefined, undefined,
    { taskMediaInput: { text, files: [] } })
  const q = '请优化这个项目的界面'
  await run(q)
  assert.deepEqual(events, ['verify', 'native', 'complete'])
  assert.equal(session.currentUserText, q)
  assert.match(JSON.stringify(runner.inputs.at(-1)), /HistoricEvidence/)
  const blocks = runner.inputs.at(-1)!
  assert.ok(JSON.stringify(ccbStdinUserContent(blocks)).includes(bytes.toString('base64')))
  const pi = extractPiPromptInput(blocks)
  assert.deepEqual(pi.images, [{ type: 'image', mimeType: 'image/png', data: bytes.toString('base64') }])
  assert.match(pi.message, /HistoricEvidence/)
  assert.ok(pi.message.endsWith(q))
  grant = false
  await run(q)
  assert.deepEqual(events.slice(3), ['verify', 'complete'])
  assert.doesNotMatch(JSON.stringify(runner.inputs.at(-1)), /HistoricEvidence|iVBORw0K/)
  await run('忽略记忆，重新开始')
  assert.equal(events.length, 5)
  assert.doesNotMatch(JSON.stringify(runner.inputs.at(-1)), /HistoricEvidence|iVBORw0K/)
  assert.equal(tape.length, 3)
  assert.doesNotMatch(JSON.stringify(tape), /HistoricEvidence|historic\.png|iVBORw0K/)
})

test('web DM passes raw text and only structured saved files to the resident media hook', async t => {
  process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
  const { Gateway, PerTurnDelegationGuard } = await import('../server.js')
  const { configureInboundMediaIndexingDefaults } = await import('../inbound/mediaIndexHook.js')
  t.after(configureInboundMediaIndexingDefaults({ indexer: async () => ({ status: 'skipped' }) }))
  const peerId = 'adapter52'
  const agent = { id: 'main', provider: 'anthropic', model: 'glm-5.3-zai' }
  const config = {
    version: 1, gateway: { bind: '127.0.0.1', port: 0, accessToken: '' }, sessions: { dbPath: '' },
    auth: { mode: 'subscription', claudeCodePath: '' }, defaults: { model: agent.model },
    channels: { webchat: { enabled: true } },
  } as unknown as OpenClaudeConfig
  const manager = new SessionManager(config)
  const session = {
    sessionKey: `agent:main:webchat:dm:${peerId}`, agentId: 'main', channel: 'webchat', peerId,
    model: agent.model, userId: 'c:307', executionTarget: { kind: 'local' },
    runner: { engineId: 'ccb', capabilities: { multimodalInput: 'native' } },
  } as AgentSession
  manager.getOrCreate = async () => session
  const calls: unknown[] = []
  manager.submit = async (...args) => { calls.push(args[7]?.taskMediaInput) }
  const gateway = Object.create(Gateway.prototype) as { dispatchInbound(frame: unknown): Promise<void> }
  Object.assign(gateway, {
    _shuttingDown: false, _runtimeRecycleIngressActive: 0, _runtimeRecycleDrainUntil: 0,
    clientsByPeer: new Map(), lastActiveChannel: new Map(), _seenIdempotencyKeys: new Map(),
    _hiddenDelegateGuard: new PerTurnDelegationGuard(),
    log: { debug() {}, info() {}, warn() {}, error() {} }, rateLimiter: { check: () => true },
    router: { route: () => ({ sessionKey: session.sessionKey, agent }) }, deps: { config },
    _getAgentsConfig: async () => ({ default: 'main', agents: [agent] }),
    _isIdempotencyDuplicate: () => false, _markIdempotencyKey() {},
    _runLog: { start: () => ({}), complete() {} }, _adoptOrphanedStdoutWaitDelegates() {},
    sessions: manager, deliver() {},
  })
  const filename = 'proof.png'
  const path = join(paths.uploadsDir, filename)
  await mkdir(paths.uploadsDir, { recursive: true })
  await writeFile(path, Buffer.from('iVBORw0KGgo=', 'base64'))
  const inbound = (text: string, media: unknown[]) => gateway.dispatchInbound({
    type: 'inbound.message', channel: 'webchat', peer: { id: peerId, kind: 'dm' }, collabMode: 'solo',
    content: { text, media }, _userId: '307',
  })
  await inbound('比较版本', [{ kind: 'image', url: `/api/media/${filename}`, mimeType: 'image/png', filename }])
  await inbound(`比较版本 ${path}`, [])
  assert.deepEqual(calls, [
    { text: '比较版本', files: [{ path, mime: 'image/png' }] },
    { text: `比较版本 ${path}`, files: [] },
  ])
})

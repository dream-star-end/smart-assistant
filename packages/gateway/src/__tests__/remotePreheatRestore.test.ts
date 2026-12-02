import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { OpenClaudeConfig } from '@openclaude/storage'
import type { EngineCreateOpts } from '../engine/registry.js'

const home = await mkdtemp(join(tmpdir(), 'remote-preheat-restore-'))
process.env.OPENCLAUDE_HOME = home
Reflect.deleteProperty(process.env, 'OC_RUNTIME_CHANNEL')
Reflect.deleteProperty(process.env, 'OC_MODEL_AUTHORITY')

const { closeSessionsDb } = await import('@openclaude/storage')
const { SessionManager } = await import('../sessionManager.js')
const { registerEngine, registerRemoteDriverAdapter } = await import('../engine/registry.js')
const { assertFreshCc5Session } = await import('../cc5SessionBackend.js')
const { cc5ResumeId } = await import('../engine/cc5ResumeId.js')
const { runSessionPreheat } = await import('../sessionPreheat.js')
const { bootAutoResume } = await import('../gatewayLifecycle.js')
const { autoResumeFromHello } = await import('../wsConnection.js')
const { MinimalPrivacyRunner } = await import('./fixtures/minimalPrivacyRunner.js')

after(async () => {
  await closeSessionsDb()
  await rm(home, { recursive: true, force: true })
})

const REMOTE_AGY_MODEL = 'antigravity-gemini-4-neon-remote'
const LOCAL_CCB_MODEL = 'deepseek-v4-flash'

class FixtureRunner extends MinimalPrivacyRunner {
  sessionId: string | null = null
  isRunning = false
  lastActivityAt = Date.now()
  readonly executionBackend: EngineCreateOpts['executionBackend']
  constructor(opts: EngineCreateOpts) {
    super()
    this.executionBackend = opts.executionBackend
    this.sessionId = opts.resumeSessionId ?? null
  }
  get nativeSessionId() {
    return this.sessionId
  }
  async start() {
    throw new Error('NO_MODEL_OR_PROCESS_ALLOWED')
  }
  async shutdown() {
    this.isRunning = false
  }
  clearSessionId() {
    this.sessionId = null
  }
  setModel() {}
  setResumeSessionId(id: string) {
    this.sessionId = id
  }
  async waitForOutputDrain() {}
  interrupt() {
    return false
  }
}

const created: EngineCreateOpts[] = []
registerEngine('antigravity', (opts) => {
  created.push(opts)
  return new FixtureRunner(opts) as never
})
registerRemoteDriverAdapter((opts) => {
  created.push(opts)
  return new FixtureRunner(opts) as never
})
registerEngine('ccb', (opts) => {
  created.push(opts)
  return new FixtureRunner(opts) as never
})

const config = {
  version: 1,
  gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
  auth: { mode: 'subscription', claudeCodePath: '' },
  sessions: { dbPath: '' },
  defaults: { model: LOCAL_CCB_MODEL },
} as unknown as OpenClaudeConfig

test('remote-driver-v4 chat pre-warmed with an empty local CCB runner after restart still resumes its bound remote lane without engine-switch notice', async () => {
  const sm = new SessionManager(config)
  const m = sm as any
  m._saveResumeMap = () => {}

  const peer = 'web_remote_v4_preheat_1'
  const sessionKey = `agent:main:webchat:dm:${peer}`
  const operationId = randomUUID()
  const nativeId = randomUUID()
  const storedResumeId = `remotev4:${operationId}:${nativeId}`
  m._resumeMap.set(sessionKey, storedResumeId)
  m._resumeMapProvider.set(sessionKey, 'antigravity')

  assert.equal(sm.hasRemoteBoundResume(sessionKey), true)

  const base = {
    sessionKey,
    peerId: peer,
    channel: 'webchat',
    agent: { id: 'main', cwd: home },
    workspaceCwd: home,
  }

  // Simulate an empty local CCB pre-warm landing before the signed remote turn.
  const preheated = await sm.getOrCreate({
    ...base,
    model: LOCAL_CCB_MODEL,
    preheatOnly: true,
    executionAuthority: { engine: 'ccb', canonicalModel: LOCAL_CCB_MODEL, source: 'local_catalog' },
  } as never)
  assert.equal(preheated.turns, 0)
  assert.equal(preheated.runner.nativeSessionId, null)
  assert.equal(preheated.runner.executionBackend, undefined)

  const executionBackend = {
    kind: 'remote-driver-v4' as const,
    version: 4 as const,
    engineId: 'antigravity',
    authorityEngine: 'antigravity' as const,
    driverId: 'antigravity',
    driverVersion: '1.0.0',
    sessionKey,
    operationId,
    generation: '3',
    profileId: 'default',
    authEpoch: 'epoch-1',
  }

  const resumed = await sm.getOrCreate({
    ...base,
    model: REMOTE_AGY_MODEL,
    executionAuthority: {
      engine: 'antigravity',
      canonicalModel: REMOTE_AGY_MODEL,
      source: 'bridge_signed',
      executionBackend,
    },
  } as never)

  assert.deepEqual(resumed.runner.executionBackend, executionBackend)
  assert.equal(resumed.runner.nativeSessionId, storedResumeId)
  assert.equal(resumed._contextRebuildNotice, undefined)
})

test('cc5-interactive-v1 chat pre-warmed with an empty local runner after restart resumes matching binding', async () => {
  const operationId = randomUUID()
  const nativeId = randomUUID()
  const sessionKey = 'agent:main:webchat:dm:cc5_preheat_1'
  await assert.doesNotReject(
    assertFreshCc5Session({
      current: {
        turns: 0,
        runner: { nativeSessionId: null, executionBackend: undefined },
      },
      storedResumeId: cc5ResumeId(operationId, nativeId),
      storedResumeProvider: 'ccb',
      executionBackend: {
        kind: 'cc5-interactive-v1',
        sessionKey,
        operationId,
      },
      sessionIds: [sessionKey],
      hasPersistedTurnActivity: async () => true,
    }),
  )
})

test('assertFreshCc5Session stays fail-closed when current runner executed a turn, has a native session, or operationId mismatches', async () => {
  const opA = randomUUID()
  const opB = randomUUID()
  const sessionKey = 'agent:main:webchat:dm:remote_fail_closed'
  const backendA = {
    kind: 'remote-driver-v4' as const,
    version: 4 as const,
    engineId: 'antigravity',
    authorityEngine: 'antigravity' as const,
    driverId: 'antigravity',
    driverVersion: '1.0.0',
    sessionKey,
    operationId: opA,
    generation: '2',
    profileId: 'default',
    authEpoch: 'epoch-1',
  }

  // Non-zero turns on local runner -> fail closed
  await assert.rejects(
    assertFreshCc5Session({
      current: { turns: 1, runner: { nativeSessionId: null } },
      storedResumeId: `remotev4:${opA}:${randomUUID()}`,
      executionBackend: backendA,
      sessionIds: [sessionKey],
      hasPersistedTurnActivity: async () => false,
    }),
    /CC5_BACKEND_REQUIRES_NEW_SESSION/,
  )

  // Non-null nativeSessionId on local runner -> fail closed
  await assert.rejects(
    assertFreshCc5Session({
      current: { turns: 0, runner: { nativeSessionId: randomUUID() } },
      storedResumeId: `remotev4:${opA}:${randomUUID()}`,
      executionBackend: backendA,
      sessionIds: [sessionKey],
      hasPersistedTurnActivity: async () => false,
    }),
    /CC5_BACKEND_REQUIRES_NEW_SESSION/,
  )

  // Empty preheated local runner but mismatched operationId -> fail closed
  await assert.rejects(
    assertFreshCc5Session({
      current: { turns: 0, runner: { nativeSessionId: null } },
      storedResumeId: `remotev4:${opB}:${randomUUID()}`,
      executionBackend: backendA,
      sessionIds: [sessionKey],
      hasPersistedTurnActivity: async () => false,
    }),
    /CC5_BACKEND_REQUIRES_NEW_SESSION/,
  )
})

test('runSessionPreheat skips remote models and remote-bound stored resumes without spawning a local runner', async () => {
  const skippedLogs: Array<{ msg: string; fields: any }> = []
  let getOrCreateCalls = 0
  let preheatRunnerCalls = 0

  const makeHost = (remoteBound: boolean) => ({
    log: {
      info: (msg: string, fields?: any) => skippedLogs.push({ msg, fields }),
      warn: () => {},
    },
    sessions: {
      getByKey: () => undefined,
      hasRemoteBoundResume: () => remoteBound,
      getOrCreate: async () => {
        getOrCreateCalls++
        return {}
      },
      preheatRunner: async () => {
        preheatRunnerCalls++
        return 'started'
      },
    },
    _getAgentsConfig: async () => ({ agents: [{ id: 'main', cwd: home }] as any }),
    deps: { config: { defaults: { model: LOCAL_CCB_MODEL } } },
  })

  await runSessionPreheat(makeHost(false), 'remote_model_1', 'c:3', {
    agentId: 'main',
    modelId: REMOTE_AGY_MODEL,
  })
  await runSessionPreheat(makeHost(true), 'remote_bound_1', 'c:3', {
    agentId: 'main',
  })

  assert.equal(getOrCreateCalls, 0)
  assert.equal(preheatRunnerCalls, 0)
  assert.equal(
    skippedLogs.filter((l) => l.msg === 'engine_preheat_skipped' && l.fields?.outcome === 'skipped_remote_lane').length,
    2,
  )
})

test('bootAutoResume and autoResumeFromHello skip local pre-warming for remote-bound sessions while still registering WS', async () => {
  const peer = 'web_remote_boot_skip'
  const sessionKey = `agent:main:webchat:dm:${peer}`
  let getOrCreateCalls = 0
  const logs: Array<{ msg: string; fields: any }> = []

  const sessions = {
    getResumableKeys: (filter?: (k: string) => boolean) =>
      [sessionKey].filter((k) => (filter ? filter(k) : true)),
    getByKey: () => undefined,
    hasRemoteBoundResume: (k: string) => k === sessionKey,
    getOrCreate: async () => {
      getOrCreateCalls++
      return {}
    },
  }

  await bootAutoResume.call({
    sessions,
    log: { info: (msg: string, fields?: any) => logs.push({ msg, fields }), warn: () => {} },
    _getAgentsConfig: async () => ({ agents: [{ id: 'main', cwd: home }] }),
    deps: { config },
    lastActiveChannel: new Map(),
  } as any)

  assert.equal(getOrCreateCalls, 0)
  assert.ok(logs.some((l) => l.msg === 'engine_preheat_skipped' && l.fields?.outcome === 'skipped_remote_lane'))

  const clientsByPeer = new Map<string, Set<unknown>>()
  const lastActiveChannel = new Map<string, unknown>()
  const ws = { readyState: 1, send: () => {}, once: () => {} }
  await autoResumeFromHello.call(
    {
      sessions,
      clientsByPeer,
      lastActiveChannel,
      getWsUserId: () => 'c:3',
      _recordRingEvictions: () => {},
      _pendingPermissions: new Map(),
      _outboundRing: {
        replaySince: () => ({ status: 'no_buffer', frames: [] }),
        peekReplay: () => ({ ok: false, reason: 'no_buffer', evicted: 0 }),
      },
      _getAgentsConfig: async () => ({ agents: [{ id: 'main', cwd: home }] }),
      deps: { config },
      log: { info: () => {}, warn: () => {}, error: () => {} },
    } as any,
    [{ peerId: peer, agentId: 'main' }],
    ws as any,
  )

  assert.equal(getOrCreateCalls, 0)
  assert.equal(clientsByPeer.get(`c:3:webchat:${peer}`)?.has(ws), true)
})

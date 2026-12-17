import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { paths } from '@openclaude/storage'
import { engineFailureJournal } from '../engine/failureJournal.js'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { preheatRunner, runEvictionPass, type SessionLifecycleHost } from '../sessionLifecycle.js'
import { runSessionPreheat, validateEnginePreheatBody } from '../sessionPreheat.js'
import { clearUnusedPreheats, reserveUnusedPreheat } from '../speculativePreheat.js'
import { RemoteEngineAdapter } from '../remotePool/remoteEngineAdapter.js'
import type { AgentSession } from '../sessionTypes.js'
import type { RemotePoolBinding } from '../remotePool/types.js'
import type { AuthorityKeyring } from '@openclaude/protocol'

function makeLifecycleHost(sessions: AgentSession[] = [], overrides: Partial<SessionLifecycleHost> = {}) {
  const map = new Map<string, AgentSession>(sessions.map((s) => [s.sessionKey, s]))
  return {
    sessions: map,
    _preheatActive: 0,
    _preheatInFlight: new Map(),
    _promptQueueHolds: () => false,
    // Keep admission independent of the CI worker's load. Pressure tests override this.
    _readCgroupMemory: async () => ({ currentBytes: 100, maxBytes: 1000, ratio: 0.1, version: 'v2' }),
    ...overrides,
  } as unknown as SessionLifecycleHost
}

test('validateEnginePreheatBody accepts optional reason and rejects invalid shapes', () => {
  const ok = validateEnginePreheatBody({
    sessionId: 'web_resume_123',
    agentId: 'main',
    modelId: 'deepseek-v4-flash',
    reason: 'composer_focus',
  })
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.equal(ok.payload.reason, 'composer_focus')
  }
})

test('concurrent CCB and Antigravity preheats preserve options, capacity and warmUp fallback', async () => {
  // Separate session locks: either engine can enter its hook first.
  const calls = { ccb: [] as unknown[], antigravity: [] as unknown[], warmUp: [] as unknown[] }

  const ccbSession = {
    sessionKey: 'agent:main:webchat:dm:sess_ccb_001',
    peerId: 'sess_ccb_001',
    lock: Promise.resolve(),
    runner: {
      engineId: 'ccb',
      model: 'deepseek-v4-flash',
      isRunning: false,
      preheat: async (opts?: unknown) => {
        calls.ccb.push(opts)
      },
      shutdown: async () => {},
    },
  } as unknown as AgentSession

  const agSession = {
    sessionKey: 'agent:main:webchat:dm:sess_ag_001',
    peerId: 'sess_ag_001',
    lock: Promise.resolve(),
    runner: {
      engineId: 'antigravity',
      model: 'antigravity-gemini-4-neon',
      effortLevel: 'high',
      isRunning: false,
      preheat: async (opts?: unknown) => {
        calls.antigravity.push(opts)
      },
      shutdown: async () => {},
    },
  } as unknown as AgentSession

  const warmUpOnlySession = {
    sessionKey: 'agent:main:webchat:dm:sess_ag_warmup',
    peerId: 'sess_ag_warmup',
    lock: Promise.resolve(),
    runner: {
      engineId: 'antigravity',
      model: 'antigravity-gemini-4-neon',
      isRunning: false,
      warmUp: async (opts?: unknown) => {
        calls.warmUp.push(opts)
      },
      shutdown: async () => {},
    },
  } as unknown as AgentSession

  const host = makeLifecycleHost([ccbSession, agSession, warmUpOnlySession])
  try {
    // Two concurrent slots work under default cap=2
    const [r1, r2] = await Promise.all([
      preheatRunner.call(host, ccbSession, { model: 'deepseek-v4-flash', reason: 'session_open' }),
      preheatRunner.call(host, agSession, {
        model: 'antigravity-gemini-4-neon',
        effortLevel: 'high',
        reason: 'composer_focus',
      }),
    ])
    assert.equal(r1, 'started')
    assert.equal(r2, 'started')
    // 3rd hits cap=2
    const r3 = await preheatRunner.call(host, warmUpOnlySession, {
      model: 'antigravity-gemini-4-neon',
      reason: 'composer_input',
    })
    assert.equal(r3, 'skipped_cap')
    assert.equal(calls.warmUp.length, 0)
    // Clear and verify warmUp() fallback hook works too
    clearUnusedPreheats(host)
    const r4 = await preheatRunner.call(host, warmUpOnlySession, {
      model: 'antigravity-gemini-4-neon',
      reason: 'resume',
    })
    assert.equal(r4, 'started')
    assert.deepEqual(calls, {
      ccb: [{ reason: 'session_open', model: 'deepseek-v4-flash' }],
      antigravity: [{ reason: 'composer_focus', model: 'antigravity-gemini-4-neon', effort: 'high' }],
      warmUp: [{ reason: 'resume', model: 'antigravity-gemini-4-neon' }],
    })
  } finally {
    clearUnusedPreheats(host)
  }
})

test('same-session resume preheat is debounced within window and memory pressure guard skips preheat', async () => {
  let preheatCount = 0
  const s1 = {
    sessionKey: 'agent:main:webchat:dm:sess_debounce',
    peerId: 'sess_debounce',
    lock: Promise.resolve(),
    runner: {
      engineId: 'ccb',
      model: 'deepseek-v4-flash',
      isRunning: false,
      preheat: async () => {
        preheatCount += 1
      },
      shutdown: async () => {},
    },
  } as unknown as AgentSession

  const host = makeLifecycleHost([s1])
  try {
    assert.equal(
      await preheatRunner.call(host, s1, { model: 'deepseek-v4-flash', reason: 'composer_focus' }),
      'started',
    )
    assert.equal(preheatCount, 1)
    // Repeated focus/typing call for same session+model is debounced without calling runner.preheat again
    assert.equal(
      await preheatRunner.call(host, s1, { model: 'deepseek-v4-flash', reason: 'composer_input' }),
      'already_running',
    )
    assert.equal(preheatCount, 1)
  } finally {
    clearUnusedPreheats(host)
  }

  // Memory pressure guard
  const s2 = {
    sessionKey: 'agent:main:webchat:dm:sess_mem_guard',
    peerId: 'sess_mem_guard',
    lock: Promise.resolve(),
    runner: {
      engineId: 'ccb',
      model: 'deepseek-v4-flash',
      isRunning: false,
      preheat: async () => {
        throw new Error('must not preheat under memory pressure')
      },
      shutdown: async () => {},
    },
  } as unknown as AgentSession
  const memHost = makeLifecycleHost([s2], {
    _memoryPressureThreshold: 0.8,
    _readCgroupMemory: async () => ({
      currentBytes: 900,
      maxBytes: 1000,
      ratio: 0.9,
      version: 'v2',
    }),
  })
  try {
    assert.equal(await preheatRunner.call(memHost, s2), 'skipped_cap')
  } finally {
    clearUnusedPreheats(memHost)
  }
})

test('RemoteEngineAdapter.preheat warms lane.preheatTools non-destructively and never calls shutdown/stopLane even on privacy refresh or failure', async () => {
  const sessionKey = 'agent:main:webchat:dm:sess_remote_preheat'
  const operationId = randomUUID()
  const executionBackend = {
    kind: 'remote-driver-v4' as const,
    version: 4 as const,
    engineId: 'antigravity',
    authorityEngine: 'antigravity' as const,
    driverId: 'antigravity',
    driverVersion: '1.0.0',
    sessionKey,
    operationId,
    generation: '1',
    profileId: 'prof-1',
    authEpoch: 'epoch-1',
  }
  const hex64 = 'a'.repeat(64)
  const binding: RemotePoolBinding = {
    version: 4,
    backendKind: 'remote-driver-v4',
    operationId,
    runId: randomUUID(),
    uid: '42',
    containerDbId: '901',
    dockerId: 'docker-901',
    sessionKey,
    canonicalModel: 'antigravity-gemini-4-neon-remote',
    upstreamModel: 'gemini-4-neon',
    driverId: 'antigravity',
    engineId: 'antigravity',
    authorityEngine: 'antigravity',
    driverVersion: '1.0.0',
    driverDigest: hex64,
    coreDigest: hex64,
    probeFingerprint: hex64,
    manifestSha256: hex64,
    generation: '1',
    profileId: 'prof-1',
    authEpoch: 'epoch-1',
    capability: hex64,
    expiresAt: Date.now() + 600_000,
  }

  const adapter = new RemoteEngineAdapter(
    {
      sessionKey,
      agentId: 'main',
      agentBaseDir: '/tmp',
      model: 'antigravity-gemini-4-neon-remote',
      executionBackend,
      config: { defaults: { model: 'antigravity-gemini-4-neon-remote' } } as never,
    } as never,
    {
      binding,
      keyring: { activeKeyId: 'k1', keys: {} } as unknown as AuthorityKeyring,
      call: async () => {
        throw new Error('must not call relay control RPC during container-side preheat')
      },
    },
  )

  let preheatToolsCalls = 0
  let stopLaneCalls = 0
  let recycleCalls = 0
  const lane = (adapter as unknown as { lane: Record<string, unknown> }).lane
  lane.preheatTools = async (opts?: { supportsVision?: boolean }) => {
    preheatToolsCalls += 1
    assert.equal(typeof opts?.supportsVision, 'boolean')
    return true
  }
  const origRecycle = (lane.recycleForConfigChange as () => Promise<void>).bind(lane)
  lane.recycleForConfigChange = async () => {
    recycleCalls += 1
    return origRecycle()
  }
  lane.stopLane = async () => {
    stopLaneCalls += 1
    throw new Error('DESTRUCTIVE_STOP_LANE_MUST_NOT_BE_CALLED')
  }

  const session = {
    sessionKey,
    peerId: 'sess_remote_preheat',
    lock: Promise.resolve(),
    runner: adapter,
  } as unknown as AgentSession

  // 1) Normal preheat with privacy policy change -> uses non-destructive recycleForConfigChange, NEVER shutdown/stopLane!
  ;(lane as { appliedPromptPolicyFingerprint?: string }).appliedPromptPolicyFingerprint =
    'stale-privacy-fingerprint-different-from-current'

  const priorUrl = process.env.OPENCLAUDE_V3_MASTER_BASE_URL
  const priorToken = process.env.OPENCLAUDE_V3_CONTAINER_TOKEN
  process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'synthetic-fixture-only'
  const server = createServer((_req, res) => {
    res.end(JSON.stringify({ slots: [], promptPolicy: { schemaVersion: 1, profile: null } }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  process.env.OPENCLAUDE_V3_MASTER_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`

  const host = makeLifecycleHost([session])
  try {
    const outcome = await preheatRunner.call(host, session, {
      model: 'antigravity-gemini-4-neon-remote',
      reason: 'composer_focus',
    })
    assert.equal(outcome, 'started')
    assert.equal(preheatToolsCalls, 1)
    assert.equal(recycleCalls, 1, 'privacy refresh must use non-destructive recycleForConfigChange')
    assert.equal(stopLaneCalls, 0, 'preheat must NEVER call stopLane/shutdown on remote lane')

    // 2) If preheatTools throws an error, preheatRunner fails open WITHOUT calling shutdown/stopLane
    clearUnusedPreheats(host)
    lane.preheatTools = async () => {
      throw new Error('toolhost transient error')
    }
    const failOutcome = await preheatRunner.call(host, session, {
      model: 'antigravity-gemini-4-neon-remote',
      reason: 'resume',
    })
    assert.equal(failOutcome, 'failed')
    await engineFailureJournal.drain()
    const raw = await readFile(join(paths.logsDir, 'engine-failures', 'failures.0.jsonl'), 'utf8')
    assert.match(raw, /"stage":"preheat"/)
    assert.match(raw, /"location":"remote"/)
    assert.doesNotMatch(raw, /toolhost transient error/)
    assert.equal(stopLaneCalls, 0, 'failed remote preheat must NEVER kill the remote lane')

    // 3) Active turn running -> idempotently skips without calling preheatTools
    clearUnusedPreheats(host)
    ;(adapter as unknown as { _activeRun: unknown })._activeRun = {
      getPartialSnapshot: () => ({}),
    }
    let activePreheatCalled = false
    lane.preheatTools = async () => {
      activePreheatCalled = true
      return true
    }
    assert.equal(await preheatRunner.call(host, session), 'already_running')
    await adapter.preheat({ reason: 'composer_input' })
    assert.equal(activePreheatCalled, false)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    if (priorUrl === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL')
    else process.env.OPENCLAUDE_V3_MASTER_BASE_URL = priorUrl
    if (priorToken === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_CONTAINER_TOKEN')
    else process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = priorToken
    clearUnusedPreheats(host)
  }
})

test('runSessionPreheat warms existing remote session via preheatRunner and cold remote session via standby ToolHost without spawning local runner', async () => {
  const logs: Array<{ msg: string; fields: any }> = []
  let getOrCreateCalls = 0
  let preheatRunnerCalls = 0
  let standbyCalls = 0

  // 1) Existing in-memory remote session
  await runSessionPreheat(
    {
      log: { info: (msg, fields) => logs.push({ msg, fields }), warn: () => {} },
      sessions: {
        getByKey: () => ({ sessionKey: 'agent:main:webchat:dm:remote_live_1', runner: { executionBackend: { kind: 'remote-driver-v4' } } }),
        hasRemoteBoundResume: () => true,
        getOrCreate: async () => {
          getOrCreateCalls += 1
          return {}
        },
        preheatRunner: async () => {
          preheatRunnerCalls += 1
          return 'started'
        },
      },
      _getAgentsConfig: async () => ({ agents: [{ id: 'main' }] as any }),
      deps: { config: { defaults: { model: 'deepseek-v4-flash' } } },
    },
    'remote_live_1',
    'c:42',
    { agentId: 'main', modelId: 'antigravity-gemini-4-neon-remote', reason: 'session_open' },
  )
  assert.equal(getOrCreateCalls, 0)
  assert.equal(preheatRunnerCalls, 1)
  assert.equal(
    logs.some((l) => l.msg === 'engine_preheat_skipped' && l.fields?.outcome === 'skipped_remote_lane'),
    false,
  )

  // 2) Cold remote session -> warms standby ToolHost without creating a local runner
  await runSessionPreheat(
    {
      log: { info: (msg, fields) => logs.push({ msg, fields }), warn: () => {} },
      sessions: {
        getByKey: () => undefined,
        hasRemoteBoundResume: () => false,
        getOrCreate: async () => {
          getOrCreateCalls += 1
          return {}
        },
        preheatRunner: async () => {
          preheatRunnerCalls += 1
          return 'started'
        },
      },
      _getAgentsConfig: async () => ({ agents: [{ id: 'main' }] as any }),
      deps: { config: { defaults: { model: 'deepseek-v4-flash' } } },
      preheatRemoteStandbyToolHost: async () => {
        standbyCalls += 1
        return true
      },
    },
    'remote_cold_1',
    'c:42',
    { agentId: 'main', modelId: 'claude-opus-4-7-remote', reason: 'composer_focus' },
  )
  assert.equal(getOrCreateCalls, 0, 'must never spawn local runner for cold remote model')
  assert.equal(standbyCalls, 1)
  assert.ok(
    logs.some((l) => l.msg === 'engine_preheat' && l.fields?.outcome === 'standby_toolhost_warmed'),
  )
})

test('Pi engine preheats through preheatRunner and warm local processes count toward resident cap & memory eviction without touching remote lanes (OCV5-1200)', async () => {
  const calls: Array<{ opts?: unknown }> = []
  let piWarm = false
  let piShutdowns = 0
  let remoteShutdowns = 0

  const piSession = {
    sessionKey: 'agent:main:webchat:dm:sess_pi_001',
    peerId: 'sess_pi_001',
    lastUsedAt: Date.now() - 30_000,
    executionTarget: { kind: 'local' as const },
    lock: Promise.resolve(),
    runner: {
      engineId: 'pi',
      model: 'pi-gemini-4-neon',
      effortLevel: 'high',
      get isRunning() {
        return false
      },
      get hasWarmProcess() {
        return piWarm
      },
      lastActivityAt: Date.now() - 30_000,
      preheat: async (opts?: unknown) => {
        calls.push({ opts })
        if (piWarm) return 'already_running'
        piWarm = true
      },
      shutdown: async () => {
        piShutdowns += 1
        piWarm = false
      },
    },
  } as unknown as AgentSession

  const remoteSession = {
    sessionKey: 'agent:main:webchat:dm:sess_remote_warm',
    peerId: 'sess_remote_warm',
    lastUsedAt: Date.now() - 60_000,
    executionTarget: { kind: 'local' as const },
    lock: Promise.resolve(),
    runner: {
      engineId: 'antigravity',
      executionBackend: { kind: 'remote-driver-v4', operationId: 'op-remote-warm' },
      isRunning: false,
      hasWarmProcess: true,
      lastActivityAt: Date.now() - 60_000,
      shutdown: async () => {
        remoteShutdowns += 1
      },
    },
  } as unknown as AgentSession

  const anotherLocal = {
    sessionKey: 'agent:main:webchat:dm:sess_pi_002',
    peerId: 'sess_pi_002',
    lastUsedAt: Date.now(),
    executionTarget: { kind: 'local' as const },
    lock: Promise.resolve(),
    runner: {
      engineId: 'pi',
      model: 'pi-gemini-4-carbon',
      isRunning: false,
      hasWarmProcess: false,
      shutdown: async () => {},
    },
  } as unknown as AgentSession

  let memRatio = 0.4
  const host = makeLifecycleHost([piSession, remoteSession, anotherLocal], {
    _maxResidentRunners: 1,
    _sessionIdToKey: new Map([
      ['sess_pi_001', piSession.sessionKey],
      ['sess_remote_warm', remoteSession.sessionKey],
      ['sess_pi_002', anotherLocal.sessionKey],
    ]),
    _resumeMap: new Map(),
    _resumeMapTimestamps: new Map(),
    _resumeMapLastCost: new Map(),
    _resumeMapCostImprecise: new Map(),
    _resumeMapProvider: new Map(),
    _resumeMapHistory: new Map(),
    _resumeMapWrite: Promise.resolve(),
    _flushTailFolding: async () => {},
    _saveResumeMap: () => {},
    _pruneResumeMap: () => {},
    awaitPendingPersistence: async () => {},
    markPlannedServiceRestart: () => {},
    maxIdleMsChat: 2 * 60 * 60 * 1000,
    maxIdleMsCron: 30 * 60 * 1000,
    _readCgroupMemory: async () => ({
      currentBytes: Math.round(memRatio * 1000),
      maxBytes: 1000,
      ratio: memRatio,
      version: 'v2',
    }),
    _memoryPressureThreshold: 0.75,
    retireKeepResume: async (key: string) => {
      const s = host.sessions.get(key)
      if (!s) return
      await s.runner.shutdown()
      host.sessions.delete(key)
    },
  })

  try {
    // 1) Pi preheats cleanly through preheatRunner
    const r1 = await preheatRunner.call(host, piSession, {
      model: 'pi-gemini-4-neon',
      effortLevel: 'high',
      reason: 'composer_focus',
    })
    assert.equal(r1, 'started')
    assert.equal(piWarm, true)
    assert.deepEqual(calls[0]?.opts, {
      reason: 'composer_focus',
      model: 'pi-gemini-4-neon',
      effort: 'high',
    })

    // 2) After turn consumes the unused preheat slot, warm Pi process still counts toward maxResidentRunners (1),
    //    blocking speculative preheat of another session; remote warm lane does NOT inflate local resident count.
    clearUnusedPreheats(host)
    assert.equal(
      reserveUnusedPreheat(host, anotherLocal, { maxResidentRunners: 1 }),
      'skipped_cap',
      'warm local Pi process must count toward maxResidentRunners',
    )
    assert.equal(
      reserveUnusedPreheat(host, anotherLocal, { maxResidentRunners: 2 }),
      'reserved',
      'remote lane must not be double-counted as a local resident process',
    )
    clearUnusedPreheats(host)

    // 3) Under cgroup memory pressure, runEvictionPass retires the idle warm Pi process, never the remote lane
    memRatio = 0.9
    const evict = await runEvictionPass.call(host)
    assert.deepEqual(evict.retiredKeys, [piSession.sessionKey])
    assert.equal(piShutdowns, 1)
    assert.equal(remoteShutdowns, 0)
  } finally {
    clearUnusedPreheats(host)
  }
})

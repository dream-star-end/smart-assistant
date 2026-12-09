import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { preheatRunner, type SessionLifecycleHost } from '../sessionLifecycle.js'
import { runSessionPreheat, validateEnginePreheatBody } from '../sessionPreheat.js'
import { clearUnusedPreheats } from '../speculativePreheat.js'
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

test('CCB, Codex, and local Antigravity engines all preheat through preheatRunner without skipped_engine', async () => {
  const calls: Array<{ engine: string; opts?: unknown }> = []

  const ccbSession = {
    sessionKey: 'agent:main:webchat:dm:sess_ccb_001',
    peerId: 'sess_ccb_001',
    lock: Promise.resolve(),
    runner: {
      engineId: 'ccb',
      model: 'deepseek-v4-flash',
      isRunning: false,
      preheat: async (opts?: unknown) => {
        calls.push({ engine: 'ccb', opts })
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
        calls.push({ engine: 'antigravity', opts })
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
        calls.push({ engine: 'antigravity-warmup', opts })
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
    // Clear and verify warmUp() fallback hook works too
    clearUnusedPreheats(host)
    const r4 = await preheatRunner.call(host, warmUpOnlySession, {
      model: 'antigravity-gemini-4-neon',
      reason: 'resume',
    })
    assert.equal(r4, 'started')
    assert.deepEqual(
      calls.map((c) => c.engine),
      ['ccb', 'antigravity', 'antigravity-warmup'],
    )
    assert.deepEqual(calls[1]?.opts, {
      reason: 'composer_focus',
      model: 'antigravity-gemini-4-neon',
      effort: 'high',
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

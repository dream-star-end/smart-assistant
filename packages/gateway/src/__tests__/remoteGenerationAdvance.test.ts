import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  REMOTE_DRIVER_BACKEND,
  type RemoteDriverExecutionBackend,
  type RemoteExecutionBackend,
  encodeAuthorityKeyring,
  parseAuthorityKeyring,
} from '@openclaude/protocol'
import type { AgentDef, OpenClaudeConfig } from '@openclaude/storage'
import { assertFreshCc5Session } from '../cc5SessionBackend.js'
import type { EngineAdapter, EngineTurnRun, TurnParams } from '../engine/engineAdapter.js'
import { type EngineCreateOpts, registerRemoteDriverAdapter } from '../engine/registry.js'
import { remoteV4ResumeId } from '../execEnv/remoteResumeId.js'
import type { RemoteToolHost } from '../execEnv/remoteToolHost.js'
import { StandbyRemoteToolHostPool } from '../execEnv/remoteToolHostPool.js'
import { RemoteEngineAdapter, type RemotePoolBinding } from '../remotePool/index.js'
import type { ExecutionTarget } from '../remoteTarget.js'
import { SessionManager } from '../sessionManager.js'

const OP_ID = '0ed66d74-3808-4bd8-9acd-e3f95a453349'
const OTHER_OP_ID = '99999999-9999-4999-8999-999999999999'
const SESSION_KEY = 'agent:main:webchat:dm:webmx5h1yszl1r2rb'
const NATIVE_ID = '348ffed3-a44a-4866-afa0-eba938199e56'

function makeBackend(
  overrides: Partial<RemoteDriverExecutionBackend> = {},
): RemoteDriverExecutionBackend {
  return Object.freeze({
    kind: REMOTE_DRIVER_BACKEND,
    version: 4,
    engineId: 'antigravity',
    authorityEngine: 'antigravity',
    driverId: 'antigravity',
    driverVersion: '1.0.0',
    sessionKey: SESSION_KEY,
    operationId: OP_ID,
    generation: '1',
    profileId: 'default',
    authEpoch: 'cdbf48b7f765b02c1e1b74af4ea03922e2b0d9fe30a40febcf9ee92a2db58db8',
    ...overrides,
  })
}

function makeBinding(backend: RemoteDriverExecutionBackend): RemotePoolBinding {
  return Object.freeze({
    version: 4,
    backendKind: REMOTE_DRIVER_BACKEND,
    operationId: backend.operationId,
    runId: randomUUID(),
    uid: '3',
    containerDbId: '7434',
    dockerId: '98f7b21012f295498e8e030040694451874f735846e68e0be1005b93afcb1fd4',
    sessionKey: backend.sessionKey,
    canonicalModel: 'antigravity-gemini-4-neon-remote',
    upstreamModel: 'gemini-4-neon-high',
    driverId: backend.driverId,
    engineId: backend.engineId,
    authorityEngine: backend.authorityEngine,
    driverVersion: backend.driverVersion,
    driverDigest: 'a'.repeat(64),
    coreDigest: 'b'.repeat(64),
    probeFingerprint: 'c'.repeat(64),
    manifestSha256: 'd'.repeat(64),
    generation: backend.generation,
    profileId: backend.profileId,
    authEpoch: backend.authEpoch,
    capability: 'e'.repeat(64),
    expiresAt: Date.now() + 3_600_000,
  })
}

for (const [driverId, authorityEngine, model] of [
  ['cc', 'ccb', 'claude-sonnet-4-6-remote'],
  ['codex', 'codex', 'gpt-6.3-astra-remote'],
  ['antigravity', 'antigravity', 'antigravity-gemini-4-neon-remote'],
] as const) {
  it(`OCV5-1287: ${driverId} survives real supervisor death before generation handoff`,
    { timeout: 120_000, skip: process.platform !== 'linux' }, async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'oc-handoff-'))
      const pool = new StandbyRemoteToolHostPool({ replenishDelayMs: 120_000 })
      const { publicKey } = generateKeyPairSync('ed25519')
      const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)
      const keyring = parseAuthorityKeyring(encodeAuthorityKeyring(new Map([['k1', pub]])))
      const backend = makeBackend({ driverId, authorityEngine, engineId: driverId })
      const next = { ...backend, generation: '2' }
      const resume = remoteV4ResumeId(OP_ID, NATIVE_ID)
      const env = { PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: join(root, '.claude'), CI: 'true' }
      const calls: string[] = []
      const sm = new SessionManager({
        version: 1, gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
        auth: { mode: 'subscription', claudeCodePath: '' }, sessions: { dbPath: '' }, defaults: { model },
      } as unknown as OpenClaudeConfig)
      const state = sm as unknown as {
        _resumeMap: Map<string, string>
        _resumeMapProvider: Map<string, string>
        _saveResumeMap: () => void
      }
      state._saveResumeMap = () => {}
      state._resumeMap.clear()
      state._resumeMapProvider.clear()
      const agent = { id: 'main', model, cwd: root } as AgentDef
      const get = (scope: RemoteDriverExecutionBackend) => sm.getOrCreate({
        sessionKey: SESSION_KEY, peerId: 'webmx5h1yszl1r2rb', userId: '3', channel: 'webchat',
        agent, model, executionAuthority: {
          source: 'bridge_signed', engine: authorityEngine, canonicalModel: model, executionBackend: scope,
        },
      })
      registerRemoteDriverAdapter((opts) => new RemoteEngineAdapter(opts, {
        executionRoot: root, keyring,
        standbyPool: driverId === 'antigravity' ? pool : false,
        binding: {
          ...makeBinding(opts.executionBackend as RemoteDriverExecutionBackend),
          canonicalModel: model, upstreamModel: model.replace(/-remote$/, ''),
        },
        toolContextFactory: async () => ({
          profile: { cwd: root, settingsPath: null, mcpConfigPath: null, disallowedTools: [] },
          env, cleanup: () => {},
        }),
        call: async (path) => { calls.push(path); throw new Error('unexpected relay request') },
      }))
      t.after(() => { registerRemoteDriverAdapter((opts) => new RemoteEngineAdapter(opts)) })
      const hostOf = (a: RemoteEngineAdapter) =>
        (a as unknown as { lane: { host: RemoteToolHost } }).lane.host
      const session = await get(backend)
      const first = session.runner as RemoteEngineAdapter
      session.turns = 1
      state._resumeMap.set(SESSION_KEY, resume)
      state._resumeMapProvider.set(SESSION_KEY, authorityEngine)
      let second: RemoteEngineAdapter | undefined
      t.after(async () => {
        await Promise.allSettled([pool.dispose(), hostOf(first)?.close(), second && hostOf(second)?.close()])
        await rm(root, { recursive: true, force: true })
      })
      if (driverId === 'antigravity') assert.equal(await pool.prewarm(root, env), true)
      await first.preheat()
      const old = hostOf(first)
      const { child, root: dir } = old as unknown as {
        child: import('node:child_process').ChildProcess; root: string
      }
      if (driverId === 'antigravity') assert.match(dir, /remotev4-standby-/)
      assert.equal(child.kill('SIGKILL'), true)
      second = (await get(next)).runner as RemoteEngineAdapter
      assert.notEqual(first, second)
      assert.deepEqual(second.executionBackend, next)
      const proof = JSON.parse(await readFile(join(dir, 'stopped.json'), 'utf8'))
      assert.equal(child.signalCode, 'SIGKILL')
      assert.equal(proof.supervisorPid, child.pid)
      assert.equal(proof.localStopped, true)
      await first.shutdown()
      assert.deepEqual(calls, [], 'must not stop the successor relay')
      await second.preheat()
      assert.equal(second.nativeSessionId, resume)
      const probe = join(root, 'after-handoff.txt')
      const result = await hostOf(second).execute('Write', { file_path: probe, content: driverId },
        { nativeSessionId: NATIVE_ID, turnKey: 'new-turn', toolUseId: 'new-write' })
      assert.equal(result.isError, false)
      assert.equal(await readFile(probe, 'utf8'), driverId)
      await second.detachForSameBackendReplacement(next)
    })
}

describe('OCV5-979: same-operationId remote-driver-v4 sticky generation advance', () => {
  it('SessionManager.getOrCreate seamlessly replaces an in-memory gen-1 runner with gen-2 without CC5_BACKEND_SCOPE_CHANGED or calling /stop on gen-2 relay', async () => {
    const gen1 = makeBackend({ generation: '1' })
    const gen2 = makeBackend({ generation: '2' })
    const created: Array<{ opts: EngineCreateOpts; adapter: FakeAntigravityRemoteAdapter }> = []

    class FakeAntigravityRemoteAdapter extends EventEmitter implements EngineAdapter {
      readonly executionBackend?: RemoteExecutionBackend
      readonly engineId = 'antigravity'
      readonly capabilities = {
        billingMode: 'proxy' as const,
        supportsEffort: true,
        resumeKind: 'antigravity-session' as const,
        needsServerRequestId: true,
        historyMode: 'native-resume' as const,
        permissionModel: 'native' as const,
        emitsCallUsage: true,
        emitsToolInputDeltas: false,
        supportsNativeCompact: false,
        multimodalInput: 'native' as const,
      }
      nativeSessionId: string | null = null
      model: string | undefined
      effortLevel: string | undefined
      toolsets: string[] | undefined
      executionTarget: ExecutionTarget = { kind: 'local' }
      pendingToolCalls = 0
      isRunning = false
      lastActivityAt = Date.now()
      shutdownCalls = 0
      detachedWith: RemoteExecutionBackend[] = []

      constructor(opts: EngineCreateOpts) {
        super()
        this.executionBackend = opts.executionBackend
        this.model = opts.model
        this.nativeSessionId = opts.resumeSessionId ?? null
        created.push({ opts, adapter: this })
      }

      async start(): Promise<void> {}
      submitTurn(_params: TurnParams): EngineTurnRun {
        throw new Error('not used in getOrCreate test')
      }
      interrupt(): boolean {
        return false
      }
      async shutdown(): Promise<void> {
        this.shutdownCalls += 1
        // Simulate real gen-2 relay rejecting gen-1 /stop with REMOTE_SCOPE_REJECTED.
        throw new Error('REMOTE_SCOPE_REJECTED')
      }
      async detachSupersededGeneration(nextBackend: RemoteExecutionBackend): Promise<void> {
        this.detachedWith.push(nextBackend)
        this.isRunning = false
      }
      async waitForOutputDrain(): Promise<void> {}
      isResumeIdCompatible(sessionId: string): boolean {
        return sessionId === remoteV4ResumeId(OP_ID, NATIVE_ID)
      }
      clearSessionId(): void {
        this.nativeSessionId = null
      }
      setModel(model: string | undefined): void {
        this.model = model
      }
      setEffortLevel(level: string | undefined): void {
        this.effortLevel = level
      }
      setTraceId(): void {}
      async setGoalState(): Promise<void> {}
      updateConfig(): void {}
      setToolsets(toolsets: string[] | undefined): void {
        this.toolsets = toolsets
      }
      setExecutionTarget(target: ExecutionTarget): void {
        this.executionTarget = target
      }
      sendPermissionResponse(): boolean {
        return false
      }
      getPartialSnapshot() {
        return {
          assistantText: '',
          thinkingText: '',
          completedTools: [],
          assistantSegments: [],
          thinkingSegments: [],
          runtimeEvents: [],
        }
      }
      getBoundRepoBinding() {
        return null
      }
    }

    const sm = new SessionManager({
      version: 1,
      gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
      auth: { mode: 'subscription', claudeCodePath: '' },
      sessions: { dbPath: '' },
      defaults: { model: 'antigravity-gemini-4-neon-remote' },
    } as unknown as OpenClaudeConfig)
    const internals = sm as unknown as {
      _resumeMap: Map<string, string>
      _resumeMapProvider: Map<string, string>
      _saveResumeMap: () => void
    }
    internals._saveResumeMap = () => {}
    internals._resumeMap.clear()
    internals._resumeMapProvider.clear()

    registerRemoteDriverAdapter((opts) => new FakeAntigravityRemoteAdapter(opts))
    const agent = {
      id: 'main',
      model: 'antigravity-gemini-4-neon-remote',
      cwd: process.cwd(),
    } as AgentDef

    try {
      // Turn 1: initial gen-1 session runs and records its bound remotev4 resume id.
      const session1 = await sm.getOrCreate({
        sessionKey: SESSION_KEY,
        peerId: 'webmx5h1yszl1r2rb',
        userId: '3',
        channel: 'webchat',
        agent,
        model: 'antigravity-gemini-4-neon-remote',
        executionAuthority: {
          source: 'bridge_signed',
          engine: 'antigravity',
          canonicalModel: 'antigravity-gemini-4-neon-remote',
          executionBackend: gen1,
        },
      })
      session1.turns = 1
      const boundResume = remoteV4ResumeId(OP_ID, NATIVE_ID)
      internals._resumeMap.set(SESSION_KEY, boundResume)
      internals._resumeMapProvider.set(SESSION_KEY, 'antigravity')
      const gen1Adapter = created[0]!.adapter

      // Turn 2: host cutover / lease callback bumps sticky generation 1 -> 2 without poolMigration.
      const session2 = await sm.getOrCreate({
        sessionKey: SESSION_KEY,
        peerId: 'webmx5h1yszl1r2rb',
        userId: '3',
        channel: 'webchat',
        agent,
        model: 'antigravity-gemini-4-neon-remote',
        executionAuthority: {
          source: 'bridge_signed',
          engine: 'antigravity',
          canonicalModel: 'antigravity-gemini-4-neon-remote',
          executionBackend: gen2,
        },
      })

      assert.equal(created.length, 2, 'must construct a fresh runner bound to generation 2')
      assert.equal(
        gen1Adapter.shutdownCalls,
        0,
        'superseded gen-1 runner must NOT invoke /stop shutdown',
      )
      assert.deepEqual(
        gen1Adapter.detachedWith,
        [gen2],
        'superseded gen-1 runner must run local detach',
      )
      assert.deepEqual(session2.runner.executionBackend, gen2)
      assert.equal(
        created[1]!.opts.resumeSessionId,
        boundResume,
        'must preserve native remotev4 resume id',
      )
      assert.equal(
        session2._contextRebuildNotice,
        undefined,
        'must not emit false native-resume-loss notice',
      )

      // Negative: generation downgrade (2 -> 1) MUST still fail closed!
      await assert.rejects(
        () =>
          sm.getOrCreate({
            sessionKey: SESSION_KEY,
            peerId: 'webmx5h1yszl1r2rb',
            userId: '3',
            channel: 'webchat',
            agent,
            model: 'antigravity-gemini-4-neon-remote',
            executionAuthority: {
              source: 'bridge_signed',
              engine: 'antigravity',
              canonicalModel: 'antigravity-gemini-4-neon-remote',
              executionBackend: gen1,
            },
          }),
        /CC5_BACKEND_SCOPE_CHANGED/,
      )

      // Negative: different operationId without poolMigration MUST still fail closed!
      await assert.rejects(
        () =>
          sm.getOrCreate({
            sessionKey: SESSION_KEY,
            peerId: 'webmx5h1yszl1r2rb',
            userId: '3',
            channel: 'webchat',
            agent,
            model: 'antigravity-gemini-4-neon-remote',
            executionAuthority: {
              source: 'bridge_signed',
              engine: 'antigravity',
              canonicalModel: 'antigravity-gemini-4-neon-remote',
              executionBackend: makeBackend({ operationId: OTHER_OP_ID, generation: '3' }),
            },
          }),
        /CC5_BACKEND_SCOPE_CHANGED/,
      )

      // Negative: different profileId on same operationId without poolMigration MUST fail closed!
      await assert.rejects(
        () =>
          sm.getOrCreate({
            sessionKey: SESSION_KEY,
            peerId: 'webmx5h1yszl1r2rb',
            userId: '3',
            channel: 'webchat',
            agent,
            model: 'antigravity-gemini-4-neon-remote',
            executionAuthority: {
              source: 'bridge_signed',
              engine: 'antigravity',
              canonicalModel: 'antigravity-gemini-4-neon-remote',
              executionBackend: makeBackend({ generation: '3', profileId: 'other-profile' }),
            },
          }),
        /CC5_BACKEND_SCOPE_CHANGED/,
      )

      // Negative: same generation with drifted authEpoch MUST still fail closed!
      await assert.rejects(
        () =>
          sm.getOrCreate({
            sessionKey: SESSION_KEY,
            peerId: 'webmx5h1yszl1r2rb',
            userId: '3',
            channel: 'webchat',
            agent,
            model: 'antigravity-gemini-4-neon-remote',
            executionAuthority: {
              source: 'bridge_signed',
              engine: 'antigravity',
              canonicalModel: 'antigravity-gemini-4-neon-remote',
              executionBackend: makeBackend({ generation: '2', authEpoch: 'drifted-epoch' }),
            },
          }),
        /CC5_BACKEND_SCOPE_CHANGED/,
      )
    } finally {
      registerRemoteDriverAdapter((opts) => new RemoteEngineAdapter(opts))
    }
  })

  it('real RemoteEngineAdapter.detachSupersededGeneration cleans local state without calling /stop and rejects invalid scope', async () => {
    const gen1 = makeBackend({ generation: '1' })
    const gen2 = makeBackend({ generation: '2' })
    const { publicKey } = generateKeyPairSync('ed25519')
    const rawPub = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(-32)
    const keyring = parseAuthorityKeyring(encodeAuthorityKeyring(new Map([['k1', rawPub]])))
    const relayCalls: string[] = []
    const adapter = new RemoteEngineAdapter(
      {
        peerId: 'webmx5h1yszl1r2rb',
        sessionKey: SESSION_KEY,
        executionBackend: gen1,
        agentId: 'main',
        agentBaseDir: process.cwd(),
        model: 'antigravity-gemini-4-neon-remote',
        config: {} as OpenClaudeConfig,
      },
      {
        binding: makeBinding(gen1),
        keyring,
        call: async (path) => {
          relayCalls.push(path)
          throw new Error('REMOTE_SCOPE_REJECTED')
        },
      },
    )

    // Invalid detach targets fail closed before mutating state.
    await assert.rejects(
      () => adapter.detachSupersededGeneration(gen1),
      /REMOTE_DETACH_SCOPE_INVALID/,
    )
    await assert.rejects(
      () =>
        adapter.detachSupersededGeneration(
          makeBackend({ operationId: OTHER_OP_ID, generation: '2' }),
        ),
      /REMOTE_DETACH_SCOPE_INVALID/,
    )
    await assert.rejects(
      () =>
        adapter.detachSupersededGeneration(makeBackend({ generation: '2', profileId: 'other' })),
      /REMOTE_DETACH_SCOPE_INVALID/,
    )

    // Valid generation advance detaches locally without touching relay.sock.
    await adapter.detachSupersededGeneration(gen2)
    assert.deepEqual(relayCalls, [], 'detachSupersededGeneration must not call relay.sock')

    // Subsequent defensive shutdown() must also remain a no-op and never hit relay.sock.
    await adapter.shutdown()
    assert.deepEqual(
      relayCalls,
      [],
      'post-detach shutdown must not call /stop on superseded relay.sock',
    )
  })

  it('assertFreshCc5Session allows same-operationId generation advance but rejects foreign storedResumeId', async () => {
    const gen1 = makeBackend({ generation: '1' })
    const gen2 = makeBackend({ generation: '2' })

    await assertFreshCc5Session({
      current: {
        turns: 1,
        runner: { nativeSessionId: remoteV4ResumeId(OP_ID, NATIVE_ID), executionBackend: gen1 },
      },
      storedResumeId: remoteV4ResumeId(OP_ID, NATIVE_ID),
      executionBackend: gen2,
      sessionIds: [SESSION_KEY],
      hasPersistedTurnActivity: async () => true,
    })

    await assert.rejects(
      () =>
        assertFreshCc5Session({
          current: {
            turns: 1,
            runner: { nativeSessionId: remoteV4ResumeId(OP_ID, NATIVE_ID), executionBackend: gen1 },
          },
          storedResumeId: remoteV4ResumeId(OTHER_OP_ID, NATIVE_ID),
          executionBackend: gen2,
          sessionIds: [SESSION_KEY],
          hasPersistedTurnActivity: async () => true,
        }),
      /CC5_BACKEND_REQUIRES_NEW_SESSION/,
    )
  })
})

/**
 * OCV5-1133 Slice 2 unit tests:
 *   1. Identity assets mtime/size/ino cache (hit, file edit/delete/SOUL.md invalidation, fail-closed revocation)
 *   2. Async non-blocking `beginMemoryTurnTracking` + error safety + cancelled dispatch short-circuit
 *   3. Non-Box engine short-circuit skipping synchronous disk idle checks
 *   4. `muse-spark` promptFreezeInputsKey determinism (vision/empty-effort/duplicate-tools/key-order)
 *   5. Codex `app-server` per-turn param reuse without process restart (effort/model/toolsets vs max/catalog/1m)
 *   6. CCB prompt assembly collaborator persona mtime cache & invalidation
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

const HOME = mkdtempSync(join(tmpdir(), 'ocv5-1133-gw-opt-'))
process.env.OPENCLAUDE_HOME = HOME
for (const key of [
  'OPENCLAUDE_V3_MASTER_BASE_URL',
  'OPENCLAUDE_V3_CONTAINER_TOKEN',
  'OC_USER_ID',
  'OC_RUNTIME_CHANNEL',
  'OC_MODEL_AUTHORITY',
]) {
  delete process.env[key]
}

const {
  paths,
  writeAgentsConfig,
  resolveRuntimeExecutionAgent,
  insertRejectedTombstoneIfAbsent,
  insertQueuedTurnDispatch,
} = await import('@openclaude/storage')
const { BOX_NATIVE_CONTEXT_OWNER, BOX_API_MODELS } = await import('@openclaude/protocol')
const {
  resolveCachedRuntimeExecutionAgent,
  resetRuntimeIdentityAdmissionCache,
  getRuntimeIdentityAdmissionCacheStats,
} = await import('../session/submitAdmission.js')
const { executeTurnWithRetryLoop } = await import('../session/turnRetryLoop.js')
const { mayHaveBoxIdleState } = await import('../sessionSubmit.js')
const { promptFreezeInputsKey } = await import('../promptFreeze.js')
const { codexProcessConfigRequiresRestart, CodexAppServerRunner } = await import(
  '../engine/codexAppServerRunner.js'
)
const { buildAgentsSlot, resetPromptSlotAssetCachesForTests } = await import('../promptSlots.js')

after(() => {
  rmSync(HOME, { recursive: true, force: true })
})

describe('1. Identity assets mtime/size/ino cache', () => {
  test('hits cache when files are unchanged and invalidates on edit, SOUL.md plant, delete, or revocation', async () => {
    resetRuntimeIdentityAdmissionCache()
    const profile = {
      profileId: 'cache-prof-1',
      legacyAgentId: 'legacy-cache-agent',
      canonicalAgentId: 'canon-cache-agent',
      localPersonaPath: 'agents/legacy-cache-agent/CLAUDE.md',
      localSkillStorageId: 'legacy-cache-agent',
    }
    const config = {
      version: 1,
      gateway: { bind: '127.0.0.1', port: 0, accessToken: 't' },
      auth: { mode: 'subscription', claudeCodePath: '' },
      sessions: { dbPath: join(HOME, 'sessions.db') },
      defaults: { model: 'deepseek-v4-flash', permissionMode: 'default' },
    }
    mkdirSync(paths.agentDir(profile.legacyAgentId), { recursive: true })
    mkdirSync(paths.agentDir(profile.canonicalAgentId), { recursive: true })
    mkdirSync(join(HOME, 'shared-core'), { recursive: true })
    writeFileSync(join(HOME, 'SHARED_CORE.md'), 'index')
    for (const id of [profile.legacyAgentId, profile.canonicalAgentId]) {
      symlinkSync(join(HOME, 'shared-core'), join(paths.agentDir(id), 'memory'))
      symlinkSync(join(HOME, 'SHARED_CORE.md'), join(paths.agentDir(id), 'MEMORY.md'))
    }
    const manualPath = paths.agentClaudeMd(profile.legacyAgentId)
    const canonPath = paths.agentClaudeMd(profile.canonicalAgentId)
    writeFileSync(manualPath, 'MANUAL V1')
    writeFileSync(canonPath, 'CANONICAL V1')
    writeFileSync(paths.config, JSON.stringify(config))
    await writeAgentsConfig({
      agents: [
        { id: profile.legacyAgentId, model: 'deepseek-v4-flash', persona: manualPath },
        { id: profile.canonicalAgentId, source: 'marketplace', model: 'deepseek-v4-flash', persona: canonPath },
      ],
      default: profile.legacyAgentId,
      routes: [],
    })

    let readiness: 'ready' | 'unavailable' = 'ready'
    let fetchCalls = 0
    let resolveCalls = 0
    const deps = {
      fetchProjection: async () => {
        fetchCalls += 1
        return {
          schema: 1 as const,
          userId: '3',
          profiles: [{ profile, readiness }],
        }
      },
      resolveAgent: async (...args: Parameters<typeof resolveRuntimeExecutionAgent>) => {
        resolveCalls += 1
        return resolveRuntimeExecutionAgent(...args)
      },
    }

    // First call: miss -> full resolution
    const r1 = await resolveCachedRuntimeExecutionAgent({ id: profile.legacyAgentId }, deps)
    assert.equal(r1.agent.id, profile.canonicalAgentId)
    assert.equal(fetchCalls, 1)
    assert.equal(resolveCalls, 1)
    assert.equal(getRuntimeIdentityAdmissionCacheStats().misses, 1)
    assert.equal(getRuntimeIdentityAdmissionCacheStats().hits, 0)

    // Second call with unchanged files: master projection still fetched fresh, disk validation hits cache
    const r2 = await resolveCachedRuntimeExecutionAgent({ id: profile.legacyAgentId }, deps)
    assert.equal(r2.context.fingerprint, r1.context.fingerprint)
    assert.equal(fetchCalls, 2)
    assert.equal(resolveCalls, 1, 'unchanged files must hit in-memory cache without re-reading disk')
    assert.equal(getRuntimeIdentityAdmissionCacheStats().hits, 1)

    // Edit manual file + advance mtime: must invalidate and recompute fingerprint
    writeFileSync(manualPath, 'MANUAL V2 UPDATED CONTENT')
    const future = (Date.now() + 5_000) / 1000
    utimesSync(manualPath, future, future)
    const r3 = await resolveCachedRuntimeExecutionAgent({ id: profile.legacyAgentId }, deps)
    assert.notEqual(r3.context.fingerprint, r1.context.fingerprint)
    assert.equal(resolveCalls, 2, 'edited manual must invalidate mtime/size cache')

    // Plant unregistered SOUL.md: must invalidate cache and fail closed with COMPAT_CONFIG_CONFLICT
    const rogueSoul = join(paths.agentDir(profile.legacyAgentId), 'SOUL.md')
    writeFileSync(rogueSoul, 'rogue soul')
    await assert.rejects(
      resolveCachedRuntimeExecutionAgent({ id: profile.legacyAgentId }, deps),
      /COMPAT_CONFIG_CONFLICT|SOUL\.md/,
    )
    rmSync(rogueSoul, { force: true })

    // Re-warm cache, then revoke master readiness: must fail closed immediately
    await resolveCachedRuntimeExecutionAgent({ id: profile.legacyAgentId }, deps)
    readiness = 'unavailable'
    await assert.rejects(
      resolveCachedRuntimeExecutionAgent({ id: profile.legacyAgentId }, deps),
      /not ready/,
    )

    // Restore readiness and delete manual file: must invalidate and fail closed
    readiness = 'ready'
    rmSync(manualPath, { force: true })
    await assert.rejects(
      resolveCachedRuntimeExecutionAgent({ id: profile.legacyAgentId }, deps),
      /COMPAT_CONFIG_CONFLICT|regular file/,
    )
  })
})

describe('2. Async beginMemoryTurnTracking & cancel short-circuit in turnRetryLoop', () => {
  function makeStubSession(sessionKey: string) {
    return {
      sessionKey,
      agentId: 'main',
      peerId: 'peer-async-mem',
      channel: 'webchat',
      providerTag: 'ccb',
      model: 'deepseek-v4-flash',
      turns: 0,
      runner: { executionBackend: undefined },
    } as any
  }

  test('M4 durable dispatch surfaces the first transient failure; standalone and M3 retain local retry', async () => {
    for (const [id, model, durable] of [
      ['master', 'MiniMax-M4', true], ['local', 'MiniMax-M4', false], ['other', 'MiniMax-M3', true],
    ] as const) {
      const session = makeStubSession('agent:main:webchat:dm:m4-' + id)
      session.model = model
      const dispatchContext = durable ? {
        userId: 'u-m4', sessionId: 'web-m4-' + id, clientMessageId: 'cm-m4-' + id,
        dispatchId: 'd-m4-' + id, attemptNo: 1,
      } : undefined
      if (dispatchContext) await insertQueuedTurnDispatch({ ...dispatchContext, payloadHash: 'h' })
      const calls: boolean[][] = []
      const turn = executeTurnWithRetryLoop({
        session, dispatchContext, userTextOrBlocks: 'go', contextOverflowRetryInputs: [], onEvent: () => {},
        deps: {
          cancelHost: {} as any, cancelDeps: {} as any, getResumeMapId: () => undefined,
          beginMemoryTurnTracking: async () => {},
          failClosedOnRunningCasMiss: async () => { throw new Error('CAS miss') },
          notifyDispatchRunningReceipt: () => {},
          runOneTurn: async ({ retryTransientErrors, retryPhantomErrors }) => {
            calls.push([retryTransientErrors, retryPhantomErrors])
            if (calls.length === 1) throw new Error('upstream failed')
          },
          isExplicitRemoteOverflowError: () => false, tryUniversalOverflowAutoCompact: async () => null,
          isUniversalOverflowError: () => false, classifyRunError: () => ({ code: 'upstream_failed' }),
          advanceTransientBreaker: () => ({ open: false, consecutive: 1 }),
          resolveTransientBreakerThreshold: () => 3, formatTransientCircuitOpenError: () => 'open',
          transientRetryDelayMs: () => 0,
        },
      })
      if (id === 'master') {
        await assert.rejects(turn, /upstream failed/)
        assert.deepEqual(calls, [[true, false]]) // overflow repair remains available
      } else {
        await turn
        assert.deepEqual(calls, [[true, true], [true, true]])
      }
    }
  })

  test('does not block runOneTurn while beginMemoryTurnTracking is pending, and awaits it in finally', async () => {
    let releaseTracking!: () => void
    let trackingResolved = false
    const events: string[] = []
    const trackingGate = new Promise<void>((resolve) => {
      releaseTracking = () => {
        trackingResolved = true
        events.push('tracking_resolved')
        resolve()
      }
    })

    const session = makeStubSession('agent:main:webchat:dm:async-mem-1')
    const turnPromise = executeTurnWithRetryLoop({
      session,
      userTextOrBlocks: 'hello',
      onEvent: () => {},
      contextOverflowRetryInputs: [],
      deps: {
        cancelHost: {} as any,
        cancelDeps: {} as any,
        getResumeMapId: () => undefined,
        beginMemoryTurnTracking: async () => {
          events.push('tracking_started')
          await trackingGate
        },
        failClosedOnRunningCasMiss: async () => {
          throw new Error('unexpected cas miss')
        },
        notifyDispatchRunningReceipt: () => {},
        runOneTurn: async () => {
          events.push('run_one_turn_started')
          assert.equal(
            trackingResolved,
            false,
            'runOneTurn must start before beginMemoryTurnTracking finishes',
          )
          releaseTracking()
        },
        isExplicitRemoteOverflowError: () => false,
        tryUniversalOverflowAutoCompact: async () => null,
        isUniversalOverflowError: () => false,
        classifyRunError: () => ({ code: 'unknown' }),
        advanceTransientBreaker: () => ({ open: false, consecutive: 0 }),
        resolveTransientBreakerThreshold: () => 3,
        formatTransientCircuitOpenError: () => 'open',
        transientRetryDelayMs: () => 0,
      },
    })

    await turnPromise
    assert.deepEqual(events, ['tracking_started', 'run_one_turn_started', 'tracking_resolved'])
  })

  test('swallows async rejection from beginMemoryTurnTracking without blocking or unhandledRejection', async () => {
    let unhandled: unknown = null
    const onUnhandled = (err: unknown) => {
      unhandled = err
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const events: string[] = []
      let rejectTracking!: () => void
      const gate = new Promise<void>((resolve) => { rejectTracking = resolve })
      await executeTurnWithRetryLoop({
        session: makeStubSession('agent:main:webchat:dm:async-mem-reject'),
        userTextOrBlocks: 'hello',
        onEvent: () => {},
        contextOverflowRetryInputs: [],
        deps: {
          cancelHost: {} as any,
          cancelDeps: {} as any,
          getResumeMapId: () => undefined,
          beginMemoryTurnTracking: async () => {
            events.push('tracking')
            await gate
            events.push('rejected')
            throw new Error('simulated memory db error')
          },
          failClosedOnRunningCasMiss: async () => {
            throw new Error('unexpected')
          },
          notifyDispatchRunningReceipt: () => {},
          runOneTurn: async () => {
            events.push('run')
            rejectTracking()
          },
          isExplicitRemoteOverflowError: () => false,
          tryUniversalOverflowAutoCompact: async () => null,
          isUniversalOverflowError: () => false,
          classifyRunError: () => ({ code: 'unknown' }),
          advanceTransientBreaker: () => ({ open: false, consecutive: 0 }),
          resolveTransientBreakerThreshold: () => 3,
          formatTransientCircuitOpenError: () => 'open',
          transientRetryDelayMs: () => 0,
        },
      })
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.deepEqual(events, ['tracking', 'run', 'rejected'])
      assert.equal(unhandled, null)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  test('cancelled dispatch short-circuits without invoking beginMemoryTurnTracking or runOneTurn', async () => {
    const dispatchContext = {
      userId: 'u-cancel-1',
      sessionId: 'sess-cancel-1',
      clientMessageId: 'cmid-cancel-1',
      dispatchId: 'disp-cancel-1',
      attemptNo: 1,
    }
    await insertRejectedTombstoneIfAbsent({
      ...dispatchContext,
      payloadHash: '0'.repeat(64),
      now: Date.now(),
    })

    let trackingCalled = false
    let runCalled = false
    let cancelledHookCalled = false
    await executeTurnWithRetryLoop({
      session: makeStubSession('agent:main:webchat:dm:async-mem-cancel'),
      userTextOrBlocks: 'should cancel',
      onEvent: () => {},
      dispatchContext,
      onZeroSubmitCancelled: () => {
        cancelledHookCalled = true
      },
      contextOverflowRetryInputs: [],
      deps: {
        cancelHost: {} as any,
        cancelDeps: {} as any,
        getResumeMapId: () => undefined,
        beginMemoryTurnTracking: async () => {
          trackingCalled = true
        },
        failClosedOnRunningCasMiss: async () => {
          throw new Error('should not fail-closed on matched rejected tombstone')
        },
        notifyDispatchRunningReceipt: () => {},
        runOneTurn: async () => {
          runCalled = true
        },
        isExplicitRemoteOverflowError: () => false,
        tryUniversalOverflowAutoCompact: async () => null,
        isUniversalOverflowError: () => false,
        classifyRunError: () => ({ code: 'unknown' }),
        advanceTransientBreaker: () => ({ open: false, consecutive: 0 }),
        resolveTransientBreakerThreshold: () => 3,
        formatTransientCircuitOpenError: () => 'open',
        transientRetryDelayMs: () => 0,
      },
    })
    assert.equal(cancelledHookCalled, true)
    assert.equal(trackingCalled, false, 'cancelled dispatch must not start memory tracking')
    assert.equal(runCalled, false, 'cancelled dispatch must not invoke runOneTurn')
  })
})

describe('3. Non-Box engines skip synchronous disk idle checks', () => {
  test('mayHaveBoxIdleState short-circuits non-CCB, remote, and non-Box CCB sessions', () => {
    const base = {
      sessionKey: 'agent:main:webchat:dm:idle-skip',
      runner: { executionBackend: undefined },
    } as any

    // Non-CCB engines never trigger Box idle disk checks
    for (const providerTag of ['codex', 'antigravity', 'grok', 'cursor', 'zcode']) {
      assert.equal(
        mayHaveBoxIdleState({ ...base, providerTag, model: 'gpt-6.2-sol' }, undefined),
        false,
        `${providerTag} should skip disk idle checks`,
      )
    }

    // Remote-backed CCB never owns local Box idle state
    assert.equal(
      mayHaveBoxIdleState(
        {
          ...base,
          providerTag: 'ccb',
          model: BOX_API_MODELS[0]!.id,
          runner: { executionBackend: { kind: 'remote-driver-v4', operationId: 'op-1' } },
        },
        undefined,
      ),
      false,
    )

    // Non-Box CCB models (DeepSeek, MiniMax, Muse-Spark) skip disk idle checks
    for (const model of ['deepseek-v4-flash', 'minimax-m4', 'muse-spark-1.3-go']) {
      assert.equal(
        mayHaveBoxIdleState({ ...base, providerTag: 'ccb', model }, undefined),
        false,
        `non-Box CCB model ${model} should skip disk idle checks`,
      )
    }

    // Box CCB model, prior Box context owner, or active in-memory idle flags MUST check disk
    assert.equal(
      mayHaveBoxIdleState({ ...base, providerTag: 'ccb', model: BOX_API_MODELS[0]!.id }, undefined),
      true,
    )
    assert.equal(
      mayHaveBoxIdleState(
        { ...base, providerTag: 'ccb', model: 'deepseek-v4-flash', _boxContextOwner: BOX_NATIVE_CONTEXT_OWNER },
        undefined,
      ),
      true,
    )
    assert.equal(
      mayHaveBoxIdleState(
        { ...base, providerTag: 'codex', model: 'gpt-6.2-sol', _idleRunning: true },
        undefined,
      ),
      true,
    )

    // Must not evaluate executionDescriptor.contextOwner before the idle gate when
    // the session is already known to be Box-owned or targeting a Box API model.
    let contextOwnerReads = 0
    const guardedOpts = {
      modelAuthority: {
        executionDescriptor: Object.defineProperty({}, 'contextOwner', {
          get() {
            contextOwnerReads++
            throw new Error('contextOwner accessed before idle gate')
          },
        }),
      },
    } as any
    assert.equal(
      mayHaveBoxIdleState(
        { ...base, providerTag: 'ccb', model: 'deepseek-v4-flash', _boxContextOwner: BOX_NATIVE_CONTEXT_OWNER },
        guardedOpts,
      ),
      true,
    )
    assert.equal(
      mayHaveBoxIdleState(
        { ...base, providerTag: 'ccb', model: BOX_API_MODELS[0]!.id },
        guardedOpts,
      ),
      true,
    )
    assert.equal(contextOwnerReads, 0)
  })
})

describe('4. muse-spark promptFreezeInputsKey prefix stability', () => {
  test('ignores vision capability drift, empty effort, duplicate tools, and object key order', () => {
    const base = {
      agentId: 'main',
      model: 'muse-spark-1.3-go',
      provider: 'ccb',
      cacheLayout: 'static-first',
      availableMcpTools: ['skill_view', 'skill_search'],
      projectId: null,
      sessionId: 'sess-muse-1',
      cwd: '/workspace/s1',
      repoSnapshot: { owner: 'org', repo: 'app', branch: 'main', status: 'ready' },
      intelligentUi: false,
      promptPolicyFingerprint: 'fp-1',
    }
    const keyUndefinedVision = promptFreezeInputsKey({
      ...base,
      modelSupportsVision: undefined,
      effortLevel: undefined,
    })
    const keyTrueVision = promptFreezeInputsKey({
      ...base,
      modelSupportsVision: true,
      effortLevel: '',
      availableMcpTools: ['skill_search', 'skill_view', 'skill_view'],
      repoSnapshot: { status: 'ready', branch: 'main', repo: 'app', owner: 'org' },
    })
    const keyFalseVision = promptFreezeInputsKey({
      ...base,
      modelSupportsVision: false,
    })
    assert.equal(keyUndefinedVision, keyTrueVision)
    assert.equal(keyUndefinedVision, keyFalseVision)

    // Genuine explicit changes still invalidate
    assert.notEqual(
      keyUndefinedVision,
      promptFreezeInputsKey({ ...base, effortLevel: 'max' }),
    )
    assert.notEqual(
      keyUndefinedVision,
      promptFreezeInputsKey({ ...base, model: 'deepseek-v4-flash' }),
    )
  })
})

describe('5. Codex app-server avoids process restart on per-turn parameters', () => {
  test('entering and leaving Astra 400K reloads the process window', () => {
    for (const [prevModel, nextModel] of [
      ['gpt-6.3-astra', 'gpt-6.3-astra-400k'],
      ['gpt-6.3-astra-400k', 'gpt-6.3-astra'],
      ['gpt-6.3-astra-400k', 'gpt-6.3-astra-1m'],
    ]) {
      assert.equal(codexProcessConfigRequiresRestart({
        prevModel, nextModel, modelChanged: true, toolsetsChanged: false,
        effortChanged: false, prevEffort: 'xhigh', nextEffort: 'xhigh',
      }), true)
    }
  })

  test('codexProcessConfigRequiresRestart keeps process alive for per-turn effort/model/toolsets changes', () => {
    // Non-max effort transitions: per-turn via turn/start collaborationMode.settings.reasoning_effort
    for (const [prevEffort, nextEffort] of [
      [undefined, 'low'],
      ['low', 'medium'],
      ['medium', 'high'],
      ['high', 'xhigh'],
      ['xhigh', undefined],
    ] as const) {
      assert.equal(
        codexProcessConfigRequiresRestart({
          effortChanged: true,
          modelChanged: false,
          toolsetsChanged: false,
          prevEffort,
          nextEffort,
          prevModel: 'gpt-6-luna',
          nextModel: 'gpt-6-luna',
        }),
        false,
        `effort ${String(prevEffort)} -> ${String(nextEffort)} must not restart app-server`,
      )
    }

    // Same-process-argv model switches: per-turn via turn/start model + collaborationMode.settings.model
    assert.equal(
      codexProcessConfigRequiresRestart({
        effortChanged: false,
        modelChanged: true,
        toolsetsChanged: false,
        prevEffort: 'high',
        nextEffort: 'high',
        prevModel: 'gpt-6-luna',
        nextModel: 'gpt-6.1-sol',
      }),
      false,
    )

    // Crossing the local Ultra cohort boundary changes spawn-time multi-agent flags -> MUST restart
    assert.equal(
      codexProcessConfigRequiresRestart({
        effortChanged: false,
        modelChanged: true,
        toolsetsChanged: false,
        prevEffort: 'high',
        nextEffort: 'high',
        prevModel: 'gpt-6-luna',
        nextModel: 'gpt-6.2-sol',
      }),
      true,
    )

    // Toolsets changes have no Codex CLI flag and never require restart
    assert.equal(
      codexProcessConfigRequiresRestart({
        effortChanged: false,
        modelChanged: false,
        toolsetsChanged: true,
        prevEffort: 'medium',
        nextEffort: 'medium',
        prevModel: 'gpt-6.2-sol',
        nextModel: 'gpt-6.2-sol',
      }),
      false,
    )

    // Entering or leaving effort === 'max' changes spawn-time RESEARCH prompt slot -> MUST restart
    assert.equal(
      codexProcessConfigRequiresRestart({
        effortChanged: true,
        modelChanged: false,
        toolsetsChanged: false,
        prevEffort: 'high',
        nextEffort: 'max',
        prevModel: 'gpt-6.2-sol',
        nextModel: 'gpt-6.2-sol',
      }),
      true,
    )
    assert.equal(
      codexProcessConfigRequiresRestart({
        effortChanged: true,
        modelChanged: false,
        toolsetsChanged: false,
        prevEffort: 'max',
        nextEffort: 'high',
        prevModel: 'gpt-6.2-sol',
        nextModel: 'gpt-6.2-sol',
      }),
      true,
    )

    // Switching to/from qwen3.8-max alters `-c model_catalog_json=...` -> MUST restart
    assert.equal(
      codexProcessConfigRequiresRestart({
        effortChanged: false,
        modelChanged: true,
        toolsetsChanged: false,
        prevEffort: 'high',
        nextEffort: 'high',
        prevModel: 'gpt-6.2-sol',
        nextModel: 'qwen3.8-max',
      }),
      true,
    )
  })

  test('preheatSignature ignores non-max effort drift so preheated Codex process is reused', () => {
    const runner = new CodexAppServerRunner({
      sessionKey: 'agent:main:webchat:dm:codex-preheat-sig',
      agentId: 'main',
      cwd: HOME,
      model: 'gpt-6.2-sol',
      effortLevel: 'medium',
    })
    const sigMedium = (runner as any).preheatSignature(null, HOME)
    runner.setEffortLevel('high')
    const sigHigh = (runner as any).preheatSignature(null, HOME)
    assert.equal(sigMedium, sigHigh, 'medium -> high must preserve preheat signature')

    runner.setEffortLevel('max')
    const sigMax = (runner as any).preheatSignature(null, HOME)
    assert.notEqual(sigHigh, sigMax, 'entering max research mode must invalidate preheat signature')
  })

  test('SessionManager.submit reuses Codex runner on per-turn effort/model changes and restarts on max', async () => {
    const { SessionManager } = await import('../sessionManager.js')
    const { CodexAdapter } = await import('../engine/codexAdapter.js')
    const { promptPrivacyFingerprint } = await import('../promptPrivacyPolicy.js')
    const smConfig = {
      version: 1,
      gateway: { bind: '127.0.0.1', port: 0, accessToken: 't' },
      auth: { mode: 'subscription', claudeCodePath: '' },
      sessions: { dbPath: join(HOME, 'sessions.db') },
      defaults: { model: 'gpt-6-luna', permissionMode: 'bypassPermissions' },
    } as any
    const sm = new SessionManager(smConfig)
    const kernelShutdowns: number[] = []
    class FakeCodexKernel extends EventEmitter {
      model: string | undefined = 'gpt-6-luna'
      effortLevel: string | undefined = 'medium'
      serviceTier: any = null
      isRunning = true
      lastActivityAt = Date.now()
      waitingForUserInput = false
      nativeSessionId = 'thr-reuse-1'
      promptPolicyFingerprint = promptPrivacyFingerprint(
        { schemaVersion: 1, profile: null },
        'codex-reuse-sm',
      )
      setModel(m: string | undefined) { this.model = m }
      setEffortLevel(e: string | undefined) { this.effortLevel = e }
      setServiceTier() { return 'unchanged' as const }
      setPromptPrivacy() {}
      clearPromptPrivacy() {}
      assertPromptPrivacyStopped() {}
      setTraceId() {}
      setConsultTurn() {}
      setCodexRoute() {}
      setConversationMode() {}
      hasIngestedParentTurn = false
      async setGoalState() {}
      updateConfig() {}
      getBoundRepoBinding() { return null }
      clearSessionId() {}
      setResumeSessionId() {}
      interrupt() { return true }
      async waitForOutputDrain() {}
      needsRestartForConfigChange(changes: Parameters<typeof codexProcessConfigRequiresRestart>[0]) {
        return codexProcessConfigRequiresRestart(changes)
      }
      async shutdown() {
        kernelShutdowns.push(Date.now())
        this.isRunning = false
      }
      async start() { this.isRunning = true }
      async submit(_prompt: unknown, _reqId?: string) {
        this.emit('message', {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'ok',
          duration_ms: 1,
          num_turns: 1,
          usage: { input_tokens: 10, output_tokens: 5 },
        })
      }
    }
    const fakeKernel = new FakeCodexKernel()
    const adapter = new CodexAdapter(
      {
        sessionKey: 'agent:main:webchat:dm:codex-reuse-sm',
        agentId: 'main',
        agentBaseDir: HOME,
        config: smConfig,
        model: 'gpt-6-luna',
        effortLevel: 'medium',
      } as any,
      fakeKernel as any,
    )
    const session = {
      sessionKey: 'agent:main:webchat:dm:codex-reuse-sm',
      agentId: 'main',
      channel: 'webchat',
      peerId: 'codex-reuse-sm',
      userId: 'default',
      workspaceMode: 'legacy',
      workspaceCwd: HOME,
      title: 'codex reuse',
      startedAt: Date.now(),
      runner: adapter,
      ccbSessionId: null,
      lock: Promise.resolve(),
      lastUsedAt: Date.now(),
      totalCostUSD: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheCreationTokens: 0,
      turns: 1,
      _lastCcbCumulativeCost: 0,
      model: 'gpt-6-luna',
      toolUseIdToName: new Map(),
      executionTarget: { kind: 'local' },
      providerTag: 'codex',
      agentProvider: 'codex-native',
    } as any
    ;(sm as any).sessions.set(session.sessionKey, session)

    // Plant a corrupt idle candidate file on disk to prove non-Box Codex submit skips disk idle checks
    const idleCandDir = join(HOME, 'idle-candidates')
    mkdirSync(idleCandDir, { recursive: true })
    writeFileSync(join(idleCandDir, `${encodeURIComponent(session.sessionKey)}.json`), '{corrupt-json')

    try {
      // Turn 1: change effort medium -> high AND same-cohort model gpt-6-luna -> gpt-6.1-sol -> NO shutdown!
      await sm.submit(session, 'turn 1', () => {}, 'high', 'gpt-6.1-sol')
      assert.equal(kernelShutdowns.length, 0, 'per-turn effort+model change must not restart Codex app-server')
      assert.equal(fakeKernel.effortLevel, 'high')
      assert.equal(fakeKernel.model, 'gpt-6.1-sol')

      // Turn 2: enter max research mode -> MUST restart app-server
      await sm.submit(session, 'turn 2', () => {}, 'max', 'gpt-6.1-sol')
      assert.equal(kernelShutdowns.length, 1, 'entering effort=max must restart Codex app-server')
      assert.equal(fakeKernel.effortLevel, 'max')
    } finally {
      await sm.shutdownAll()
    }
  })
})

describe('6. CCB prompt assembly collaborator persona mtime cache', () => {
  test('caches collaborator summary by mtime+size and refreshes immediately on edit', async () => {
    resetPromptSlotAssetCachesForTests()
    const peerPersona = join(HOME, 'agents', 'collab-peer', 'CLAUDE.md')
    mkdirSync(join(HOME, 'agents', 'collab-peer'), { recursive: true })
    writeFileSync(peerPersona, '# Peer\nOriginal capability summary v1\n')
    await writeAgentsConfig({
      agents: [
        { id: 'main', model: 'deepseek-v4-flash' },
        { id: 'collab-peer', source: 'marketplace', model: 'deepseek-v4-flash', persona: peerPersona },
      ],
      default: 'main',
      routes: [],
    })

    const slot1 = await buildAgentsSlot({
      agentId: 'main',
      provider: 'ccb',
      sessionKey: 'agent:main:webchat:dm:collab-cache',
      delegateModelCatalog: false,
    })
    assert.match(slot1.content, /Original capability summary v1/)

    // Edit persona + bump mtime -> cache invalidates and picks up new summary
    writeFileSync(peerPersona, '# Peer\nUpdated capability summary v2 with new skills\n')
    const nextSec = (Date.now() + 5_000) / 1000
    utimesSync(peerPersona, nextSec, nextSec)

    const slot2 = await buildAgentsSlot({
      agentId: 'main',
      provider: 'ccb',
      sessionKey: 'agent:main:webchat:dm:collab-cache',
      delegateModelCatalog: false,
    })
    assert.match(slot2.content, /Updated capability summary v2 with new skills/)
    assert.doesNotMatch(slot2.content, /Original capability summary v1/)
  })
})

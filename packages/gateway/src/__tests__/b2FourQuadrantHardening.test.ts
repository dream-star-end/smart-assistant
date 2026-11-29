import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  CODEX_ENGINE_MODELS,
  CURSOR_ENGINE_MODELS,
  isRetiredCompatModel,
  isRetiredLegacyRemoteBackend,
  parseRemoteExecutionBackend,
  retiredModelEngine,
} from '@openclaude/protocol'
import { CodexRemoteRelay, CodexSshHost } from '../codexCommissioning.js'
import { DelegateDurableDb } from '../delegateDurable.js'
import type { RunDelegateInput } from '../delegatePolicy.js'
import type {
  DelegateProgressContext,
  DelegateRouteBundle,
  DelegateRuntimeDeps,
  DelegateRuntimeHost,
  DelegateTurnBuffers,
  DelegateTurnOutcome,
} from '../delegate/runtimeTypes.js'
import { finalizeDelegateTurnResources } from '../delegate/settlementAndCallback.js'
import { executeDelegateTurn } from '../delegate/turnExecutor.js'
import type { RegisteredToolDefinition, ToolExecutionContext } from '../execEnv/index.js'
import type { AgentSession } from '../sessionManager.js'
import type { BrokerBashJobManager } from '../toolBrokerBashJobs.js'
import { registerDefaultBrokerLocalTools } from '../toolBrokerLocalTools.js'

test('Q1: retired models and legacy v1 remote backends remain read-only compatible while active tracks fail closed', () => {
  for (const [id, engine] of [
    ['gpt-5.6-sol', 'codex'],
    ['gpt-6-sol', 'codex'],
    ['cursor-grok-4.5-high', 'cursor'],
    ['cc5-remote-t1555u', 'ccb'],
  ] as const) {
    assert.equal(isRetiredCompatModel(id), true)
    assert.equal(retiredModelEngine(id), engine)
    assert.equal(
      CODEX_ENGINE_MODELS.some((m) => (m.id as string) === id),
      false,
    )
    assert.equal(
      CURSOR_ENGINE_MODELS.some((m) => (m.id as string) === id),
      false,
    )
  }

  const legacyCodex = parseRemoteExecutionBackend({
    kind: 'codex-app-server-v1',
    version: 1,
    operationId: '11111111-1111-4111-8111-111111111111',
    sessionKey: 'agent:main:webchat:dm:legacy_hist_row',
    generation: '1',
    profileId: 'pro',
    authEpoch: 'epoch-1',
  })
  assert.equal(isRetiredLegacyRemoteBackend(legacyCodex), true)
  assert.throws(() => new CodexSshHost(), /CODEX_REMOTE_V1_RETIRED/)
  assert.throws(() => new CodexRemoteRelay(), /CODEX_REMOTE_V1_RETIRED/)
})

test('Q1: DelegateDurableDb hydrates legacy rows missing optional fields without crashing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-b2-q1-durable-'))
  try {
    const db = new DelegateDurableDb(join(dir, 'delegate-jobs.db'))
    try {
      db.upsert({
        id: 'dlgjob-legacy-row-1',
        agentId: 'coding-assistant',
        state: 'completed',
        kind: 'delegate',
        generation: 0,
        attemptNo: 1,
        fencingEpoch: 1,
        checkpointKind: 'none',
        callback: 'none',
        callbackState: 'none',
        callbackEpoch: 0,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_100,
        lastActivityAt: 1_700_000_000_100,
        result: { httpStatus: 200, body: { ok: true, output: 'legacy ok' } },
      })
      const loaded = db.get('dlgjob-legacy-row-1')
      assert.ok(loaded)
      assert.equal(loaded.id, 'dlgjob-legacy-row-1')
      assert.equal(loaded.traceId, undefined)
      assert.equal(loaded.notifyDeliveryToken, undefined)
      assert.equal(loaded.retiredAt, null)
    } finally {
      db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Q4: executeDelegateTurn checks pre-aborted taskboard signal before starting _runLog', async () => {
  let runLogStarted = 0
  let destroyedKey: string | null = null
  let detached = false
  const ac = new AbortController()
  ac.abort('cancelled')

  const host = {
    _runLog: {
      start: () => {
        runLogStarted += 1
        return { id: 'run-1' }
      },
      complete: () => {},
    },
    sessions: {
      destroySession: async (k: string) => {
        destroyedKey = k
      },
    },
  } as unknown as DelegateRuntimeHost

  const deps = {} as DelegateRuntimeDeps
  const input = {
    targetAgentId: 'coding-assistant',
    goal: 'test pre-aborted delegate',
    depth: 0,
    taskboardControl: { signal: ac.signal },
  } as unknown as RunDelegateInput

  const res = await executeDelegateTurn(host, deps, {
    input,
    session: {} as AgentSession,
    sessionKey: 'agent:coding-assistant:delegate:main:pre-abort',
    isReview: false,
    routeBundle: {} as DelegateRouteBundle,
    progressCtx: {} as DelegateProgressContext,
    buffers: {
      durableTranscript: [],
      durableRuntimeEvents: [],
      durableEngineBillings: [],
      durableGoalUsageRecords: [],
      getLastChildActivityAt: () => Date.now(),
      markChildActivity: () => {},
    } satisfies DelegateTurnBuffers,
    detachAncestorActivity: () => {
      detached = true
    },
  })

  assert.equal(res.abortedBeforeSubmit, true)
  assert.equal(runLogStarted, 0)
  assert.equal(detached, true)
  assert.equal(destroyedKey, 'agent:coding-assistant:delegate:main:pre-abort')
})

test('Q4: finalizeDelegateTurnResources releases slot, subsequent leases, guards, and session even when an earlier lease release fails', async () => {
  const events: string[] = []
  const host = {
    log: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} },
    sessions: {
      flushSessionTailFolding: async () => {},
      destroySession: async () => {
        events.push('destroySession')
      },
    },
    _releaseDelegateSlot: () => {
      events.push('releaseSlot')
    },
    _hiddenDelegateGuard: {
      resetForParent: () => {
        events.push('resetHidden')
      },
    },
    _memberDelegateGuard: {
      resetForParent: () => {
        events.push('resetMember')
      },
    },
  } as unknown as DelegateRuntimeHost

  const buffers: DelegateTurnBuffers = {
    durableTranscript: [],
    durableRuntimeEvents: [],
    durableEngineBillings: [],
    durableGoalUsageRecords: [],
    getLastChildActivityAt: () => Date.now(),
    markChildActivity: () => {},
  }
  const session = {
    _durableDelegateTranscript: buffers.durableTranscript,
    _durableDelegateRuntimeEvents: buffers.durableRuntimeEvents,
    _durableDelegateEngineBillings: buffers.durableEngineBillings,
    _durableDelegateGoalUsageRecords: buffers.durableGoalUsageRecords,
  } as unknown as AgentSession

  const routeBundle = {
    grokRouteLease: {
      release: async () => {
        events.push('grokReleaseThrow')
        throw new Error('grok release transient error')
      },
    },
    antigravityRouteLease: {
      release: async () => {
        events.push('antigravityRelease')
      },
    },
    remoteLaneLease: {
      release: async () => {
        events.push('remoteLaneRelease')
      },
    },
  } as unknown as DelegateRouteBundle

  const outcome: DelegateTurnOutcome = {
    output: 'done',
    error: '',
    timedOut: false,
    cancelled: false,
    liveEngineBilling: null,
    liveSettleTask: null,
    liveExternalBilling: null,
    submitSettled: true,
    turnStartedAt: Date.now(),
  }

  await finalizeDelegateTurnResources(host, {
    input: { targetAgentId: 'coding-assistant', goal: 'cleanup', depth: 0 } as RunDelegateInput,
    session,
    sessionKey: 'agent:coding-assistant:delegate:main:cleanup-test',
    routeBundle,
    buffers,
    outcome,
    slotOpts: { parentBucketKey: 'parent', isReview: false },
    refundMemberQuota: () => {},
    unregister: () => {
      events.push('unregister')
    },
  })

  assert.deepEqual(events, [
    'unregister',
    'releaseSlot',
    'grokReleaseThrow',
    'antigravityRelease',
    'remoteLaneRelease',
    'resetHidden',
    'resetMember',
    'destroySession',
  ])
  assert.equal(session._durableDelegateTranscript, undefined)
  assert.equal(session._durableDelegateRuntimeEvents, undefined)
  assert.equal(session._durableDelegateEngineBillings, undefined)
  assert.equal(session._durableDelegateGoalUsageRecords, undefined)
})

test('Q4: ToolBroker local ripgrep tools fail immediately on pre-aborted signal without spawning', async () => {
  const registered = new Map<string, RegisteredToolDefinition>()
  registerDefaultBrokerLocalTools({
    registerTool: (def) => {
      registered.set(def.canonicalName, def)
    },
    bashJobs: {} as BrokerBashJobManager,
    baseToolEnv: { PATH: process.env.PATH },
    resolveWorkspaceCwd: () => process.cwd(),
  })

  const grepTool = registered.get('oc_grep')
  assert.ok(grepTool)
  const ac = new AbortController()
  ac.abort('PRE_ABORTED_Q4')
  const ctx: ToolExecutionContext = {
    leaseId: 'lease-1',
    sessionKey: 'agent:main:webchat:dm:q4-preabort',
    callId: 'call-1',
    turnId: 'turn-1',
    idempotencyKey: 'idem-1',
    signal: ac.signal,
    emitStdout: () => {},
    emitStderr: () => {},
  }

  await assert.rejects(
    () => Promise.resolve(grepTool.handler({ pattern: 'never-spawned' }, ctx)),
    /PRE_ABORTED_Q4/,
  )
})

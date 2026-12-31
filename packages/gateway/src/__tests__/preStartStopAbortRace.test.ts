/**
 * OCV5-934 — Pre-start & retry-backoff Stop race with durable turn_dispatch_inbox.
 *
 * Reproduces the commercial User 4 incident:
 *   1. Turn is admitted into real SQLite turn_dispatch_inbox (`queued`).
 *   2. submit() mounts `_externalTurnAbort` & `_runningClientMessageId` and runs
 *      pre-start prep (before `_runOneTurn` installs `_persistActiveTurn`).
 *   3. User clicks Stop → `interruptClientTurn` aborts `_externalTurnAbort` and
 *      arms `_preStartStops`.
 *   4. `runOneTurnWithRetry` transitions inbox `queued → running`.
 *   5. Previously, `throwIfLogicalTurnCancelled` threw raw `AbortError`, skipping
 *      terminal tape persistence and stranding the inbox row in `running` for
 *      1–2 minutes until periodic recovery synthesized a fake `SERVICE_RESTART`.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/preStartStopAbortRace.test.ts
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { encodeUpstreamRetryHint } from '@openclaude/protocol'
import type { OpenClaudeConfig } from '@openclaude/storage'
import { MinimalPrivacyRunner } from './fixtures/minimalPrivacyRunner.js'

const home = await mkdtemp(join(tmpdir(), 'oc-prestart-stop-race-'))
process.env.OPENCLAUDE_HOME = home
Reflect.deleteProperty(process.env, 'OC_RUNTIME_CHANNEL')
Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL')
Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_CONTAINER_TOKEN')

const {
  getSessionsDb,
  insertQueuedTurnDispatch,
  cancelQueuedTurnDispatchExact,
  getTurnDispatchByDispatchId,
  closeSessionsDb,
} = await import('@openclaude/storage')
const { SessionManager } = await import('../sessionManager.js')
const { compactSession } = await import('../sessionLifecycle.js')
const { isSessionAutoCompacting, markSessionCompacting, unmarkSessionCompacting } = await import('../sessionCheckpointStore.js')
const { CcbAdapter } = await import('../engine/ccbAdapter.js')
const { setV3MasterSinkSingleton } = await import('../v3MasterSink.js')
const { handleTurnCancelIfQueued } = await import('../channelHandlers.js')
const { channelDispatch, resolveInboxTerminalAck, runDurableDispatchAdmission, isTurnDispatchLive } = await import('../turnDispatchInbox.js')
const { SafeUniversalOverflowRetryError } = await import('../sessionAutoCompact.js')
import type { AgentSession } from '../sessionManager.js'
import type { SessionLifecycleHost } from '../sessionLifecycle.js'
import type { SessionStreamEvent } from '../engine/engineEvents.js'
import type { SubprocessRunner } from '../subprocessRunner.js'
import type { V3MasterSink, V3MasterSinkPayload } from '../v3MasterSink.js'

after(async () => {
  setV3MasterSinkSingleton(null)
  await closeSessionsDb()
  await rm(home, { recursive: true, force: true })
})

class FakeRunner extends MinimalPrivacyRunner {
  isRunning = true
  sessionId: string | null = 'ccb-sess-1'
  effortLevel: string | undefined = undefined
  model: string | undefined = 'deepseek-v4-flash'
  lastActivityAt = Date.now()
  submittedInputs: unknown[] = []
  private readonly onSubmit: (r: FakeRunner) => void

  constructor(onSubmit: (r: FakeRunner) => void = () => {}) {
    super()
    this.onSubmit = onSubmit
  }
  setEffortLevel(e: string | undefined): void { this.effortLevel = e }
  setModel(m: string | undefined): void { this.model = m }
  setTraceId(_t: string | undefined): void {}
  setConsultTurn(_b: unknown): void {}
  setGoalState(_g: unknown): Promise<void> { return Promise.resolve() }
  interrupt(): boolean { return false }
  async shutdown(): Promise<void> { this.isRunning = false }
  clearSessionId(): void {}
  async waitForOutputDrain(): Promise<void> {}
  async submit(input?: unknown): Promise<void> {
    this.recordBuiltPromptPrivacy()
    this.isRunning = true
    this.submittedInputs.push(input)
    this.onSubmit(this)
  }
  text(text: string): void {
    this.emit('message', {
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
    })
  }
  result(over: Record<string, unknown> = {}): void {
    this.emit('message', {
      type: 'result',
      total_cost_usd: 0,
      usage: {},
      is_error: false,
      ...over,
    })
  }
}

function makeConfig(): OpenClaudeConfig {
  return {
    version: 1,
    gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
    auth: { mode: 'subscription', claudeCodePath: '' },
    sessions: { dbPath: '' },
    defaults: { model: 'deepseek-v4-flash' },
  } as unknown as OpenClaudeConfig
}

function makeSession(runner: FakeRunner, peerId: string): AgentSession {
  const adapter = new CcbAdapter({} as never, runner as unknown as SubprocessRunner)
  return {
    sessionKey: `agent:main:webchat:dm:${peerId}`,
    agentId: 'main',
    channel: 'webchat',
    peerId,
    userId: '4',
    title: 'Prestart Stop Test',
    startedAt: Date.now(),
    runner: adapter,
    ccbSessionId: 'ccb-sess-1',
    lock: Promise.resolve(),
    lastUsedAt: 0,
    totalCostUSD: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheCreationTokens: 0,
    turns: 0,
    _lastCcbCumulativeCost: 0,
    toolUseIdToName: new Map(),
    executionTarget: { kind: 'local' },
    providerTag: 'ccb',
    model: 'deepseek-v4-flash',
  } as unknown as AgentSession
}

function makeAckingSink(mode: 'acked' | 'queued' = 'acked') {
  const payloads: V3MasterSinkPayload[] = []
  const sink = {
    persistOrQueue: async (payload: V3MasterSinkPayload) => {
      payloads.push(payload)
      if (mode === 'queued') {
        return { ok: false as const, queued: true as const, errorClass: 'transient' as const }
      }
      if (payload.dispatchId && payload.attemptNo) {
        await resolveInboxTerminalAck(payload.dispatchId, payload.attemptNo, payload.status)
      }
      return { ok: true as const }
    },
    attemptOnce: async () => {},
  } as unknown as V3MasterSink
  return { sink, payloads }
}

let seq = 0
async function createQueuedDispatch(peerId: string, cmid: string) {
  const id = ++seq
  const dispatchId = `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`
  const ctx = {
    userId: '4',
    sessionId: peerId,
    clientMessageId: cmid,
    dispatchId,
    attemptNo: 1,
  }
  const inserted = await insertQueuedTurnDispatch({ ...ctx, payloadHash: `hash-${id}` })
  assert.equal(inserted.inserted, true)
  return ctx
}

describe('OCV5-934: pre-start & retry-backoff Stop durable convergence', () => {
  for (const outcome of ['continue', 'stop', 'queued-cancel', 'retirement-error', 'replacing'] as const) {
    test(`idle retirement overlaps SQLite reservation without delaying the inbox CAS: ${outcome}`, async () => {
      const captured = makeAckingSink()
      setV3MasterSinkSingleton(captured.sink)
      const peerId = `wsess-idle-retire-${outcome}`
      const cmid = `m-idle-retire-${outcome}`
      const ctx = await createQueuedDispatch(peerId, cmid)
      const sm = new SessionManager(makeConfig())
      const db = await getSessionsDb()
      let drained = false
      const runner = new FakeRunner(r => {
        assert.equal(drained, true, 'no engine dispatch before closing the old process')
        r.text('ok')
        r.result()
      })
      const session = makeSession(runner, peerId)
      ;(sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session)
      const counter = () => db.prepare('SELECT last_reserved_turn FROM session_turn_counters WHERE session_id = ?').get(session.sessionKey)
      let before: unknown
      let during: unknown
      let inbox: string | undefined
      let calls = 0
      const adapter = session.runner
      Object.defineProperty(adapter, 'executionTarget', { value: { kind: 'local' } })
      Object.assign(adapter, {
        async retireIdleForTurn() {
          calls++
          before = counter()
          if (outcome === 'queued-cancel') await cancelQueuedTurnDispatchExact(ctx)
          // The first immediate permits EOF to flush, the second observes
          // committed reservation while the close barrier is still held.
          await new Promise<void>(resolve => setImmediate(() => setImmediate(resolve)))
          during = counter()
          inbox = (await getTurnDispatchByDispatchId(ctx.dispatchId, 1))?.state
          if (outcome === 'stop') sm.interruptClientTurn(session.sessionKey, cmid)
          if (outcome === 'replacing') session._replacing = true
          if (outcome === 'retirement-error') throw new Error('simulated drain failure')
          drained = true
        },
      })
      try {
        await sm.submit(session, 'go', () => {}, undefined, undefined, 'a'.repeat(32), 'b'.repeat(32), undefined, {
          // This CCB-backed fixture exercises the generic reservation hook;
          // real Codex Ultra transition and grant checks live in the adapter suite.
          dispatchContext: ctx, collabAgentPolicy: 'team-mode-prefer-delegate',
          replayLifecycle: { clientMessageId: cmid, onStart() {}, onBeforeRelease() {}, onEnd() {} },
        })
        await sm.awaitPendingPersistence()
        assert.equal(calls, 1)
        assert.equal(before, undefined)
        assert.deepEqual(during, { last_reserved_turn: 1 })
        assert.equal(inbox, outcome === 'queued-cancel' ? 'rejected' : 'running')
        assert.equal(runner.submittedInputs.length, outcome === 'continue' ? 1 : 0)
        const row = await getTurnDispatchByDispatchId(ctx.dispatchId, 1)
        assert.equal(row?.state, outcome === 'queued-cancel' ? 'rejected' : 'terminal')
        assert.equal(captured.payloads.length, outcome === 'queued-cancel' ? 0 : 1)
        if (outcome === 'continue') assert.equal(captured.payloads[0]!.text, 'ok')
        else if (outcome !== 'queued-cancel') {
          assert.equal(captured.payloads[0]!.errorCode, outcome === 'stop' ? 'USER_CANCELLED' : 'SYSTEM_INTERRUPT')
        }
      } finally {
        setV3MasterSinkSingleton(null)
      }
    })
  }

  test('Phase 2 Stop during submit pre-start prep persists USER_CANCELLED tape, closes inbox terminal, and never calls engine', async () => {
    const captured = makeAckingSink('acked')
    setV3MasterSinkSingleton(captured.sink)
    try {
      const peerId = 'wsess-u4-phase2'
      const cmid = 'm-u4-phase2-001'
      const ctx = await createQueuedDispatch(peerId, cmid)
      const sm = new SessionManager(makeConfig())
      const runner = new FakeRunner(() => {
        throw new Error('engine must never be called after pre-start Stop')
      })
      const session = makeSession(runner, peerId)
      ;(sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session)

      // Fire user Stop right after submit() has mounted _externalTurnAbort + _runningClientMessageId
      // (setTraceId runs inside the pre-start prep window before runOneTurnWithRetry).
      let stopApplied = false
      session.runner.setTraceId = () => {
        stopApplied = sm.interruptClientTurn(session.sessionKey, cmid)
      }

      const events: SessionStreamEvent[] = []
      const replayErrors: unknown[] = []
      await sm.submit(session, 'hello user 4', (e) => events.push(e), undefined, undefined, 'a'.repeat(32), 'b'.repeat(32), undefined, {
        dispatchContext: ctx,
        replayLifecycle: {
          clientMessageId: cmid,
          onStart: () => {},
          onBeforeRelease: (err) => { if (err !== undefined) replayErrors.push(err) },
          onEnd: () => {},
        },
      })
      await sm.awaitPendingPersistence()

      assert.equal(stopApplied, true, 'handleStop must acknowledge the active pre-start turn')
      assert.equal(runner.submittedInputs.length, 0, 'model runner must never be invoked')
      assert.deepEqual(replayErrors, [], 'clean USER_CANCELLED must not escape as unhandledTurnError')
      assert.equal(captured.payloads.length, 1, 'exactly one authoritative terminal tape must persist')
      assert.equal(captured.payloads[0]!.status, 'interrupted')
      assert.equal(captured.payloads[0]!.errorCode, 'USER_CANCELLED')
      assert.equal(captured.payloads[0]!.errorDetail, '本轮已由用户停止。')
      assert.equal(captured.payloads[0]!.dispatchId, ctx.dispatchId)
      assert.equal(captured.payloads[0]!.clientMessageId, cmid)
      assert.equal(captured.payloads[0]!.text, '')
      assert.deepEqual(
        events.filter((e) => e.kind === 'error'),
        [{ kind: 'error', error: '本轮已由用户停止。', errorCode: 'user_cancelled' }],
      )

      const row = await getTurnDispatchByDispatchId(ctx.dispatchId, 1)
      assert.equal(row?.state, 'terminal', 'inbox must converge to terminal, never strand in running')
      assert.equal(row?.outcome, 'interrupted')
      assert.equal(session._activeTurnCount, 0)
      assert.equal(session._runningClientMessageId, undefined)
      assert.equal(session._externalTurnAbort, undefined)
      assert.equal(session._currentDispatch, undefined)
      assert.equal((sm as unknown as { _preStartStops: Map<string, unknown> })._preStartStops.size, 0)
    } finally {
      setV3MasterSinkSingleton(null)
    }
  })

  for (const source of ['client', 'master'] as const) {
    test(`OCV5-1623: ${source} stop while waiting for compaction never launches the queued turn`, async () => {
      const captured = makeAckingSink()
      setV3MasterSinkSingleton(captured.sink)
      const peerId = `compact-stop-${source}`
      const cmid = `m-1623-${source}`
      const sm = new SessionManager(makeConfig())
      const runner = new FakeRunner((r) => r.result())
      const session = makeSession(runner, peerId)
      ;(sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session)
      try {
        const ctx = await createQueuedDispatch(peerId, cmid)
        const events: SessionStreamEvent[] = []
        assert.equal(markSessionCompacting(session.sessionKey, 'auto'), true)
        const pending = sm.submit(session, 'approved', (e) => events.push(e), undefined, undefined,
          'a'.repeat(32), 'b'.repeat(32), undefined, {
            dispatchContext: ctx,
            replayLifecycle: { clientMessageId: cmid, onStart() {}, onBeforeRelease() {}, onEnd() {} },
          })
        await new Promise<void>((resolve) => setImmediate(resolve))
        assert.equal(session.currentTurnStatus, 'compacting')
        assert.equal((await getTurnDispatchByDispatchId(ctx.dispatchId, 1))?.state, 'queued')
        if (source === 'master') assert.equal((await cancelQueuedTurnDispatchExact(ctx)).applied, true)
        else sm.fencePreStartStop(peerId, cmid)
        unmarkSessionCompacting(session.sessionKey)
        await pending
        await sm.awaitPendingPersistence()
        assert.equal(runner.submittedInputs.length, 0)
        const row = await getTurnDispatchByDispatchId(ctx.dispatchId, 1)
        assert.equal(row?.state, source === 'master' ? 'rejected' : 'terminal')
        assert.equal(row?.outcome, source === 'master' ? 'not_accepted' : 'interrupted')
        assert.deepEqual(captured.payloads.map((p) => p.errorCode), source === 'master' ? [] : ['USER_CANCELLED'])
        assert.deepEqual(events.filter((e) => e.kind === 'turn_status').map((e) => e.status), ['compacting', null])
      } finally {
        unmarkSessionCompacting(session.sessionKey)
        setV3MasterSinkSingleton(null)
      }
    })
  }

  for (const source of ['pre-fenced', 'client', 'master', 'pre-rejected'] as const) {
    test(`OCV5-1573: ${source} settles without releasing the previous compactor's locks`, async () => {
      const captured = makeAckingSink()
      setV3MasterSinkSingleton(captured.sink)
      const peerId = `compact-held-${source}`
      const cmid = `m-1573-${source}`
      const sm = new SessionManager(makeConfig())
      const runner = new FakeRunner((r) => r.result())
      const session = makeSession(runner, peerId)
      ;(sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session)
      const ctx = { uid: '4', sessionId: peerId, clientMessageId: cmid, dispatchId: `d-1573-${source}`,
        attemptNo: 1, billingRequestId: 'b', payloadHash: 'h' }
      const dispatch = { userId: ctx.uid, sessionId: peerId, clientMessageId: cmid, dispatchId: ctx.dispatchId, attemptNo: 1 }
      const cancel = async (attemptNo: number) => {
        let status = 0
        await handleTurnCancelIfQueued.call({
          channelDispatch,
          readBody: async () => JSON.stringify({ ...dispatch, attemptNo }),
          sendJson: (_res: unknown, code: number) => { status = code },
        } as never, {} as never, {} as never)
        return status
      }
      const events: SessionStreamEvent[] = []
      let ready!: () => void
      const progress = new Promise<void>((resolve) => { ready = resolve })
      const ownerAbort = session._externalTurnAbort = new AbortController()
      session._turnInternalCompact = true
      session._currentTurnKey = 'owner'
      let release!: () => void
      const ownerLock = session.lock = new Promise<void>((resolve) => { release = resolve })
      let submits = 0
      const deliver = () => runDurableDispatchAdmission({
        ctx, sendReceipt() {},
        dispatch: async () => {
          submits++
          if (source === 'pre-rejected') assert.equal(await cancel(1), 200)
          await sm.submit(session, 'approved', (e) => {
            events.push(e)
            if (e.kind === 'turn_status' && e.status === 'compacting') ready()
          }, undefined, undefined, 'a'.repeat(32), 'b'.repeat(32), {
            dispatchContext: dispatch, _autoCompactWaitTimeoutMs: 1_500,
            replayLifecycle: { clientMessageId: cmid, onStart() {}, onBeforeRelease() {}, onEnd() {} },
          })
        },
      })
      let guard!: ReturnType<typeof setTimeout>
      const timeout = new Promise<never>((_, reject) => {
        guard = setTimeout(() => reject(new Error('Stop blocked on compactor')), 1_000)
      })
      try {
        assert.equal(markSessionCompacting(session.sessionKey, 'auto'), true)
        if (source === 'pre-fenced') sm.fencePreStartStop(peerId, cmid)
        const pending = deliver()
        if (source === 'client' || source === 'master') {
          await Promise.race([progress, pending, timeout])
          sm.fencePreStartStop(peerId, 'another-message')
          sm.fencePreStartStop('another-peer', cmid)
          new SessionManager(makeConfig()).fencePreStartStop(peerId, cmid)
          assert.equal(await cancel(2), 409)
          assert.equal(await deliver(), 'duplicate')
          assert.equal(isTurnDispatchLive(ctx.dispatchId, 1), true)
          assert.equal((await getTurnDispatchByDispatchId(ctx.dispatchId, 1))?.state, 'queued')
          assert.equal(session.currentTurnStatus, 'compacting')
          if (source === 'client') sm.fencePreStartStop(peerId, cmid)
          else assert.equal(await cancel(1), 200)
        }
        assert.equal(await Promise.race([pending, timeout]), 'executed')
        await sm.awaitPendingPersistence()
        const master = source === 'master' || source === 'pre-rejected'
        const row = await getTurnDispatchByDispatchId(ctx.dispatchId, 1)
        assert.equal(row?.state, master ? 'rejected' : 'terminal')
        assert.equal(row?.outcome, master ? 'not_accepted' : 'interrupted')
        assert.deepEqual(captured.payloads.map((p) => [p.dispatchId, p.status, p.errorCode]),
          master ? [] : [[ctx.dispatchId, 'interrupted', 'USER_CANCELLED']])
        assert.deepEqual(events.filter((e) => e.kind === 'error').map((e) => e.errorCode), master ? [] : ['user_cancelled'])
        assert.equal(sm.consumePreStartStop(peerId, cmid), false)
        assert.equal(isTurnDispatchLive(ctx.dispatchId, 1), false)
        assert.equal(session._idleWaiters?.size ?? 0, 0)
        assert.equal(session.lock, ownerLock)
        assert.equal(session._currentTurnKey, 'owner')
        assert.equal(session._externalTurnAbort, ownerAbort)
        assert.equal(ownerAbort.signal.aborted, false)
        assert.equal(isSessionAutoCompacting(session.sessionKey), true)
        assert.equal(await deliver(), 'duplicate')
        assert.equal(submits, 1)
        assert.deepEqual(runner.submittedInputs, [])
      } finally {
        clearTimeout(guard)
        unmarkSessionCompacting(session.sessionKey)
        release()
        setV3MasterSinkSingleton(null)
      }
    })
  }

  for (const source of ['lease', 'interactive', 'stop'] as const) {
    test(`OCV5-1697: durable ${source} survives the short wait for non-cancellable native compaction`, async () => {
      const peerId = `compact-late-${source}`
      const cmid = source === 'lease' ? 'lsc-1234567890abcdef12345678' : `m-1697-${source}`
      const text = source === 'lease' ? '发布已上线，请复验' : '继续上一个问题'
      const ctx = { uid: '4', sessionId: peerId, clientMessageId: cmid, dispatchId: `d-1697-${source}`,
        attemptNo: 1, billingRequestId: 'a'.repeat(32), payloadHash: 'h' }
      const sm = new SessionManager(makeConfig())
      const runner = new FakeRunner((r) => setImmediate(() => {
        r.text('已完成')
        r.result({ usage: { input_tokens: 10, output_tokens: 5 } })
      }))
      const session = makeSession(runner, peerId)
      sm.sessions.set(session.sessionKey, session)
      // Exercise the real RPC handoff mutex, not an internal slash turn or a
      // synthetic cancel hook: the old timeout could not preempt this owner.
      let release!: () => void
      const summary = new Promise<void>((resolve) => { release = resolve })
      Object.assign(session.runner, {
        capabilities: { ...session.runner.capabilities, nativeCompactMode: 'rpc_handoff' },
        compactForHandoff: async () => { await summary; return { summaryText: 'native handoff' } },
      })
      const compact = compactSession.call(sm as unknown as SessionLifecycleHost, session, { mode: 'auto' })
      const ownerLock = session.lock
      const captured = makeAckingSink()
      setV3MasterSinkSingleton(captured.sink)
      let ready!: () => void
      const waiting = new Promise<void>((resolve) => { ready = resolve })
      const events: SessionStreamEvent[] = []
      const deliver = () => runDurableDispatchAdmission({
        ctx, sendReceipt(row) { assert.equal(row?.dispatchId, ctx.dispatchId) },
        dispatch: () => sm.submit(session, text, (e) => {
          events.push(e)
          if (e.kind === 'turn_status' && e.status === 'compacting') ready()
        }, undefined, undefined, ctx.billingRequestId, 'b'.repeat(32), {
          dispatchContext: { userId: ctx.uid, sessionId: peerId, clientMessageId: cmid, dispatchId: ctx.dispatchId, attemptNo: 1 },
          _autoCompactWaitTimeoutMs: 20,
          replayLifecycle: { clientMessageId: cmid, onStart() {}, onBeforeRelease() {}, onEnd() {} },
        }),
      })
      let guard!: ReturnType<typeof setTimeout>
      const deadline = new Promise<never>((_, reject) => {
        guard = setTimeout(() => reject(new Error('durable turn did not settle')), 5_000)
      })
      try {
        const pending = deliver()
        await Promise.race([waiting, pending, deadline])
        await Promise.race([pending, new Promise<void>((resolve) => setTimeout(resolve, 80))])
        assert.equal(session.lock, ownerLock)
        assert.equal(isSessionAutoCompacting(session.sessionKey), true)
        assert.equal(isTurnDispatchLive(ctx.dispatchId, 1), true)
        assert.equal((await getTurnDispatchByDispatchId(ctx.dispatchId, 1))?.state, 'queued')
        assert.equal(await deliver(), 'duplicate')
        assert.equal(runner.submittedInputs.length, 0)
        assert.equal(captured.payloads.length, 0)
        if (source === 'stop') sm.fencePreStartStop(peerId, cmid)
        else release()
        assert.equal(await Promise.race([pending, deadline]), 'executed')
        await sm.awaitPendingPersistence()
        if (source === 'stop') assert.equal(isSessionAutoCompacting(session.sessionKey), true)
        release()
        assert.equal((await compact).strategy, 'native_summary')
        assert.equal(await deliver(), 'duplicate')
        assert.equal(isTurnDispatchLive(ctx.dispatchId, 1), false)
        const row = await getTurnDispatchByDispatchId(ctx.dispatchId, 1)
        assert.equal(row?.state, 'terminal')
        assert.equal(row?.outcome, source === 'stop' ? 'interrupted' : 'completed')
        assert.equal(runner.submittedInputs.length, source === 'stop' ? 0 : 1)
        if (source !== 'stop') assert.ok(String(runner.submittedInputs[0]).includes(text))
        assert.deepEqual(captured.payloads.map((p) => [p.dispatchId, p.clientMessageId, p.status]),
          [[ctx.dispatchId, cmid, row?.outcome]])
        assert.deepEqual(events.filter((e) => e.kind === 'error').map((e) => e.errorCode),
          source === 'stop' ? ['user_cancelled'] : [])
        assert.equal(session._idleWaiters?.size ?? 0, 0)
      } finally {
        clearTimeout(guard)
        release()
        await compact
        setV3MasterSinkSingleton(null)
      }
    })
  }

  test('Phase 1 pre-start Stop fence armed before submit() skips engine and persists USER_CANCELLED tape', async () => {
    const captured = makeAckingSink('acked')
    setV3MasterSinkSingleton(captured.sink)
    try {
      const peerId = 'wsess-u4-phase1'
      const cmid = 'm-u4-phase1-001'
      const ctx = await createQueuedDispatch(peerId, cmid)
      const sm = new SessionManager(makeConfig())
      const runner = new FakeRunner(() => {
        throw new Error('engine must never be called when Phase 1 preStartStop is armed')
      })
      const session = makeSession(runner, peerId)
      ;(sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session)

      sm.fencePreStartStop(peerId, cmid)
      const events: SessionStreamEvent[] = []
      await sm.submit(session, 'stopped before lock', (e) => events.push(e), undefined, undefined, 'a'.repeat(32), 'b'.repeat(32), undefined, {
        dispatchContext: ctx,
        replayLifecycle: {
          clientMessageId: cmid,
          onStart: () => {},
          onBeforeRelease: () => {},
          onEnd: () => {},
        },
      })
      await sm.awaitPendingPersistence()

      assert.equal(runner.submittedInputs.length, 0)
      assert.equal(captured.payloads.length, 1)
      assert.equal(captured.payloads[0]!.status, 'interrupted')
      assert.equal(captured.payloads[0]!.errorCode, 'USER_CANCELLED')
      assert.equal(captured.payloads[0]!.dispatchId, ctx.dispatchId)
      assert.deepEqual(
        events.filter((e) => e.kind === 'error'),
        [{ kind: 'error', error: '本轮已由用户停止。', errorCode: 'user_cancelled' }],
      )
      const row = await getTurnDispatchByDispatchId(ctx.dispatchId, 1)
      assert.equal(row?.state, 'terminal')
      assert.equal(row?.outcome, 'interrupted')
      assert.equal((sm as unknown as { _preStartStops: Map<string, unknown> })._preStartStops.size, 0)
    } finally {
      setV3MasterSinkSingleton(null)
    }
  })

  test('Stop during retry backoff on webchat persists accumulated partial output as USER_CANCELLED and closes inbox', async () => {
    const captured = makeAckingSink('acked')
    setV3MasterSinkSingleton(captured.sink)
    try {
      const peerId = 'wsess-u4-retry-stop'
      const cmid = 'm-u4-retry-001'
      const ctx = await createQueuedDispatch(peerId, cmid)
      const sm = new SessionManager(makeConfig())
      ;(sm as unknown as { _transientRetryDelayMs: () => number })._transientRetryDelayMs = () => 60_000
      let submits = 0
      const runner = new FakeRunner((r) => {
        submits += 1
        setImmediate(() => {
          r.text('先查到一半的结论')
          r.result({
            is_error: true,
            subtype: 'error_during_execution',
            result: `API Error: 429 ${encodeUpstreamRetryHint(Date.now() + 60_000)}`,
            api_error_status: 429,
          })
        })
      })
      const session = makeSession(runner, peerId)
      ;(sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session)

      let retryingResolve!: () => void
      const retrying = new Promise<void>((resolve) => { retryingResolve = resolve })
      const events: SessionStreamEvent[] = []
      const done = sm.submit(
        session,
        'retry then stop',
        (e) => {
          events.push(e)
          if (e.kind === 'turn_status' && typeof e.status === 'object' && e.status?.status === 'retrying') {
            retryingResolve()
          }
        },
        undefined,
        undefined,
        'a'.repeat(32),
        'b'.repeat(32),
        undefined,
        {
          dispatchContext: ctx,
          replayLifecycle: {
            clientMessageId: cmid,
            onStart: () => {},
            onBeforeRelease: () => {},
            onEnd: () => {},
          },
        },
      )

      await retrying
      assert.equal(sm.interruptClientTurn(session.sessionKey, cmid), true)
      await done
      await sm.awaitPendingPersistence()

      assert.equal(submits, 1, 'must not launch retry attempt after Stop')
      assert.equal(captured.payloads.length, 1)
      assert.equal(captured.payloads[0]!.status, 'interrupted')
      assert.equal(captured.payloads[0]!.errorCode, 'USER_CANCELLED')
      assert.equal(captured.payloads[0]!.text, '先查到一半的结论', 'partial output from attempt 0 must be preserved')
      assert.equal(captured.payloads[0]!.dispatchId, ctx.dispatchId)
      assert.deepEqual(
        events.filter((e) => e.kind === 'error'),
        [{ kind: 'error', error: '本轮已由用户停止。', errorCode: 'user_cancelled' }],
      )
      const row = await getTurnDispatchByDispatchId(ctx.dispatchId, 1)
      assert.equal(row?.state, 'terminal')
      assert.equal(row?.outcome, 'interrupted')
      assert.equal((sm as unknown as { _preStartStops: Map<string, unknown> })._preStartStops.size, 0)
    } finally {
      setV3MasterSinkSingleton(null)
    }
  })

  test('Master queued-cancel (OCV5-121) + pre-start Stop race writes zero tapes and preserves rejected tombstone', async () => {
    const captured = makeAckingSink('acked')
    setV3MasterSinkSingleton(captured.sink)
    try {
      const peerId = 'wsess-u4-queued-cancel'
      const cmid = 'm-u4-qcancel-001'
      const ctx = await createQueuedDispatch(peerId, cmid)
      const sm = new SessionManager(makeConfig())
      const runner = new FakeRunner(() => {
        throw new Error('must not submit')
      })
      const session = makeSession(runner, peerId)
      ;(sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session)

      // Master cancels queued dispatch AND user Stop fires during pre-start prep.
      const originalRun = (sm as unknown as { runOneTurnWithRetry: (...a: unknown[]) => Promise<void> }).runOneTurnWithRetry.bind(sm)
      ;(sm as unknown as { runOneTurnWithRetry: (...a: unknown[]) => Promise<void> }).runOneTurnWithRetry = async (...args: unknown[]) => {
        assert.equal((await cancelQueuedTurnDispatchExact(ctx)).applied, true)
        sm.interruptClientTurn(session.sessionKey, cmid)
        return originalRun(...args)
      }

      const events: SessionStreamEvent[] = []
      await sm.submit(session, 'cancelled by master', (e) => events.push(e), undefined, undefined, 'a'.repeat(32), undefined, undefined, {
        dispatchContext: ctx,
        replayLifecycle: {
          clientMessageId: cmid,
          onStart: () => {},
          onBeforeRelease: () => {},
          onEnd: () => {},
        },
      })
      await sm.awaitPendingPersistence()

      assert.equal(captured.payloads.length, 0, 'rejected tombstone must never coexist with a terminal tape')
      assert.equal(runner.submittedInputs.length, 0)
      assert.deepEqual(events.filter((e) => e.kind === 'error'), [])
      const row = await getTurnDispatchByDispatchId(ctx.dispatchId, 1)
      assert.equal(row?.state, 'rejected')
      assert.equal(row?.outcome, 'not_accepted')
    } finally {
      setV3MasterSinkSingleton(null)
    }
  })

  test('System interrupt during pre-start prep persists SYSTEM_INTERRUPT (not USER_CANCELLED)', async () => {
    const captured = makeAckingSink('acked')
    setV3MasterSinkSingleton(captured.sink)
    try {
      const peerId = 'wsess-u4-sys-int'
      const cmid = 'm-u4-sys-001'
      const ctx = await createQueuedDispatch(peerId, cmid)
      const sm = new SessionManager(makeConfig())
      const runner = new FakeRunner(() => {
        throw new Error('must not submit')
      })
      const session = makeSession(runner, peerId)
      ;(sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session)

      session.runner.setTraceId = () => {
        sm.interrupt(session.sessionKey, 'system')
      }

      const events: SessionStreamEvent[] = []
      await sm.submit(session, 'system interrupted', (e) => events.push(e), undefined, undefined, 'a'.repeat(32), undefined, undefined, {
        dispatchContext: ctx,
        replayLifecycle: {
          clientMessageId: cmid,
          onStart: () => {},
          onBeforeRelease: () => {},
          onEnd: () => {},
        },
      })
      await sm.awaitPendingPersistence()

      assert.equal(captured.payloads.length, 1)
      assert.equal(captured.payloads[0]!.status, 'interrupted')
      assert.equal(captured.payloads[0]!.errorCode, 'SYSTEM_INTERRUPT')
      assert.equal(captured.payloads[0]!.errorDetail, '本轮因系统调度中断。')
      assert.deepEqual(
        events.filter((e) => e.kind === 'error'),
        [{ kind: 'error', error: '本轮因系统调度中断。', errorCode: 'system_interrupt' }],
      )
    } finally {
      setV3MasterSinkSingleton(null)
    }
  })

  test('Commercial sink queued (master transiently unreachable) stages USER_CANCELLED silently without raw AbortError', async () => {
    const captured = makeAckingSink('queued')
    setV3MasterSinkSingleton(captured.sink)
    try {
      const peerId = 'wsess-u4-queued-sink'
      const cmid = 'm-u4-qsink-001'
      const ctx = await createQueuedDispatch(peerId, cmid)
      const sm = new SessionManager(makeConfig())
      const runner = new FakeRunner(() => {
        throw new Error('must not submit')
      })
      const session = makeSession(runner, peerId)
      ;(sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session)

      session.runner.setTraceId = () => {
        sm.interruptClientTurn(session.sessionKey, cmid)
      }

      const events: SessionStreamEvent[] = []
      const replayErrors: unknown[] = []
      await sm.submit(session, 'master unreachable during stop', (e) => events.push(e), undefined, undefined, 'a'.repeat(32), undefined, undefined, {
        dispatchContext: ctx,
        replayLifecycle: {
          clientMessageId: cmid,
          onStart: () => {},
          onBeforeRelease: (err) => { if (err !== undefined) replayErrors.push(err) },
          onEnd: () => {},
        },
      })
      await sm.awaitPendingPersistence()

      assert.equal(captured.payloads.length, 1)
      assert.equal(captured.payloads[0]!.errorCode, 'USER_CANCELLED')
      assert.deepEqual(replayErrors, [])
      assert.deepEqual(
        events.filter((e) => e.kind === 'error'),
        [],
        'commercial v3 queued tape stays silent until master ACKs (no fake live terminal)',
      )
    } finally {
      setV3MasterSinkSingleton(null)
    }
  })

  test('Non-user policy abort after inbox enters running still persists crashed tape instead of stranding inbox', async () => {
    const captured = makeAckingSink('acked')
    setV3MasterSinkSingleton(captured.sink)
    try {
      const peerId = 'wsess-u4-policy-abort'
      const cmid = 'm-u4-policy-001'
      const ctx = await createQueuedDispatch(peerId, cmid)
      const sm = new SessionManager(makeConfig())
      const runner = new FakeRunner(() => {
        throw new Error('must not submit')
      })
      const session = makeSession(runner, peerId)
      ;(sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session)

      session.runner.setTraceId = () => {
        session._externalTurnAbort?.abort(new Error('memory turn policy refresh failed'))
      }

      const events: SessionStreamEvent[] = []
      await sm.submit(session, 'policy refresh fails', (e) => events.push(e), undefined, undefined, 'a'.repeat(32), undefined, undefined, {
        dispatchContext: ctx,
        replayLifecycle: {
          clientMessageId: cmid,
          onStart: () => {},
          onBeforeRelease: () => {},
          onEnd: () => {},
        },
      })
      await sm.awaitPendingPersistence()

      assert.equal(captured.payloads.length, 1)
      assert.equal(captured.payloads[0]!.status, 'crashed')
      assert.equal(captured.payloads[0]!.errorDetail, 'memory turn policy refresh failed')
      assert.notEqual(captured.payloads[0]!.errorCode, 'USER_CANCELLED')
      const row = await getTurnDispatchByDispatchId(ctx.dispatchId, 1)
      assert.equal(row?.state, 'terminal')
      assert.equal(row?.outcome, 'crashed')
    } finally {
      setV3MasterSinkSingleton(null)
    }
  })

  test('R1 P1-1: Stop racing a 429 retryable result submits exactly ONE terminal tape without duplicating text or retrying', async () => {
    const captured = makeAckingSink('acked')
    setV3MasterSinkSingleton(captured.sink)
    try {
      const peerId = 'wsess-u4-stop-vs-429'
      const cmid = 'm-u4-stop429-001'
      const ctx = await createQueuedDispatch(peerId, cmid)
      const sm = new SessionManager(makeConfig())
      let emitPartialDone!: () => void
      const partialEmitted = new Promise<void>((resolve) => { emitPartialDone = resolve })
      const runner = new FakeRunner((r) => {
        setImmediate(() => {
          r.text('部分回答')
          emitPartialDone()
        })
      })
      runner.interrupt = () => {
        // Engine responds to interrupt with a retryable 429 error result
        setImmediate(() => {
          runner.result({
            is_error: true,
            subtype: 'error_during_execution',
            result: `API Error: 429 ${encodeUpstreamRetryHint(Date.now() + 60_000)}`,
            api_error_status: 429,
          })
        })
        return true
      }
      const session = makeSession(runner, peerId)
      ;(sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session)

      const events: SessionStreamEvent[] = []
      const done = sm.submit(session, 'race stop with 429', (e) => events.push(e), undefined, undefined, 'a'.repeat(32), 'b'.repeat(32), undefined, {
        dispatchContext: ctx,
        replayLifecycle: {
          clientMessageId: cmid,
          onStart: () => {},
          onBeforeRelease: () => {},
          onEnd: () => {},
        },
      })

      await partialEmitted
      assert.equal(sm.interruptClientTurn(session.sessionKey, cmid), true)
      await done
      await sm.awaitPendingPersistence()

      assert.equal(runner.submittedInputs.length, 1, 'must never start a retry attempt')
      assert.equal(captured.payloads.length, 1, 'must submit EXACTLY ONE terminal tape for the turnKey')
      assert.equal(captured.payloads[0]!.status, 'crashed', 'real 429 error racing Stop remains single crashed tape, never double-written')
      assert.equal(captured.payloads[0]!.errorCode, 'rate_limited')
      assert.equal(captured.payloads[0]!.text, '部分回答', 'assistant text must appear once, never duplicated')
      const row = await getTurnDispatchByDispatchId(ctx.dispatchId, 1)
      assert.equal(row?.state, 'terminal')
      assert.equal(row?.outcome, 'crashed')
    } finally {
      setV3MasterSinkSingleton(null)
    }
  })

  test('R1 P1-2: zero-submit pre-start Stop rolls back historical-context injection flags so next turn still gets history', async () => {
    const captured = makeAckingSink('acked')
    setV3MasterSinkSingleton(captured.sink)
    try {
      const peerId = 'wsess-u4-history-rollback'
      const cmid1 = 'm-u4-hist-001'
      const cmid2 = 'm-u4-hist-002'
      const ctx1 = await createQueuedDispatch(peerId, cmid1)
      const ctx2 = await createQueuedDispatch(peerId, cmid2)
      const sm = new SessionManager(makeConfig())
      const runner = new FakeRunner((r) => {
        setImmediate(() => {
          r.text('ok')
          r.result({ usage: { input_tokens: 10, output_tokens: 5 } })
        })
      })
      const session = makeSession(runner, peerId)
      session.ccbSessionId = null
      session.runner.clearSessionId()
      ;(runner as unknown as { sessionId: string | null }).sessionId = null
      ;(sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session)

      const historicalMessages = [
        { id: 'u-prev', role: 'user', text: '记住暗语：蓝鲸九号' },
        { id: 'a-prev', role: 'assistant', text: '已记住暗语蓝鲸九号' },
      ]

      // Turn 1: pre-start Stop prevents engine submission.
      sm.fencePreStartStop(peerId, cmid1)
      await sm.submit(session, 'first message cancelled', () => {}, undefined, undefined, 'a'.repeat(32), 'b'.repeat(32), undefined, {
        historicalMessages,
        dispatchContext: ctx1,
        replayLifecycle: { clientMessageId: cmid1, onStart: () => {}, onBeforeRelease: () => {}, onEnd: () => {} },
      })
      await sm.awaitPendingPersistence()
      assert.equal(runner.submittedInputs.length, 0)
      assert.equal(session._historicalContextInjected, undefined, 'zero-submit Stop must roll back _historicalContextInjected')
      assert.equal(session._historicalContextInjectedKey, undefined)

      // Turn 2: same historicalMessages must still be injected into the prompt sent to engine!
      await sm.submit(session, 'next message', () => {}, undefined, undefined, 'c'.repeat(32), 'd'.repeat(32), undefined, {
        historicalMessages,
        dispatchContext: ctx2,
        replayLifecycle: { clientMessageId: cmid2, onStart: () => {}, onBeforeRelease: () => {}, onEnd: () => {} },
      })
      await sm.awaitPendingPersistence()
      assert.equal(runner.submittedInputs.length, 1)
      assert.match(String(runner.submittedInputs[0]), /蓝鲸九号/, 'next turn must still receive injected historical context')
    } finally {
      setV3MasterSinkSingleton(null)
    }
  })

  test('R1 P1-3: Stop during failed overflow auto-compact still persists USER_CANCELLED and closes inbox', async () => {
    const captured = makeAckingSink('acked')
    setV3MasterSinkSingleton(captured.sink)
    try {
      const peerId = 'wsess-u4-overflow-stop'
      const cmid = 'm-u4-ovf-001'
      const ctx = await createQueuedDispatch(peerId, cmid)
      const sm = new SessionManager(makeConfig())
      const runner = new FakeRunner(() => {})
      const session = makeSession(runner, peerId)
      ;(sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session)
      // Throw universal overflow error BEFORE Stop fires so catch(err) enters tryUniversalOverflowAutoCompact;
      // fire Stop on the next macrotask while tryUniversalOverflowAutoCompact is awaiting async history/compaction
      // and then returns null (failed compaction).
      let stopFiredDuringCompact = false
      ;(sm as unknown as { _runOneTurn: (...a: unknown[]) => Promise<void> })._runOneTurn = async () => {
        // Queue after catch(err)'s initial cancellation check enters tryUniversalOverflowAutoCompact,
        // while compactSession is awaiting history lookup before returning null.
        void Promise.resolve().then(() =>
          Promise.resolve().then(() => {
            stopFiredDuringCompact = sm.interruptClientTurn(session.sessionKey, cmid)
          }),
        )
        throw new SafeUniversalOverflowRetryError('prompt_too_long: context length exceeded', true)
      }

      const events: SessionStreamEvent[] = []
      await sm.submit(session, 'overflow then stop', (e) => events.push(e), undefined, undefined, 'a'.repeat(32), 'b'.repeat(32), undefined, {
        dispatchContext: ctx,
        replayLifecycle: { clientMessageId: cmid, onStart: () => {}, onBeforeRelease: () => {}, onEnd: () => {} },
      })
      await sm.awaitPendingPersistence()

      assert.equal(stopFiredDuringCompact, true, 'Stop must fire while overflow recovery is in flight')
      assert.equal(captured.payloads.length, 1)
      assert.equal(captured.payloads[0]!.status, 'interrupted')
      assert.equal(captured.payloads[0]!.errorCode, 'USER_CANCELLED')
      assert.deepEqual(
        events.filter((e) => e.kind === 'error'),
        [{ kind: 'error', error: '本轮已由用户停止。', errorCode: 'user_cancelled' }],
      )
      const row = await getTurnDispatchByDispatchId(ctx.dispatchId, 1)
      assert.equal(row?.state, 'terminal')
      assert.equal(row?.outcome, 'interrupted')
    } finally {
      setV3MasterSinkSingleton(null)
    }
  })

  test('R2 P1: Stop during post-detach runner.shutdown() on retryable context_too_long persists USER_CANCELLED instead of crashed', async () => {
    const captured = makeAckingSink('acked')
    setV3MasterSinkSingleton(captured.sink)
    try {
      const peerId = 'wsess-u4-r2-ctx-shutdown'
      const cmid = 'm-u4-r2ctx-001'
      const ctx = await createQueuedDispatch(peerId, cmid)
      const sm = new SessionManager(makeConfig())
      const runner = new FakeRunner((r) => {
        setImmediate(() => {
          r.text('Prompt is too long')
          r.result({
            is_error: true,
            subtype: 'error_during_execution',
            result: 'Prompt is too long',
            errors: ['Prompt is too long'],
          })
        })
      })
      const session = makeSession(runner, peerId)
      ;(sm as unknown as { sessions: Map<string, AgentSession> }).sessions.set(session.sessionKey, session)

      let stopInShutdown = false
      runner.shutdown = async () => {
        runner.isRunning = false
        // _persistActiveTurn is already detached here; interruptClientTurn aborts logicalTurnAbort and returns true.
        stopInShutdown = sm.interruptClientTurn(session.sessionKey, cmid)
      }

      const events: SessionStreamEvent[] = []
      await sm.submit(session, 'long prompt', (e) => events.push(e), undefined, undefined, 'a'.repeat(32), 'b'.repeat(32), undefined, {
        historicalMessages: [
          { id: 'u-1', role: 'user', text: 'earlier context '.repeat(20) },
          { id: 'a-1', role: 'assistant', text: 'earlier answer '.repeat(20) },
        ],
        dispatchContext: ctx,
        replayLifecycle: { clientMessageId: cmid, onStart: () => {}, onBeforeRelease: () => {}, onEnd: () => {} },
      })
      await sm.awaitPendingPersistence()

      assert.equal(stopInShutdown, true, 'Stop during post-detach shutdown must be accepted')
      assert.equal(runner.submittedInputs.length, 1, 'must not start retry attempt after Stop')
      assert.equal(captured.payloads.length, 1, 'must submit exactly ONE tape')
      assert.equal(captured.payloads[0]!.status, 'interrupted')
      assert.equal(captured.payloads[0]!.errorCode, 'USER_CANCELLED')
      assert.deepEqual(
        events.filter((e) => e.kind === 'error'),
        [{ kind: 'error', error: '本轮已由用户停止。', errorCode: 'user_cancelled' }],
      )
      const row = await getTurnDispatchByDispatchId(ctx.dispatchId, 1)
      assert.equal(row?.state, 'terminal')
      assert.equal(row?.outcome, 'interrupted')
    } finally {
      setV3MasterSinkSingleton(null)
    }
  })
})

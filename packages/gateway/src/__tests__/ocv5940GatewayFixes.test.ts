/**
 * OCV5-940 gateway regression suite:
 *   1. Bug 2: Fresh/cross-engine CCB session never runs native `/compact` (falls back to
 *      `checkpoint_reset`), and `_internalCompact` never persists user-visible turn tapes
 *      or `EMPTY_COMPLETED_TURN_NOTICE`.
 *   2. Bug 3: Disconnected CCB `AskUserQuestion` upgrades after grace window to a durable
 *      `ask-user:<32 hex>` detached card via `V3MasterSink` and unblocks CCB with `deny`,
 *      while reconnected clients and `ExitPlanMode` remain online/blocking.
 *   3. Bug 5: Non-retryable fenced lease rejections (`TURN_NOT_ACTIVE` / `TURN_FINALIZED` /
 *      `TURN_KEY_MISMATCH`) immediately `interrupt()` and force `shutdown()` after grace if
 *      still wedged, without harming cooperative finishes or successor turns.
 *
 * Run: npx tsx --test --test-force-exit packages/gateway/src/__tests__/ocv5940GatewayFixes.test.ts
 */
import * as assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it, type TestContext } from 'node:test'
import { AUTHORITY_TURN_MAX_LIFETIME_MS } from '@openclaude/protocol'
import {
  DETACHED_ASK_USER_TTL_MS,
  buildDetachedAskUserPersistMessage,
  isDetachedAskUserPending,
} from '../detachedAskUser.js'
import {
  __setDisconnectedAskUserDetachMsForTests,
  deriveDetachedAskUserRequestId,
  hasActivePeerClients,
  scheduleDisconnectedAskUserDetach,
} from '../askUserDisconnectedDetach.js'
import { EMPTY_COMPLETED_TURN_NOTICE } from '../emptyCompletedTurn.js'
import { CcbAdapter } from '../engine/ccbAdapter.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import { RenewTurnLeaseError } from '../masterTurnLease.js'
import { Gateway } from '../server.js'
import {
  clearSessionAutoCompactState,
  maybeAutoCompactBeforeTurn,
  recordSessionContextWatermark,
} from '../sessionAutoCompact.js'
import { clearPendingCheckpoint, peekPendingCheckpoint } from '../sessionCheckpointStore.js'
import { type SessionLifecycleHost, compactSession } from '../sessionLifecycle.js'
import type { AgentSession } from '../sessionManager.js'
import { residentTurnServices } from '../residentTurnServices.js'
import { type TurnRunnerHost, _runOneTurn } from '../sessionTurnRunner.js'
import type { SubprocessRunner } from '../subprocessRunner.js'
import {
  type PersistOutcome,
  type V3MasterSink,
  type V3MasterSinkPayload,
  setV3MasterSinkSingleton,
} from '../v3MasterSink.js'

const tempDirs: string[] = []
const cleanupSessionKeys: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function advanceGrace(t: TestContext, ms: number) {
  t.mock.timers.tick(ms)
  // Timer callbacks start promise-backed persistence/renewal. Drain that turn before asserting.
  await new Promise<void>((done) => setImmediate(done))
}

function makeTotals() {
  return { totalCostUSD: 0, turns: 0, _lastCcbCumulativeCost: 0 }
}

afterEach(() => {
  __setDisconnectedAskUserDetachMsForTests(null)
  setV3MasterSinkSingleton(null)
  while (cleanupSessionKeys.length > 0) {
    const key = cleanupSessionKeys.pop()!
    clearSessionAutoCompactState(key)
    clearPendingCheckpoint(key)
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

class FakeCcbSubprocess extends EventEmitter {
  sessionId: string | null = null
  isRunning = true
  lastActivityAt = Date.now()
  model: string | undefined = 'deepseek-v4-flash'
  interrupts = 0
  shutdowns = 0
  submitted: Array<{ input: unknown; requestId?: string }> = []
  updatedLeases: string[] = []

  setConsultTurn(): void {}
  setReadOnly(): void {}
  pinBoxNativeHarness(): 'ccb' {
    return 'ccb'
  }
  clearSessionId(): void {
    this.sessionId = null
  }
  setResumeSessionId(id: string): void {
    this.sessionId = id
  }
  interrupt(): boolean {
    this.interrupts += 1
    return true
  }
  async shutdown(): Promise<void> {
    this.shutdowns += 1
    this.isRunning = false
  }
  async waitForOutputDrain(): Promise<void> {}
  async updateTurnLease(lease: string): Promise<void> {
    this.updatedLeases.push(lease)
  }
  async submit(input: unknown, requestId?: string): Promise<void> {
    this.submitted.push({ input, requestId })
  }
  sendPermissionResponse(): boolean {
    return true
  }
  emitResult(overrides: Record<string, unknown> = {}): void {
    this.emit('message', {
      type: 'result',
      total_cost_usd: 0,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      stop_reason: 'end_turn',
      num_turns: 1,
      is_error: false,
      ...overrides,
    })
  }
}

function mockSink(
  persistOrQueue: (payload: V3MasterSinkPayload) => Promise<PersistOutcome>,
): V3MasterSink {
  return {
    persistOrQueue,
    attemptOnce: async () => {},
  }
}

describe('OCV5-940 Bug 2 — empty cross-engine CCB compaction & _internalCompact isolation', () => {
  it('skips native /compact on fresh cross-engine CcbAdapter and falls back to checkpoint_reset', async () => {
    const ckptDir = makeTempDir('ocv5-940-ckpt-')
    const key = `agent:main:webchat:dm:cross-eng-${Date.now()}`
    cleanupSessionKeys.push(key)

    const sub = new FakeCcbSubprocess()
    const adapter = new CcbAdapter({} as EngineCreateOpts, sub as unknown as SubprocessRunner)
    assert.equal(adapter.hasNativeConversationHistory, false)

    // Even if preheat spawns CCB and emits an empty session_id before any user turn,
    // hasNativeConversationHistory MUST remain false because 0 messages exist in CCB.
    sub.sessionId = 'preheated-empty-ccb-id'
    const session = {
      sessionKey: key,
      agentId: 'main',
      channel: 'webchat',
      peerId: 'webmx01t0vlaqnqkp',
      userId: 'c:4',
      providerTag: 'ccb',
      model: 'deepseek-v4-flash',
      runner: adapter,
      ccbSessionId: 'preheated-empty-ccb-id',
      totalInputTokens: 0,
      totalOutputTokens: 0,
      turns: 0,
      lock: Promise.resolve(),
      toolUseIdToName: new Map(),
      _activeTurnCount: 0,
      _activeClientTurnCount: 1,
      _idleInternalTurns: 0,
    } as unknown as AgentSession

    let nativeSlashSubmits = 0
    const host = {
      sessions: new Map([[key, session]]),
      _resumeMap: new Map([[key, 'antigravity-conv-old']]),
      _resumeMapTimestamps: new Map(),
      _resumeMapProvider: new Map([[key, 'antigravity']]),
      _resumeMapLastCost: new Map(),
      _resumeMapCostImprecise: new Map(),
      _resumeMapHistory: new Map(),
      _saveResumeMap: () => {},
      submit: async () => {
        nativeSlashSubmits += 1
      },
    } as unknown as SessionLifecycleHost

    // Prior Antigravity turns pushed the session context watermark above threshold
    recordSessionContextWatermark(key, {
      engine: 'antigravity',
      usedTokens: 185_000,
      windowTokens: 200_000,
      nowMs: Date.now(),
    })

    const history = [
      { role: 'user', text: '我们在做 LexiBlade 英语学习网站的推广准备。' },
      { role: 'assistant', text: '已分析网站结构与卖点，准备宣传方案。' },
      { role: 'tool', toolName: 'Bash', output: 'HTML_SNAPSHOT_'.repeat(1500) },
      { role: 'user', text: '继续补充功能亮点整理。' },
      { role: 'assistant', text: '亮点整理完成。' },
    ]

    const events: unknown[] = []
    const autoOutcome = await maybeAutoCompactBeforeTurn(
      host,
      session,
      '要宣传这个网站，请制作文案和介绍图片，将内容通过微博插件发布到微博上。',
      (e) => events.push(e),
      {
        allowSingleSelfClientTurn: true,
        historicalMessages: history,
        checkpointDir: ckptDir,
      },
    )

    assert.equal(nativeSlashSubmits, 0, 'fresh CcbAdapter must NEVER run native /compact')
    assert.equal(autoOutcome.compacted, true)
    assert.equal(autoOutcome.strategy, 'checkpoint_reset')
    const saved = peekPendingCheckpoint(key, ckptDir)
    assert.ok(saved, 'must persist rolling checkpoint for the first CCB turn')
    assert.match(saved!.summary, /LexiBlade/)
    clearPendingCheckpoint(key, ckptDir)

    // Once a real user turn is submitted to CcbAdapter, hasNativeConversationHistory flips true,
    // so subsequent compactions on the warm CCB conversation use native /compact.
    const realTurn = adapter.submitTurn({
      input: 'first real ccb user message',
      onEvent: () => {},
      sessionTotals: makeTotals(),
      toolUseIdToName: new Map(),
    })
    await realTurn.submitted
    sub.emitResult({
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    })
    await realTurn.summary
    assert.equal(adapter.hasNativeConversationHistory, true)

    const warmHost = {
      ...host,
      submit: async (s: AgentSession, prompt: unknown, onEv: (e: any) => void) => {
        nativeSlashSubmits += 1
        assert.match(String(prompt), /^\/compact\b/)
        s._lastNativeCompactionSummary = 'Compacted warm CCB session.'
        onEv({
          kind: 'context_compacted',
          compaction: { engine: 'ccb', scope: 'native_context', strategy: 'native_summary' },
        })
      },
    } as unknown as SessionLifecycleHost
    session._activeClientTurnCount = 0
    const warmCompact = await compactSession.call(warmHost, session)
    assert.equal(warmCompact.ok, true)
    assert.equal(warmCompact.strategy, 'native_summary')
    assert.equal(nativeSlashSubmits, 1)
  })

  it('never persists turn tapes or EMPTY_COMPLETED_TURN_NOTICE when _turnInternalCompact is true', async () => {
    const capturedPayloads: V3MasterSinkPayload[] = []
    setV3MasterSinkSingleton(
      mockSink(async (payload) => {
        capturedPayloads.push(payload)
        return { ok: true }
      }),
    )

    const sub = new FakeCcbSubprocess()
    const adapter = new CcbAdapter(
      { resumeSessionId: 'ccb-existing-1' } as EngineCreateOpts,
      sub as unknown as SubprocessRunner,
    )
    const key = `agent:main:webchat:dm:internal-compact-${Date.now()}`
    cleanupSessionKeys.push(key)

    const session = {
      sessionKey: key,
      agentId: 'main',
      channel: 'webchat',
      peerId: 'webmx01t0vlaqnqkp',
      userId: 'c:4',
      providerTag: 'ccb',
      model: 'deepseek-v4-flash',
      runner: adapter,
      ccbSessionId: 'ccb-existing-1',
      totalCostUSD: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheCreationTokens: 0,
      turns: 17,
      _lastCcbCumulativeCost: 0,
      currentUserText: '原始用户消息',
      currentAssistantBuf: '上一轮正常回复',
      _turnInternalCompact: true,
      lock: Promise.resolve(),
      toolUseIdToName: new Map(),
    } as unknown as AgentSession

    const turnRunnerHost = {
      _saveResumeMap: () => {},
      _trackPersistence: () => {},
      _dispatchPostTerminalRuntimeEvent: () => {},
      _markResumeRejectedFromError: () => [],
      _forgetResumeEntry: () => {},
      _settleDrainedOwnerGroups: () => {},
      _takePreStartStop: () => false,
      _awaitBoundedOutputDrain: async () => {},
      _terminalRequestGraceMs: 50,
      drainPendingAgentGroups: () => [],
      getByKey: () => session,
      interrupt: () => false,
      shouldClassifyExitAsServiceRestart: () => false,
      _turnServices: residentTurnServices,
    } as unknown as TurnRunnerHost

    // Simulate CCB returning 0-token empty result for `/compact` (exact `t18` shape from prod)
    const origSubmit = sub.submit.bind(sub)
    sub.submit = async (input: unknown, requestId?: string) => {
      await origSubmit(input, requestId)
      queueMicrotask(() => {
        sub.emitResult({
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        })
      })
    }

    const events: any[] = []
    await _runOneTurn.call(
      turnRunnerHost,
      session,
      '/compact preserve the user goal',
      (e) => events.push(e),
      undefined,
      undefined,
      undefined,
      'srv-webmx01t0vlaqnqkp-main-t18',
      'srv-webmx01t0vlaqnqkp-main-t18-thinking',
      (id) => `srv-webmx01t0vlaqnqkp-main-t18-tool-${id}`,
      'turnkey-internal-compact',
    )

    assert.equal(capturedPayloads.length, 0, '_internalCompact must NEVER write to V3MasterSink')
    assert.notEqual(
      session.currentAssistantBuf,
      EMPTY_COMPLETED_TURN_NOTICE,
      'must NEVER pollute currentAssistantBuf with EMPTY_COMPLETED_TURN_NOTICE',
    )
    assert.equal(session.currentAssistantBuf, '上一轮正常回复')
  })
})

describe('OCV5-940 Bug 3 — disconnected AskUserQuestion graceful detach & online/ExitPlanMode redlines', () => {
  const PEER_ID = 'webmx01t0vlaqnqkp'
  const PEER = { id: PEER_ID, kind: 'dm' as const }
  const SESSION_KEY = `agent:main:webchat:dm:${PEER_ID}`
  const PEER_KEY = `c:4:webchat:${PEER_ID}`
  const QUESTION_TEXT = '本次英语学习网站推广微博，末尾是否附带「投资研习社」默认落款链接与二维码？'

  function validAskInput() {
    return {
      questions: [
        {
          question: QUESTION_TEXT,
          header: '微博落款',
          options: [
            { label: '不附带（仅宣传 LexiBlade）', description: '聚焦英语学习网站本身' },
            { label: '照常附带默认落款', description: '沿用既有微博尾巴规则' },
          ],
        },
      ],
    }
  }

  function makeTestGateway(opts: { detachMs?: number; sessionPresent?: boolean } = {}) {
    const sinkPayloads: V3MasterSinkPayload[] = []
    setV3MasterSinkSingleton(
      mockSink(async (payload) => {
        sinkPayloads.push(payload)
        return { ok: true }
      }),
    )

    const runnerResponses: Array<{ requestId: string; response: any }> = []
    const stampedFrames: Array<{ sessionKey: string; peerKey: string; frame: any }> = []
    const broadcasts: Array<{ peerKey: string; payload: any }> = []
    const inboundDispatches: any[] = []

    const gateway = Object.create(Gateway.prototype) as any
    gateway._disconnectedAskUserDetachMs = opts.detachMs ?? 20
    gateway.log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    gateway.clientsByPeer = new Map()
    gateway._pendingPermissions = new Map()
    gateway._askUserWaiters = new Map()
    gateway._recordSettlement = () => {}
    gateway._broadcastPermissionSettled = (peerKey: string, payload: unknown) => {
      broadcasts.push({ peerKey, payload })
    }
    gateway._sendStampedSessionFrame = (sessionKey: string, peerKey: string, frame: unknown) => {
      stampedFrames.push({ sessionKey, peerKey, frame })
    }
    gateway.dispatchInbound = async (frame: unknown) => {
      inboundDispatches.push(frame)
    }

    let liveSession: any =
      opts.sessionPresent === false
        ? undefined
        : {
            sessionKey: SESSION_KEY,
            agentId: 'main',
            userId: 'c:4',
            channel: 'webchat',
            peerId: PEER_ID,
            _runningClientMessageId: 'm-mx0lwp28-39-6gxp',
            runner: {
              isRunning: true,
              waitingForUserInput: true,
              sendPermissionResponse: (requestId: string, response: unknown) => {
                runnerResponses.push({ requestId, response })
                return true
              },
            },
          }

    gateway.sessions = {
      list: () => (liveSession ? [liveSession] : []),
      getByKey: (key: string) => (key === SESSION_KEY ? liveSession : undefined),
      setLiveSession: (next: any) => {
        liveSession = next
      },
    }

    return {
      gateway,
      sinkPayloads,
      runnerResponses,
      stampedFrames,
      broadcasts,
      inboundDispatches,
    }
  }

  it('upgrades disconnected CCB AskUserQuestion after grace to durable detached card, unblocks CCB, and resumes on next-day answer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { gateway, sinkPayloads, runnerResponses, stampedFrames, inboundDispatches } =
      makeTestGateway({ detachMs: 20 })
    const ccbRequestId = 'call_f8707e05c0094e8d8fc5b3d7'
    const expectedDetachedId = deriveDetachedAskUserRequestId(ccbRequestId)
    assert.match(expectedDetachedId, /^ask-user:[0-9a-f]{32}$/)

    gateway._pendingPermissions.set(ccbRequestId, {
      sessionKey: SESSION_KEY,
      toolName: 'AskUserQuestion',
      input: validAskInput(),
      toolUseId: 'toolu_ask_01',
      clientMessageId: 'm-mx0lwp28-39-6gxp',
      peerKey: PEER_KEY,
      userId: 'c:4',
      channel: 'webchat',
      peer: PEER,
      expiresAt: Date.now() + AUTHORITY_TURN_MAX_LIFETIME_MS,
      blockingUserInput: true,
    })

    const armed = scheduleDisconnectedAskUserDetach(gateway, ccbRequestId)
    assert.equal(armed, true)

    await advanceGrace(t, 19)
    assert.equal(sinkPayloads.length, 0, 'must not detach before the grace deadline')
    await advanceGrace(t, 1)

    // 1. Durable card persisted to Master PG via V3MasterSink with valid ask-user:<32 hex> id
    assert.equal(sinkPayloads.length, 1)
    assert.equal(sinkPayloads[0]!.sessionId, PEER_ID)
    assert.equal(sinkPayloads[0]!.permissionCards?.length, 1)
    assert.equal(sinkPayloads[0]!.permissionCards![0]!.requestId, expectedDetachedId)

    // 2. CCB runner immediately unblocked with original requestId + toolUseID + offline guidance
    assert.equal(runnerResponses.length, 1)
    assert.equal(runnerResponses[0]!.requestId, ccbRequestId)
    assert.equal(runnerResponses[0]!.response.behavior, 'deny')
    assert.equal(runnerResponses[0]!.response.toolUseID, 'toolu_ask_01')
    assert.match(runnerResponses[0]!.response.message, /用户当前离线/)

    // 3. _pendingPermissions replaced raw CCB id with 24h detachedAskUser entry & stamped frame emitted
    assert.equal(gateway._pendingPermissions.has(ccbRequestId), false)
    const detachedEntry = gateway._pendingPermissions.get(expectedDetachedId)
    assert.ok(detachedEntry)
    assert.equal(isDetachedAskUserPending(detachedEntry), true)
    assert.ok(detachedEntry.expiresAt - Date.now() > DETACHED_ASK_USER_TTL_MS - 60_000)
    assert.ok(
      stampedFrames.some(
        (f) =>
          f.frame.type === 'outbound.permission_request' &&
          f.frame.requestId === expectedDetachedId &&
          f.frame.detachedAskUser === true,
      ),
    )

    // 4. Simulate overnight session eviction + container memory wipe, then user clicks option next day
    gateway.sessions.setLiveSession(undefined)
    gateway._pendingPermissions.clear()
    const storedCard = buildDetachedAskUserPersistMessage({
      requestId: expectedDetachedId,
      questions: detachedEntry.input.questions,
      sessionKey: SESSION_KEY,
      userId: 'c:4',
      channel: 'webchat',
      peer: PEER,
      expiresAt: detachedEntry.expiresAt,
    })
    gateway._loadDetachedAskUserCard = async (_sid: string, _uid: string, reqId: string) =>
      reqId === expectedDetachedId ? storedCard : null

    await gateway.handlePermissionResponse({
      type: 'inbound.permission_response',
      channel: 'webchat',
      peer: PEER,
      requestId: expectedDetachedId,
      behavior: 'allow',
      updatedInput: {
        answers: { [QUESTION_TEXT]: '不附带（仅宣传 LexiBlade）' },
      },
      _userId: 'c:4',
    })

    assert.equal(inboundDispatches.length, 1)
    assert.equal(inboundDispatches[0].type, 'inbound.message')
    assert.match(inboundDispatches[0].content.text, /不附带（仅宣传 LexiBlade）/)
  })

  it('detaches when an initially connected WS disconnects mid-wait (_autoDenyPendingPermissions), but cancels if client reconnects within grace', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { gateway, sinkPayloads, runnerResponses } = makeTestGateway({ detachMs: 30 })
    const reqReconnect = 'perm-reconnect-in-grace'
    const ws = { readyState: 1 }
    gateway.clientsByPeer.set(PEER_KEY, new Set([ws]))

    gateway._pendingPermissions.set(reqReconnect, {
      sessionKey: SESSION_KEY,
      toolName: 'AskUserQuestion',
      input: validAskInput(),
      toolUseId: 'toolu_reconnect',
      peerKey: PEER_KEY,
      userId: 'c:4',
      channel: 'webchat',
      peer: PEER,
      expiresAt: Date.now() + AUTHORITY_TURN_MAX_LIFETIME_MS,
      blockingUserInput: true,
    })

    // Connected client -> must NOT arm detach
    assert.equal(scheduleDisconnectedAskUserDetach(gateway, reqReconnect), false)

    // Client disconnects -> _autoDenyPendingPermissions arms grace timer instead of immediate deny
    gateway.clientsByPeer.delete(PEER_KEY)
    gateway._autoDenyPendingPermissions(PEER_KEY)
    assert.equal(runnerResponses.length, 0, 'must wait for grace window before detaching')

    // Client reconnects at 10ms (within 30ms grace!)
    await advanceGrace(t, 10)
    gateway.clientsByPeer.set(PEER_KEY, new Set([{ readyState: 1 }]))
    await advanceGrace(t, 20)

    assert.equal(sinkPayloads.length, 0, 'reconnected client must NOT trigger detached persist')
    assert.equal(runnerResponses.length, 0, 'reconnected client must keep live CCB prompt open')
    const kept = gateway._pendingPermissions.get(reqReconnect)
    assert.ok(kept)
    assert.equal(kept.detachedAskUser, undefined)
    assert.equal(kept.blockingUserInput, true)
  })

  it('preserves INC-20260904-EXITPLAN-PROMPT-BURIED: disconnected ExitPlanMode is NEVER detached or auto-denied', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { gateway, sinkPayloads, runnerResponses } = makeTestGateway({ detachMs: 15 })
    const exitPlanReqId = 'perm-exit-plan-1'
    const expectedExpiry = Date.now() + AUTHORITY_TURN_MAX_LIFETIME_MS

    gateway._pendingPermissions.set(exitPlanReqId, {
      sessionKey: SESSION_KEY,
      toolName: 'ExitPlanMode',
      input: { plan: 'Step 1, Step 2' },
      toolUseId: 'toolu_exitplan',
      peerKey: PEER_KEY,
      userId: 'c:4',
      channel: 'webchat',
      peer: PEER,
      expiresAt: expectedExpiry,
      blockingUserInput: true,
    })

    assert.equal(scheduleDisconnectedAskUserDetach(gateway, exitPlanReqId), false)
    gateway._autoDenyPendingPermissions(PEER_KEY)
    await advanceGrace(t, 15)

    assert.equal(sinkPayloads.length, 0)
    assert.equal(runnerResponses.length, 0)
    const preserved = gateway._pendingPermissions.get(exitPlanReqId)
    assert.ok(preserved)
    assert.equal(preserved.expiresAt, expectedExpiry)
    assert.equal(preserved.blockingUserInput, true)
  })

  it('auto-denies malformed AskUserQuestion payloads after disconnect grace so CCB never deadlocks', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { gateway, sinkPayloads, runnerResponses } = makeTestGateway({ detachMs: 15 })
    const badReqId = 'perm-malformed-ask'
    gateway._pendingPermissions.set(badReqId, {
      sessionKey: SESSION_KEY,
      toolName: 'AskUserQuestion',
      input: { questions: [] }, // invalid: 0 questions
      toolUseId: 'toolu_bad_ask',
      peerKey: PEER_KEY,
      userId: 'c:4',
      channel: 'webchat',
      peer: PEER,
      expiresAt: Date.now() + AUTHORITY_TURN_MAX_LIFETIME_MS,
      blockingUserInput: true,
    })

    assert.equal(scheduleDisconnectedAskUserDetach(gateway, badReqId), true)
    await advanceGrace(t, 15)

    assert.equal(sinkPayloads.length, 0)
    assert.equal(gateway._pendingPermissions.has(badReqId), false)
    assert.equal(runnerResponses.length, 1)
    assert.equal(runnerResponses[0]!.requestId, badReqId)
    assert.equal(runnerResponses[0]!.response.behavior, 'deny')
  })

  it('P1-1: ContainerLink / draining bridge socket stays OPEN but per-peer browser detach triggers AskUserQuestion detach without disturbing sibling sessions', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { gateway, sinkPayloads, runnerResponses } = makeTestGateway({ detachMs: 20 })
    const sharedContainerLinkWs = { readyState: 1 }
    const SIBLING_PEER_KEY = 'c:4:webchat:sibling-session'
    gateway.clientsByPeer.set(PEER_KEY, new Set([sharedContainerLinkWs]))
    gateway.clientsByPeer.set(SIBLING_PEER_KEY, new Set([sharedContainerLinkWs]))

    // Initially both peers have live browser tabs on the shared ContainerLink
    gateway._handlePeerBrowserPresence(sharedContainerLinkWs, PEER_KEY, true)
    gateway._handlePeerBrowserPresence(sharedContainerLinkWs, SIBLING_PEER_KEY, true)
    assert.equal(hasActivePeerClients(gateway.clientsByPeer, PEER_KEY), true)
    assert.equal(hasActivePeerClients(gateway.clientsByPeer, SIBLING_PEER_KEY), true)

    // User closes browser tab for PEER_KEY while turn is in-flight -> ContainerLink keeps WS OPEN
    // and sends inbound.bridge_browser_presence(peerId, browserConnected: false)
    gateway._handlePeerBrowserPresence(sharedContainerLinkWs, PEER_KEY, false)
    assert.equal(hasActivePeerClients(gateway.clientsByPeer, PEER_KEY), false)
    assert.equal(
      hasActivePeerClients(gateway.clientsByPeer, SIBLING_PEER_KEY),
      true,
      'sibling session on same shared ContainerLink must remain online',
    )

    // CCB now emits AskUserQuestion on PEER_KEY while sharedContainerLinkWs.readyState === 1
    const reqId = 'call_containerlink_detached_01'
    gateway._pendingPermissions.set(reqId, {
      sessionKey: SESSION_KEY,
      toolName: 'AskUserQuestion',
      input: validAskInput(),
      toolUseId: 'toolu_cl_01',
      peerKey: PEER_KEY,
      userId: 'c:4',
      channel: 'webchat',
      peer: PEER,
      expiresAt: Date.now() + AUTHORITY_TURN_MAX_LIFETIME_MS,
      blockingUserInput: true,
    })

    assert.equal(scheduleDisconnectedAskUserDetach(gateway, reqId), true)
    await advanceGrace(t, 20)

    assert.equal(sinkPayloads.length, 1, 'must persist detached card despite OPEN ContainerLink WS')
    assert.equal(runnerResponses.length, 1)
    assert.equal(runnerResponses[0]!.requestId, reqId)
    assert.equal(runnerResponses[0]!.response.behavior, 'deny')
  })

  it('P1-3: disconnected Codex free-text AskUserQuestion (options: []) is NEVER detached or auto-denied', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { gateway, sinkPayloads, runnerResponses } = makeTestGateway({ detachMs: 15 })
    gateway.sessions.setLiveSession({
      sessionKey: SESSION_KEY,
      agentId: 'main',
      providerTag: 'codex',
      userId: 'c:4',
      channel: 'webchat',
      peerId: PEER_ID,
      runner: {
        engineId: 'codex',
        capabilities: { supportsDisconnectedAskUserDetach: false },
        isRunning: true,
        waitingForUserInput: true,
        sendPermissionResponse: (requestId: string, response: unknown) => {
          runnerResponses.push({ requestId, response })
          return true
        },
      },
    })

    const codexReqId = 'codex-free-text-ask-1'
    gateway._pendingPermissions.set(codexReqId, {
      sessionKey: SESSION_KEY,
      toolName: 'AskUserQuestion',
      input: {
        questions: [{ question: 'Please enter the target branch name:', header: 'Branch', options: [] }],
      },
      toolUseId: 'call_codex_free',
      peerKey: PEER_KEY,
      userId: 'c:4',
      channel: 'webchat',
      peer: PEER,
      expiresAt: Date.now() + AUTHORITY_TURN_MAX_LIFETIME_MS,
      blockingUserInput: true,
    })

    assert.equal(scheduleDisconnectedAskUserDetach(gateway, codexReqId), false)
    gateway._autoDenyPendingPermissions(PEER_KEY)
    await advanceGrace(t, 15)

    assert.equal(sinkPayloads.length, 0)
    assert.equal(runnerResponses.length, 0, 'Codex blocking question must remain untouched')
    assert.equal(gateway._pendingPermissions.has(codexReqId), true)
  })

  it('P1-4 + R2-P1-3: unconfirmed persistence keeps original prompt and retries once storage recovers while user stays offline', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { gateway, runnerResponses } = makeTestGateway({ detachMs: 15 })
    let failures = 0
    let sinkHealthy = false
    const persistedCards: V3MasterSinkPayload[] = []
    setV3MasterSinkSingleton(
      mockSink(async (payload) => {
        if (!sinkHealthy) {
          failures++
          return { ok: false, queued: false, droppedReason: 'disk_full' } as PersistOutcome
        }
        persistedCards.push(payload)
        return { ok: true, idempotent: false } as PersistOutcome
      }),
    )

    const reqId = 'call_sink_drop_01'
    gateway._pendingPermissions.set(reqId, {
      sessionKey: SESSION_KEY,
      toolName: 'AskUserQuestion',
      input: validAskInput(),
      toolUseId: 'toolu_drop_01',
      peerKey: PEER_KEY,
      userId: 'c:4',
      channel: 'webchat',
      peer: PEER,
      expiresAt: Date.now() + AUTHORITY_TURN_MAX_LIFETIME_MS,
      blockingUserInput: true,
    })

    assert.equal(scheduleDisconnectedAskUserDetach(gateway, reqId), true)
    await advanceGrace(t, 15)

    assert.equal(failures, 1, 'must have attempted persistence before recovery')
    assert.equal(runnerResponses.length, 0, 'must NOT tell CCB the card was persisted when sink failed')
    assert.equal(
      gateway._pendingPermissions.has(reqId),
      true,
      'original pending prompt must remain answerable on reconnect',
    )
    assert.equal(
      gateway._pendingPermissions.has(deriveDetachedAskUserRequestId(reqId)),
      false,
    )

    // Storage recovers while user remains offline -> scheduled retry upgrades cleanly
    sinkHealthy = true
    await advanceGrace(t, 15)
    assert.equal(persistedCards.length, 1, 'retry must persist card once storage recovers')
    assert.equal(runnerResponses.length, 1, 'retry must unblock CCB runner after persistence succeeds')
    assert.equal(
      gateway._pendingPermissions.has(deriveDetachedAskUserRequestId(reqId)),
      true,
    )
  })

  it('R2-P1-1 & R2-P1-2: recoveryOnly hello keeps browser presence offline, and Remote CCB capabilities upgrade on disconnect', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { gateway, sinkPayloads, runnerResponses } = makeTestGateway({ detachMs: 15 })
    // RemoteEngineAdapter with authorityEngine='ccb' sets supportsDisconnectedAskUserDetach: true
    gateway.sessions.setLiveSession({
      sessionKey: SESSION_KEY,
      agentId: 'main',
      providerTag: 'ccb',
      userId: 'c:4',
      channel: 'webchat',
      peerId: PEER_ID,
      runner: {
        engineId: 'ccb',
        capabilities: { supportsDisconnectedAskUserDetach: true },
        isRunning: true,
        waitingForUserInput: true,
        sendPermissionResponse: (requestId: string, response: unknown) => {
          runnerResponses.push({ requestId, response })
          return true
        },
      },
    })
    const fakeRecoveryWs = { readyState: 1, send() {}, once() {} } as any
    gateway.clientsByPeer.set(PEER_KEY, new Set([fakeRecoveryWs]))
    // Simulate ContainerLink headless recovery hello (`recoveryOnly: true` -> browserConnected: false)
    gateway._handlePeerBrowserPresence(fakeRecoveryWs, PEER_KEY, false)
    assert.equal(hasActivePeerClients(gateway.clientsByPeer, PEER_KEY), false)

    const remoteCcbReqId = 'remote-ccb-ask-1'
    gateway._pendingPermissions.set(remoteCcbReqId, {
      sessionKey: SESSION_KEY,
      toolName: 'AskUserQuestion',
      input: validAskInput(),
      toolUseId: 'toolu_remote_ccb_1',
      peerKey: PEER_KEY,
      userId: 'c:4',
      channel: 'webchat',
      peer: PEER,
      expiresAt: Date.now() + AUTHORITY_TURN_MAX_LIFETIME_MS,
      blockingUserInput: true,
    })

    assert.equal(scheduleDisconnectedAskUserDetach(gateway, remoteCcbReqId), true)
    await advanceGrace(t, 15)
    assert.equal(sinkPayloads.length, 1, 'Remote CCB must upgrade offline AskUserQuestion despite open recovery WS')
    assert.equal(runnerResponses.length, 1)
  })
})

describe('OCV5-940 Bug 5 — fenced turn lease rejection reaps wedged CCB runner without harming new turns', () => {
  it('TURN_NOT_ACTIVE immediately interrupts and forces shutdown after grace when turn remains stuck', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const sub = new FakeCcbSubprocess()
    const adapter = new CcbAdapter({} as EngineCreateOpts, sub as unknown as SubprocessRunner)
    const turn = adapter.submitTurn({
      input: 'long running task',
      onEvent: () => {},
      sessionTotals: makeTotals(),
      toolUseIdToName: new Map(),
    })
    await turn.submitted

    const internal = adapter as any
    // Manually invoke _startLeaseRenewal with short grace and fake setTimeout trigger for initial 30m tick
    const originalSetTimeout = globalThis.setTimeout
    const tickBox: { fn?: () => void } = {}
    globalThis.setTimeout = ((fn: () => void, ms: number) => {
      if (ms >= 60_000 && !tickBox.fn) {
        tickBox.fn = fn
        return { unref() {} } as unknown as NodeJS.Timeout
      }
      return originalSetTimeout(fn, ms)
    }) as typeof setTimeout
    try {
      internal._startLeaseRenewal(
        internal._activeTurn,
        'turnkey-fenced-1',
        { leaseEnvelope: 'lease-1' },
        async () => {
          throw new RenewTurnLeaseError(409, 'TURN_NOT_ACTIVE')
        },
        20,
      )
    } finally {
      globalThis.setTimeout = originalSetTimeout
    }

    assert.ok(tickBox.fn, 'initial lease renewal timer must be scheduled')
    tickBox.fn()
    await advanceGrace(t, 0)
    assert.equal(sub.interrupts, 1, 'must immediately call runner.interrupt() on TURN_NOT_ACTIVE')
    assert.equal(sub.shutdowns, 0, 'must wait for shutdown grace before force-killing')

    await advanceGrace(t, 19)
    assert.equal(sub.shutdowns, 0)
    await advanceGrace(t, 1)
    assert.equal(
      sub.shutdowns,
      1,
      'wedged runner ignoring interrupt must be force-shut down after grace',
    )
  })

  it('P1-5: fenced turn blocked on permission whose shutdown exits cleanly (code=0, no result) settles summary, clears waitingForUserInput, and lets next turn submit', async () => {
    const sub = new FakeCcbSubprocess()
    const adapter = new CcbAdapter({} as EngineCreateOpts, sub as unknown as SubprocessRunner)
    const turn1 = adapter.submitTurn({
      input: 'turn 1 blocked on permission',
      onEvent: () => {},
      sessionTotals: makeTotals(),
      toolUseIdToName: new Map(),
    })
    await turn1.submitted

    // Simulate CCB emitting a blocking AskUserQuestion control_request and ignoring interrupt()
    sub.emit('message', {
      type: 'control_request',
      request_id: 'perm-fenced-stuck',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'toolu_fenced',
        input: { questions: [] },
      },
    })
    assert.equal(adapter.waitingForUserInput, true)

    // Subprocess exits cleanly on shutdown (code=0, signal=null, crashed=false) without emitting a result frame
    const origShutdown = sub.shutdown.bind(sub)
    sub.shutdown = async () => {
      await origShutdown()
      sub.emit('exit', { code: 0, signal: null, crashed: false })
    }

    const internal = adapter as any
    const originalSetTimeout = globalThis.setTimeout
    const tickBox: { fn?: () => void } = {}
    globalThis.setTimeout = ((fn: () => void, ms: number) => {
      if (ms >= 60_000 && !tickBox.fn) {
        tickBox.fn = fn
        return { unref() {} } as unknown as NodeJS.Timeout
      }
      return originalSetTimeout(fn, ms)
    }) as typeof setTimeout
    try {
      internal._startLeaseRenewal(
        internal._activeTurn,
        'turnkey-fenced-perm',
        { leaseEnvelope: 'lease-fenced' },
        async () => {
          throw new RenewTurnLeaseError(409, 'TURN_NOT_ACTIVE')
        },
        20,
      )
    } finally {
      globalThis.setTimeout = originalSetTimeout
    }

    tickBox.fn!()
    const settledSummary = await Promise.race([
      turn1.summary,
      sleep(500).then(() => 'HUNG' as const),
    ])
    assert.notEqual(settledSummary, 'HUNG', 'fenced turn summary must settle so turn mutex releases')
    assert.equal(adapter.waitingForUserInput, false, 'pending permission wait must be cleared')

    // Verify successor Turn 2 immediately submits and completes cleanly
    sub.isRunning = true
    const turn2 = adapter.submitTurn({
      input: 'successor turn 2 after fence',
      onEvent: () => {},
      sessionTotals: makeTotals(),
      toolUseIdToName: new Map(),
    })
    await turn2.submitted
    sub.emit('message', {
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: 'turn 2 succeeded' },
      },
    })
    sub.emitResult()
    const summary2 = await turn2.summary
    assert.ok(summary2)
    assert.equal(summary2.assistantText, 'turn 2 succeeded')
  })

  it('cancels forced shutdown when turn finishes cooperatively or a successor turn becomes active, and ignores MODEL_CONFIG_CHANGED', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    // Case A: Turn 1 receives TURN_FINALIZED, then Turn 1 finishes and Turn 2 starts within grace window
    const sub = new FakeCcbSubprocess()
    const adapter = new CcbAdapter({} as EngineCreateOpts, sub as unknown as SubprocessRunner)
    const turn1 = adapter.submitTurn({
      input: 'turn 1',
      onEvent: () => {},
      sessionTotals: makeTotals(),
      toolUseIdToName: new Map(),
    })
    await turn1.submitted

    const internal = adapter as any
    const originalSetTimeout = globalThis.setTimeout
    const tick1: { fn?: () => void } = {}
    globalThis.setTimeout = ((fn: () => void, ms: number) => {
      if (ms >= 60_000 && !tick1.fn) {
        tick1.fn = fn
        return { unref() {} } as unknown as NodeJS.Timeout
      }
      return originalSetTimeout(fn, ms)
    }) as typeof setTimeout
    try {
      internal._startLeaseRenewal(
        internal._activeTurn,
        'turnkey-1',
        { leaseEnvelope: 'lease-1' },
        async () => {
          throw new RenewTurnLeaseError(409, 'TURN_FINALIZED')
        },
        30,
      )
    } finally {
      globalThis.setTimeout = originalSetTimeout
    }

    tick1.fn!()
    await advanceGrace(t, 0)
    assert.equal(sub.interrupts, 1)

    // Turn 1 finishes cooperatively and Turn 2 starts immediately before the 30ms grace expires
    sub.emitResult()
    await turn1.summary
    const turn2 = adapter.submitTurn({
      input: 'turn 2',
      onEvent: () => {},
      sessionTotals: makeTotals(),
      toolUseIdToName: new Map(),
    })
    await turn2.submitted

    await advanceGrace(t, 30)
    assert.equal(sub.shutdowns, 0, 'Turn 1 grace timer must NEVER shut down Turn 2')

    // Case B: MODEL_CONFIG_CHANGED stops renewal without interrupting or shutting down Turn 2
    const tick2: { fn?: () => void } = {}
    globalThis.setTimeout = ((fn: () => void, ms: number) => {
      if (ms >= 60_000 && !tick2.fn) {
        tick2.fn = fn
        return { unref() {} } as unknown as NodeJS.Timeout
      }
      return originalSetTimeout(fn, ms)
    }) as typeof setTimeout
    try {
      internal._startLeaseRenewal(
        internal._activeTurn,
        'turnkey-2',
        { leaseEnvelope: 'lease-2' },
        async () => {
          throw new RenewTurnLeaseError(409, 'MODEL_CONFIG_CHANGED')
        },
        20,
      )
    } finally {
      globalThis.setTimeout = originalSetTimeout
    }

    tick2.fn!()
    await advanceGrace(t, 20)
    assert.equal(sub.interrupts, 1, 'MODEL_CONFIG_CHANGED must NOT interrupt live turn')
    assert.equal(sub.shutdowns, 0, 'MODEL_CONFIG_CHANGED must NOT shut down live turn')

    sub.emitResult()
    await turn2.summary
  })
})

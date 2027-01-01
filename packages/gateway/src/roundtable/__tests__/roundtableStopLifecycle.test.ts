/**
 * OCV5-1130 — Roundtable stop/pause lifecycle tests:
 *  - `inboundBridge` + real `SessionManager` + `wsFrameDelivery.handleStop` with `clientMessageId`
 *    across Phase 0 planning, Round 1 blind opening, and Round 2 cross-exam
 *  - Pre-start stop race (`fencePreStartStop` -> `consumePreStartStop`)
 *  - `createGatewayRoundtableExecutors` abort penetration (queued waiters, preflight race window,
 *    nested delegations)
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { Readable } from 'node:stream'
import {
  DELEGATE_REMOTE_LANE_ENSURE_PATH,
  DELEGATE_REMOTE_LANE_RELEASE_PATH,
  type OutboundMessage,
  type SwarmSnapshot,
} from '@openclaude/protocol'
import { getDefaultSlotYieldCoordinator } from '@openclaude/protocol/collaboration'
import type { AgentDef, OpenClaudeConfig } from '@openclaude/storage'
import type { RunDelegateInput } from '../../delegatePolicy.js'
import { acquireDelegateRoutesAndBilling } from '../../delegate/remoteLaneAcquire.js'
import type {
  DelegateRuntimeDeps,
  DelegateRuntimeHost,
  DelegateTaskResult,
} from '../../delegate/runtimeTypes.js'
import { acquireDelegateRemoteLane } from '../../delegateRemoteLane.js'
import type { ExtendedInboundMessage, ExtractedTurnOptions, InboundDispatchHost } from '../../inbound/types.js'
import { OutboundRingBuffer } from '../../outboundRing.js'
import { lookupRecentTerminal, SessionManager, takeDurableEventOrdinal, type AgentSession } from '../../sessionManager.js'
import { handleStop, type WsConnectionHost } from '../../wsFrameDelivery.js'
import {
  createGatewayRoundtableExecutors,
  executeRoundtableInboundTurn,
  ROUNDTABLE_MEMBER_TIMEOUT_ERROR,
  RoundtableManager,
} from '../index.js'

const tempDirs: string[] = []
function makeTempDir(prefix = 'rt-stop-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

function makeConfigStub(): OpenClaudeConfig {
  return {
    version: 1,
    gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
    auth: { mode: 'subscription', claudeCodePath: '' },
    defaults: { model: 'antigravity-gemini-4-neon' },
    sessions: { dbPath: '' },
  } as unknown as OpenClaudeConfig
}

function makeFakeSession(sessionKey: string, peerId: string, workspaceCwd: string): AgentSession {
  return {
    sessionKey,
    agentId: 'main',
    channel: 'webchat',
    peerId,
    userId: 'u1',
    model: 'antigravity-gemini-4-neon',
    providerTag: 'antigravity',
    workspaceCwd,
    ccbSessionId: null,
    turns: 0,
    totalCostUSD: 0,
    lastUsedAt: Date.now(),
    lock: Promise.resolve(),
    toolUseIdToName: new Map(),
    runner: {
      isRunning: false,
      interrupt: () => false,
      clearSessionId: () => {},
      shutdown: async () => {},
      updateConfig: () => {},
    },
  } as unknown as AgentSession
}

function makeAgentDef(workspaceCwd: string): AgentDef {
  return {
    id: 'main',
    displayName: '主助手',
    model: 'antigravity-gemini-4-neon',
    cwd: workspaceCwd,
  } as unknown as AgentDef
}

function makeTurnOpts(clientMessageId: string): ExtractedTurnOptions {
  return {
    activeUserId: 'u1',
    safeServiceTier: null,
    safeEffortLevel: undefined,
    safeModel: 'antigravity-gemini-4-neon',
    safeModelSwitchId: undefined,
    safeRequestId: `req-${clientMessageId}`,
    safeClientMessageId: clientMessageId,
    safeWorkspaceMode: undefined,
    inboundCollabMode: 'team',
    swarmMode: false,
    safeExpertTeam: undefined,
    safeRoundtableHandoff: undefined,
    safeCodexRoute: null,
    safeGrokRoute: null,
    safeZcodeRoute: null,
    safeAntigravityRoute: null,
    effectiveToolsets: undefined,
    effectiveAgent: makeAgentDef('/tmp'),
  }
}

interface StopHarness {
  sm: SessionManager
  session: AgentSession
  sessionKey: string
  peerId: string
  delivered: OutboundMessage[]
  snapshots: SwarmSnapshot[]
  inboundHost: InboundDispatchHost
  wsHost: WsConnectionHost
  delegateQueueWaiters: Map<string, () => void>
  interruptedDelegateParents: string[]
  runDelegateCalls: Array<{ input: RunDelegateInput; sessionKey: string }>
}

function createStopHarness(opts: {
  peerId: string
  workspaceDir: string
  onDelegateTask: (
    input: RunDelegateInput,
    controls: {
      onInterrupt: (cb: () => void) => void
      registerQueueWaiter: (cb: () => void) => void
    },
  ) => Promise<DelegateTaskResult>
}): StopHarness {
  const sm = new SessionManager(makeConfigStub())
  const sessionKey = `agent:main:webchat:dm:${opts.peerId}`
  const session = makeFakeSession(sessionKey, opts.peerId, opts.workspaceDir)
  sm.sessions.set(sessionKey, session)

  const delivered: OutboundMessage[] = []
  const snapshots: SwarmSnapshot[] = []
  const delegateQueueWaiters = new Map<string, () => void>()
  const delegateInterruptHooks = new Map<string, () => void>()
  const interruptedDelegateParents: string[] = []
  const runDelegateCalls: Array<{ input: RunDelegateInput; sessionKey: string }> = []

  const origInterrupt = sm.interrupt.bind(sm)
  sm.interrupt = (key: string, reason: 'user' | 'system' = 'system'): boolean => {
    const hook = delegateInterruptHooks.get(key)
    if (hook) {
      delegateInterruptHooks.delete(key)
      hook()
      return true
    }
    return origInterrupt(key, reason)
  }

  const outboundRing = new OutboundRingBuffer()
  const noopLog = {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  }

  const inboundHost = {
    sessions: sm,
    _delegateQueueWaiters: delegateQueueWaiters,
    _interruptDelegationsForParent: (parentKey: string) => {
      interruptedDelegateParents.push(parentKey)
      return false
    },
    _promptQueueLifecycleByFrame: new WeakMap(),
    _promptQueueExecutionFenceByFrame: new WeakMap(),
    _runLog: {
      start: () => ({ id: 'run-1' }),
      complete: () => {},
    },
    _outboundRing: outboundRing,
    _recordRingEvictions: () => {},
    _updateWechatIdempotency: () => {},
    _getAgentsConfig: async () => ({
      agents: [makeAgentDef(opts.workspaceDir)],
    }),
    _runDelegateTask: async (input: RunDelegateInput) => {
      const childKey = input.sessionKey ?? `delegate-${runDelegateCalls.length}`
      runDelegateCalls.push({ input, sessionKey: childKey })
      return await opts.onDelegateTask(input, {
        onInterrupt: (cb) => {
          delegateInterruptHooks.set(childKey, cb)
        },
        registerQueueWaiter: (cb) => {
          delegateQueueWaiters.set(childKey, cb)
        },
      })
    },
    deliver: (msg: OutboundMessage) => {
      delivered.push(structuredClone(msg))
      for (const b of msg.blocks ?? []) {
        if (b.kind === 'swarm_snapshot' && b.snapshot) {
          snapshots.push(structuredClone(b.snapshot))
        }
      }
    },
    deps: { config: makeConfigStub() },
    log: noopLog,
  } as unknown as InboundDispatchHost

  const wsHost = {
    sessions: sm,
    _admittedClientTurns: new Map<string, number>(),
    _admittedClientTurnMeta: new Map(),
    _cancelToolBrokerSession: () => {},
    _settlePendingPermissionsForStop: () => {},
    _interruptDelegationsForParent: (parentKey: string) => {
      interruptedDelegateParents.push(parentKey)
      return false
    },
    _interruptRemoteSwarmForSession: async () => false,
    log: noopLog,
    router: {
      route: () => ({ sessionKey }),
    },
  } as unknown as WsConnectionHost

  return {
    sm,
    session,
    sessionKey,
    peerId: opts.peerId,
    delivered,
    snapshots,
    inboundHost,
    wsHost,
    delegateQueueWaiters,
    interruptedDelegateParents,
    runDelegateCalls,
  }
}

function makeFrameAndOut(sessionKey: string, peerId: string, clientMessageId: string, text: string) {
  const frame = {
    type: 'inbound.message',
    idempotencyKey: `idem-${clientMessageId}`,
    channel: 'webchat',
    peer: { id: peerId, kind: 'dm' as const },
    content: { text },
    ts: Date.now(),
    clientMessageId,
  } as unknown as ExtendedInboundMessage
  const out: OutboundMessage & { _userId?: string } = {
    type: 'outbound.message',
    sessionKey,
    channel: 'webchat',
    peer: { id: peerId, kind: 'dm' },
    clientMessageId,
    blocks: [],
    isFinal: false,
    _userId: 'u1',
  }
  return { frame, out }
}

describe('OCV5-1130 roundtable inboundBridge + handleStop lifecycle', () => {
  it('stops cleanly during Phase 0 planning via handleStop(clientMessageId), releases lock, and avoids [error]', async () => {
    const workspaceDir = makeTempDir('rt-stop-p0-')
    const manager = new RoundtableManager()
    let plannerStartedResolve!: () => void
    const plannerStarted = new Promise<void>((r) => {
      plannerStartedResolve = r
    })
    let plannerInterrupted = false

    const h = createStopHarness({
      peerId: 'peer-p0',
      workspaceDir,
      onDelegateTask: async (_input, controls) => {
        plannerStartedResolve()
        await new Promise<void>((resolve) => {
          controls.onInterrupt(() => {
            plannerInterrupted = true
            resolve()
          })
        })
        return {
          kind: 'rejected',
          httpStatus: 409,
          message: 'USER_CANCELLED',
          failureClass: 'cancelled',
          cancelled: true,
        }
      },
    })

    const cmid = 'cmid-stop-phase0-001'
    const { frame, out } = makeFrameAndOut(h.sessionKey, h.peerId, cmid, '设计一个多租户计费系统')
    const turnPromise = executeRoundtableInboundTurn({
      nextDurableEventOrdinal: () => takeDurableEventOrdinal(h.session),
      host: h.inboundHost,
      frame,
      agent: makeAgentDef(workspaceDir),
      session: h.session,
      sessionKey: h.sessionKey,
      finalText: '设计一个多租户计费系统',
      turnOpts: makeTurnOpts(cmid),
      out,
      manager,
    })

    await plannerStarted
    assert.equal(h.snapshots.length, 0, 'no roundtable card before the main model has picked seats')
    assert.equal(h.session._runningClientMessageId, cmid)
    assert.ok(h.session._externalTurnAbort, 'beginExternalTurn must attach _externalTurnAbort')

    const stopOk = await handleStop.call(h.wsHost, {
      type: 'inbound.control.stop',
      channel: 'webchat',
      peer: { id: h.peerId, kind: 'dm' },
      clientMessageId: cmid,
    })
    assert.equal(stopOk, true, 'handleStop with matching clientMessageId must return true')

    const outcome = await turnPromise
    assert.equal(plannerInterrupted, true, 'Phase 0 planner delegate must be interrupted immediately')
    assert.equal(h.snapshots.length, 0, 'stopping before opening must not create a paused card')
    assert.doesNotMatch(outcome.summaryText, /圆桌面板/)
    assert.equal(outcome.stage, 'paused_for_user')
    assert.equal(outcome.round, 0)
    assert.equal(outcome.cycle, 1)
    assert.equal(outcome.pausedByUserStop, true)
    assert.match(outcome.summaryText, /\*\*圆桌讨论已暂停\*\*（会前摸排阶段）/)
    assert.doesNotMatch(outcome.summaryText, /等待你的拍板/)
    assert.doesNotMatch(outcome.summaryText, /第 0 轮/)

    const textFrames = h.delivered.flatMap((m) =>
      (m.blocks ?? []).filter((b): b is Extract<typeof b, { kind: 'text' }> => b.kind === 'text').map((b) => b.text),
    )
    assert.ok(textFrames.some((t) => t.includes('**圆桌讨论已暂停**（会前摸排阶段）')))
    assert.ok(textFrames.every((t) => !t.includes('[error]')), 'must never emit [error] on user stop')
    const finalFrame = h.delivered[h.delivered.length - 1]
    assert.ok(finalFrame && finalFrame.isFinal === true && finalFrame.blocks.length === 0)

    assert.equal(h.session._runningClientMessageId, undefined)
    assert.equal(h.session._externalTurnAbort, undefined)
    assert.equal(h.session._activeClientTurnCount, 0)
    assert.equal(h.session._lastClientTurnOutcome, 'errored')
    assert.equal(lookupRecentTerminal(h.session, cmid), 'interrupted')
  })

  it('stops cleanly during Round 1 blind opening and reveals already-submitted blind posts', async () => {
    const workspaceDir = makeTempDir('rt-stop-r1-')
    const manager = new RoundtableManager()
    let memberCalls = 0
    let secondMemberStartedResolve!: () => void
    const secondMemberStarted = new Promise<void>((r) => {
      secondMemberStartedResolve = r
    })
    let firstMemberFinishedResolve!: () => void
    const firstMemberFinished = new Promise<void>((r) => {
      firstMemberFinishedResolve = r
    })

    const h = createStopHarness({
      peerId: 'peer-r1',
      workspaceDir,
      onDelegateTask: async (input, controls) => {
        if (input.delegationGuardOwnerKey?.includes(':planner-')) {
          return {
            kind: 'completed',
            ok: true,
            timedOut: false,
            runId: 'plan-1',
            output: JSON.stringify({
              briefing: '共享摸排简报',
              rationale: '两席分工',
              recommendedRoundsPerCycle: 2,
              members: [
                { name: 'arch', displayName: '架构师', model: 'antigravity-gemini-4-neon', stance: '架构' },
                { name: 'risk', displayName: '风控官', model: 'gpt-6.2-astra', stance: '风控' },
              ],
            }),
          }
        }
        memberCalls += 1
        if (memberCalls === 1) {
          setTimeout(() => firstMemberFinishedResolve(), 5)
          return {
            kind: 'completed',
            ok: true,
            timedOut: false,
            runId: 'm-1',
            output: '[tag: position] 架构师盲投观点：采用事件溯源与读写分离',
          }
        }
        secondMemberStartedResolve()
        await new Promise<void>((resolve) => {
          controls.onInterrupt(() => resolve())
        })
        return {
          kind: 'rejected',
          httpStatus: 409,
          message: 'USER_CANCELLED',
          failureClass: 'cancelled',
          cancelled: true,
        }
      },
    })

    const cmid = 'cmid-stop-blind-002'
    const { frame, out } = makeFrameAndOut(h.sessionKey, h.peerId, cmid, '核心账本架构评审')
    const turnPromise = executeRoundtableInboundTurn({
      nextDurableEventOrdinal: () => takeDurableEventOrdinal(h.session),
      host: h.inboundHost,
      frame,
      agent: makeAgentDef(workspaceDir),
      session: h.session,
      sessionKey: h.sessionKey,
      finalText: '核心账本架构评审',
      turnOpts: makeTurnOpts(cmid),
      out,
      manager,
    })

    await Promise.all([firstMemberFinished, secondMemberStarted])
    // Let Round 1 first member's post commit to session state before stopping
    await new Promise((r) => setTimeout(r, 15))

    const stopOk = await handleStop.call(h.wsHost, {
      type: 'inbound.control.stop',
      channel: 'webchat',
      peer: { id: h.peerId, kind: 'dm' },
      clientMessageId: cmid,
    })
    assert.equal(stopOk, true)

    const outcome = await turnPromise
    assert.equal(outcome.stage, 'paused_for_user')
    assert.equal(outcome.round, 1)
    assert.equal(outcome.cycle, 1)
    assert.equal(outcome.pausedByUserStop, true)
    assert.match(outcome.summaryText, /\*\*圆桌讨论已暂停\*\*（第 1 周期 · 第 1 轮）/)
    assert.doesNotMatch(outcome.summaryText, /等待你的拍板/)

    const lastSnap = h.snapshots[h.snapshots.length - 1]!
    assert.equal(lastSnap.roundtable?.stage, 'paused_for_user')
    assert.equal(lastSnap.roundtable?.blindOpeningRevealed, true, 'must reveal blind opening posts on mid-round pause')
    const round1Post = lastSnap.posts.find((p) => p.round === 1 && p.agent === 'arch')
    assert.ok(round1Post, 'first member blind post must be preserved')
    assert.equal(round1Post.blindHidden, false)
    assert.match(round1Post.text, /事件溯源与读写分离/)
  })

  it('stops cleanly during Round 2 cross-exam via handleStop(clientMessageId)', async () => {
    const workspaceDir = makeTempDir('rt-stop-r2-')
    const manager = new RoundtableManager()
    let memberTurnSeq = 0
    let round2StartedResolve!: () => void
    const round2Started = new Promise<void>((r) => {
      round2StartedResolve = r
    })

    const h = createStopHarness({
      peerId: 'peer-r2',
      workspaceDir,
      onDelegateTask: async (input, controls) => {
        if (input.delegationGuardOwnerKey?.includes(':planner-')) {
          return {
            kind: 'completed',
            ok: true,
            timedOut: false,
            runId: 'plan-r2',
            output: JSON.stringify({
              briefing: '摸排完成',
              rationale: '两席交锋',
              recommendedRoundsPerCycle: 3,
              members: [
                { name: 'arch', displayName: '架构师', model: 'antigravity-gemini-4-neon', stance: '架构' },
                { name: 'risk', displayName: '风控官', model: 'gpt-6.2-astra', stance: '风控' },
              ],
            }),
          }
        }
        memberTurnSeq += 1
        if (memberTurnSeq <= 2) {
          return {
            kind: 'completed',
            ok: true,
            timedOut: false,
            runId: `r1-${memberTurnSeq}`,
            output: `[tag: position] 第 1 轮盲投 ${memberTurnSeq}`,
          }
        }
        round2StartedResolve()
        await new Promise<void>((resolve) => {
          controls.onInterrupt(() => resolve())
        })
        return {
          kind: 'rejected',
          httpStatus: 409,
          message: 'USER_CANCELLED',
          failureClass: 'cancelled',
          cancelled: true,
        }
      },
    })

    const cmid = 'cmid-stop-cross-003'
    const { frame, out } = makeFrameAndOut(h.sessionKey, h.peerId, cmid, '数据库分库分表方案')
    const turnPromise = executeRoundtableInboundTurn({
      nextDurableEventOrdinal: () => takeDurableEventOrdinal(h.session),
      host: h.inboundHost,
      frame,
      agent: makeAgentDef(workspaceDir),
      session: h.session,
      sessionKey: h.sessionKey,
      finalText: '数据库分库分表方案',
      turnOpts: makeTurnOpts(cmid),
      out,
      manager,
    })

    await round2Started
    const stopOk = await handleStop.call(h.wsHost, {
      type: 'inbound.control.stop',
      channel: 'webchat',
      peer: { id: h.peerId, kind: 'dm' },
      clientMessageId: cmid,
    })
    assert.equal(stopOk, true)

    const outcome = await turnPromise
    assert.equal(outcome.stage, 'paused_for_user')
    assert.equal(outcome.round, 2)
    assert.equal(outcome.cycle, 1)
    assert.equal(outcome.pausedByUserStop, true)
    assert.match(outcome.summaryText, /\*\*圆桌讨论已暂停\*\*（第 1 周期 · 第 2 轮）/)
    const finalFrame = h.delivered[h.delivered.length - 1]
    assert.ok(finalFrame && finalFrame.isFinal === true && finalFrame.blocks.length === 0)
    assert.equal(h.session._activeClientTurnCount, 0)
    assert.equal(lookupRecentTerminal(h.session, cmid), 'interrupted')
  })

  it('aborts immediately without starting roundtable when pre-start stop fence is already set', async () => {
    const workspaceDir = makeTempDir('rt-prestart-')
    const manager = new RoundtableManager()
    let delegateInvoked = false

    const h = createStopHarness({
      peerId: 'peer-prestart',
      workspaceDir,
      onDelegateTask: async () => {
        delegateInvoked = true
        return { kind: 'completed', ok: true, timedOut: false, runId: 'never', output: '' }
      },
    })

    const cmid = 'cmid-prestart-004'
    // Stop arrives BEFORE executeRoundtableInboundTurn acquires beginExternalTurn
    await handleStop.call(h.wsHost, {
      type: 'inbound.control.stop',
      channel: 'webchat',
      peer: { id: h.peerId, kind: 'dm' },
      clientMessageId: cmid,
    })

    const { frame, out } = makeFrameAndOut(h.sessionKey, h.peerId, cmid, '不应启动的圆桌')
    const outcome = await executeRoundtableInboundTurn({
      nextDurableEventOrdinal: () => takeDurableEventOrdinal(h.session),
      host: h.inboundHost,
      frame,
      agent: makeAgentDef(workspaceDir),
      session: h.session,
      sessionKey: h.sessionKey,
      finalText: '不应启动的圆桌',
      turnOpts: makeTurnOpts(cmid),
      out,
      manager,
    })

    assert.equal(delegateInvoked, false, 'pre-start stopped turn must never launch delegates')
    assert.equal(manager.getBySessionKey(h.sessionKey), undefined, 'must not register a roundtable session')
    assert.equal(outcome.stage, 'paused_for_user')
    assert.equal(h.delivered.length, 1, 'must emit only the terminal empty frame')
    assert.equal(h.delivered[0]!.isFinal, true)
    assert.deepEqual(h.delivered[0]!.blocks, [])
    assert.equal(h.session._runningClientMessageId, undefined)
    assert.equal(h.session._activeClientTurnCount, 0)
    assert.equal(h.session._lastClientTurnOutcome, 'errored')
    assert.equal(lookupRecentTerminal(h.session, cmid), 'interrupted')
  })
})

describe('OCV5-1130 gatewayExecutors delegate abort penetration', () => {
  it('wakes queued _delegateQueueWaiters entry and maps failureClass=cancelled on rejected outcome', async () => {
    const waiters = new Map<string, () => void>()
    const interruptedParents: string[] = []
    let waiterAborted = false
    let queuedReadyResolve!: () => void
    const queuedReady = new Promise<void>((r) => {
      queuedReadyResolve = r
    })

    const executors = createGatewayRoundtableExecutors({
      host: {
        _delegateQueueWaiters: waiters,
        _interruptDelegationsForParent: (key) => {
          interruptedParents.push(key)
          return false
        },
        _runDelegateTask: async (input) => {
          await new Promise<void>((resolve) => {
            waiters.set(input.sessionKey!, () => {
              waiterAborted = true
              resolve()
            })
            queuedReadyResolve()
          })
          return {
            kind: 'rejected',
            httpStatus: 503,
            message: 'delegate 排队等待已被中断(用户停止)',
            failureClass: 'cancelled',
          }
        },
        sessions: {
          interrupt: () => false,
        },
      },
      roundtableId: 'rt_queue_abort',
      parentAgentId: 'main',
    })

    const ctrl = new AbortController()
    const promise = executors.runPlannerTurn({
      model: 'antigravity-gemini-4-neon',
      prompt: 'plan',
      readOnly: true,
      signal: ctrl.signal,
      workspaceDir: '/tmp',
      parentSessionKey: 'agent:main:webchat:dm:parent',
    })

    await queuedReady
    ctrl.abort('user_stop')
    const res = await promise

    assert.equal(waiterAborted, true, 'must wake queued delegate waiter immediately')
    assert.equal(waiters.size, 0, 'must remove woken waiter from map')
    assert.equal(res.ok, false)
    assert.equal(res.cancelled, true, 'rejected with failureClass=cancelled must report cancelled=true')
    assert.equal(interruptedParents.length, 1)
    assert.match(interruptedParents[0]!, /^agent:main:delegate:roundtable:rt-rt_queue_abort-planner-/)
  })

  it('catches preflight race window when abort fires before sessionKey registers in sessions', async () => {
    let registeredKey: string | null = null
    let sessionInterrupted = false
    let resolveDelegate!: () => void

    const executors = createGatewayRoundtableExecutors({
      host: {
        _runDelegateTask: async (input) => {
          // Simulate preflight latency before child session registers in SessionManager
          await new Promise((r) => setTimeout(r, 35))
          registeredKey = input.sessionKey!
          await new Promise<void>((resolve) => {
            resolveDelegate = resolve
          })
          return {
            kind: 'rejected',
            httpStatus: 409,
            message: 'USER_CANCELLED',
            failureClass: 'cancelled',
            cancelled: true,
          }
        },
        sessions: {
          interrupt: (key) => {
            if (registeredKey && key === registeredKey) {
              sessionInterrupted = true
              resolveDelegate()
              return true
            }
            return false
          },
        },
      },
      roundtableId: 'rt_preflight_abort',
      parentAgentId: 'main',
    })

    const ctrl = new AbortController()
    const promise = executors.runPlannerTurn({
      model: 'antigravity-gemini-4-neon',
      prompt: 'plan',
      readOnly: true,
      signal: ctrl.signal,
      workspaceDir: '/tmp',
      parentSessionKey: 'agent:main:webchat:dm:parent',
    })

    // Abort immediately while _runDelegateTask is still in preflight (before registeredKey is set)
    ctrl.abort('user_stop')
    const res = await promise
    assert.equal(sessionInterrupted, true, 'bounded retry must interrupt session once preflight registers it')
    assert.equal(res.cancelled, true)
  })

  it('OCV5-1185 B6 + Advisory: resumes cleanly after user stop in same session via real acquireDelegateRoutesAndBilling + acquireDelegateRemoteLane and serializes slotGroupId & parentSpanYielded', async () => {
    const workspaceDir = makeTempDir('rt-b6-resume-')
    const coordinator = getDefaultSlotYieldCoordinator()
    const ensurePayloads: Array<Record<string, unknown>> = []
    const releasePayloads: Array<Record<string, unknown>> = []
    let ensureCounter = 0

    const mockFetcher = (async (url: string, init?: { body?: string }) => {
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      if (String(url).endsWith(DELEGATE_REMOTE_LANE_ENSURE_PATH)) {
        ensureCounter += 1
        ensurePayloads.push(parsedBody)
        const reqModel =
          typeof parsedBody.model === 'string'
            ? parsedBody.model
            : 'antigravity-gemini-4-neon-remote'
        const isCodex = reqModel.startsWith('gpt-')
        const engine = isCodex ? 'codex' : 'antigravity'
        const reply = {
          canonicalModel: reqModel,
          engine,
          executionBackend: {
            kind: 'remote-driver-v4',
            version: 4,
            engineId: engine,
            authorityEngine: engine,
            driverId: engine,
            driverVersion: '1.0.0',
            sessionKey: parsedBody.sessionKey,
            operationId: '11111111-1111-4111-8111-111111111111',
            generation: String(ensureCounter),
            profileId: 'prof-rt-1',
            authEpoch: 'ep-1',
          },
          modelAuthority: {
            authority: 'auth-env-test',
            lease: 'lease-env-test',
          },
          executionDescriptor: {
            canonicalModel: reqModel,
            contextWindow: 1_000_000,
            capabilityZero: false,
            supportsThinking: true,
            supportsVision: true,
            supportedEfforts: ['medium', 'high'],
          },
          turnKey: String(ensureCounter).padStart(64, 'a'),
          billingRequestId: `bill-${ensureCounter}`,
          dispatchId: `22222222-2222-4222-8222-${String(ensureCounter).padStart(12, '0')}`,
          ownerId: `delegate-remote:42:${ensureCounter}`,
          leaseEpoch: 1,
        }
        return {
          statusCode: 200,
          body: Readable.from([Buffer.from(JSON.stringify(reply), 'utf8')]),
        }
      }
      if (String(url).endsWith(DELEGATE_REMOTE_LANE_RELEASE_PATH)) {
        releasePayloads.push(parsedBody)
        return {
          statusCode: 200,
          body: Readable.from([Buffer.from(JSON.stringify({ released: true, state: 'released' }), 'utf8')]),
        }
      }
      throw new Error(`unexpected url: ${url}`)
    }) as unknown as NonNullable<Parameters<typeof acquireDelegateRemoteLane>[0]['fetcher']>

    let round1FirstFinishedResolve!: () => void
    const round1FirstFinished = new Promise<void>((r) => {
      round1FirstFinishedResolve = r
    })
    let round1SecondHoldingResolve!: () => void
    const round1SecondHolding = new Promise<void>((r) => {
      round1SecondHoldingResolve = r
    })
    let round1SeatCount = 0
    let allowStopHold = true

    const acquireDeps = {
      isDelegateSmEnabled: () => false,
      DELEGATE_LEASE_HEARTBEAT_MS: 30_000,
      DELEGATE_LEASE_HEARTBEAT_MAX_BEATS: 480,
      registerDelegateTraceWait: () => ({ isAborted: () => false, close: () => {} }),
      mintDelegateTrace: async () => ({ traceId: 'tr-rt-b6' }),
      acquireDelegateRemoteLane: (args: Parameters<typeof acquireDelegateRemoteLane>[0]) =>
        acquireDelegateRemoteLane({
          ...args,
          env: {
            OPENCLAUDE_V3_MASTER_BASE_URL: 'http://127.0.0.1:19999',
            OPENCLAUDE_V3_CONTAINER_TOKEN: 'container-secret-b6',
          },
          fetcher: mockFetcher,
        }),
      shouldMintDelegateGrokRoute: () => false,
      delegateGrokMintModelId: () => undefined,
      shouldAdmitDelegateEngineBilling: () => false,
    } as unknown as DelegateRuntimeDeps

    const h = createStopHarness({
      peerId: 'peer-b6-resume',
      workspaceDir,
      onDelegateTask: async (input, controls) => {
        const childSessionKey = input.sessionKey!
        if (input.delegationGuardOwnerKey?.includes(':planner-')) {
          return {
            kind: 'completed',
            ok: true,
            timedOut: false,
            runId: 'plan-b6',
            output: JSON.stringify({
              briefing: '验证点停后同会话回复续跑',
              rationale: '双席远端池续跑回归验证',
              recommendedRoundsPerCycle: 1,
              members: [
                { name: 'arch', displayName: '架构席', model: 'antigravity-gemini-4-neon', stance: '架构' },
                { name: 'risk', displayName: '风控席', model: 'gpt-6.2-astra', stance: '风控' },
              ],
            }),
            actualModel: 'antigravity-gemini-4-neon-remote',
            costUsd: 0.01,
          }
        }

        const canonicalRemoteModel =
          input.model === 'gpt-6.2-astra' ? 'gpt-6-luna-remote' : 'antigravity-gemini-4-neon-remote'
        const acquireHost = {
          sessions: h.sm,
          log: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} },
          deps: { config: makeConfigStub() },
          _releaseDelegateSlot: () => {},
          _shuttingDown: false,
        } as unknown as DelegateRuntimeHost

        const acquired = await acquireDelegateRoutesAndBilling(acquireHost, acquireDeps, {
          input: { ...input, traceId: input.traceId ?? 'tr-rt-b6' },
          sessionKey: childSessionKey,
          progressRunId: `prog-${childSessionKey}`,
          delegatedAgent: makeAgentDef(workspaceDir),
          execAgent: { ...makeAgentDef(workspaceDir), model: canonicalRemoteModel },
          delegateExec: {
            canonicalModel: canonicalRemoteModel,
            engine: input.model === 'gpt-6.2-astra' ? 'codex' : 'antigravity',
          } as never,
          requestedModel: canonicalRemoteModel,
          explicitTaskboardAgentMatch: false,
          parentClientSessionId: h.peerId,
          delegateParent: { billingParentTurnKey: 'b'.repeat(64) } as never,
          slotOpts: {} as never,
          refundMemberQuota: () => {},
          unregister: () => {},
          cancelledBeforeSpawn: {
            kind: 'rejected',
            httpStatus: 409,
            message: 'delegate cancelled before spawn',
            failureClass: 'cancelled',
            cancelled: true,
          },
        })
        if (!acquired.ok) return acquired.result

        if (allowStopHold && !input.delegationGuardOwnerKey?.includes(':judge-')) {
          round1SeatCount += 1
          if (round1SeatCount === 1) {
            await acquired.bundle.remoteLaneLease?.release({
              outcome: 'completed',
              releaseLane: true,
            })
            setTimeout(() => round1FirstFinishedResolve(), 5)
            return {
              kind: 'completed',
              ok: true,
              timedOut: false,
              runId: 'm-b6-1',
              output: '[tag: position] 第一周期架构盲投观点',
              actualModel: canonicalRemoteModel,
              sessionKey: childSessionKey,
              costUsd: 0.01,
            }
          }
          let interrupted = false
          await new Promise<void>((resolve) => {
            controls.onInterrupt(() => {
              interrupted = true
              resolve()
            })
            round1SecondHoldingResolve()
          })
          if (interrupted) {
            await acquired.bundle.remoteLaneLease?.release({
              outcome: 'interrupted',
              releaseLane: true,
            })
            return {
              kind: 'rejected',
              httpStatus: 409,
              message: 'USER_CANCELLED',
              failureClass: 'cancelled',
              cancelled: true,
            }
          }
        }

        await acquired.bundle.remoteLaneLease?.release({
          outcome: 'completed',
          releaseLane: true,
        })
        if (input.delegationGuardOwnerKey?.includes(':judge-')) {
          return {
            kind: 'completed',
            ok: true,
            timedOut: false,
            runId: 'j-b6',
            output: JSON.stringify({
              verdict: 'CONVERGED',
              reason: '续跑周期成员已正常发言并收敛',
              whiteboard: {
                consensus: ['新执行代次隔离旧取消态已生效'],
                conflicts: [],
                decisionsNeeded: [],
                nextFocus: [],
                summary: '续跑成功',
              },
              resolutionTitle: 'B6 续跑验证决议',
              resolutionSummary: '点停后同会话回复正常获准远端槽位并完成决议',
              resolutionSections: {
                conclusion: '通过',
                rationaleAndTradeoffs: '执行代次隔离迟到取消',
                actionPlan: '合入修复',
                risksAndVerification: '真实调用链单测验证',
              },
            }),
            actualModel: canonicalRemoteModel,
            costUsd: 0.01,
          }
        }
        return {
          kind: 'completed',
          ok: true,
          timedOut: false,
          runId: 'm-b6-resumed',
          output: '[tag: position] 已在用户点停后续跑的新周期成功获准远端委派并发言！',
          actualModel: canonicalRemoteModel,
          sessionKey: childSessionKey,
          costUsd: 0.02,
        }
      },
    })

    // 1. Start initial Roundtable turn -> enters Round 1 seats via real acquireDelegateRemoteLane
    const manager = new RoundtableManager()
    const turn1 = makeTurnOpts('msg-b6-turn1')
    const f1 = makeFrameAndOut(h.sessionKey, h.peerId, 'msg-b6-turn1', '讨论高可用架构容错方案')
    const turn1Promise = executeRoundtableInboundTurn({
      nextDurableEventOrdinal: () => takeDurableEventOrdinal(h.session),
      host: h.inboundHost,
      frame: f1.frame,
      agent: makeAgentDef(workspaceDir),
      session: h.session,
      sessionKey: h.sessionKey,
      finalText: '讨论高可用架构容错方案',
      turnOpts: turn1,
      out: f1.out,
      manager,
    })

    await Promise.all([round1FirstFinished, round1SecondHolding])
    assert.equal(ensurePayloads.length, 2, 'Round 1 two seats must hit remote-lane ensure endpoint')
    assert.equal(ensurePayloads[0]!.slotGroupSessionKey, h.sessionKey)
    assert.match(String(ensurePayloads[0]!.slotGroupId ?? ''), /^sg-rt-/)
    assert.equal(ensurePayloads[0]!.parentSpanYielded, true, 'Advisory: outbound JSON must serialize parentSpanYielded=true')

    const activeRt = manager.getBySessionKey(h.sessionKey)
    assert.ok(activeRt, 'RoundtableSession must be active on sessionKey')
    const gen1RootTurnId = activeRt.rootTurnId
    assert.equal(activeRt.getExecutionGeneration(), 1)

    // 2. User clicks Stop (`handleStop`) -> cancels gen1 rootTurnId & pauses roundtable
    const stopOk = await handleStop.call(h.wsHost, {
      type: 'inbound.control.stop',
      channel: 'webchat',
      peer: { id: h.peerId, kind: 'dm' },
      clientMessageId: 'msg-b6-turn1',
    })
    assert.equal(stopOk, true)
    const stoppedOutcome = await turn1Promise
    assert.equal(stoppedOutcome.stage, 'paused_for_user')
    assert.equal(activeRt.getStage(), 'paused_for_user')
    assert.equal(coordinator.isRootTurnCancelled(gen1RootTurnId), true)
    assert.ok(releasePayloads.some((p) => p.outcome === 'interrupted'))

    // 3. Same-session user reply resumes Roundtable (`resumeFromUserMessage` -> `startAdditionalCycle`)
    allowStopHold = false
    const turn2 = makeTurnOpts('msg-b6-turn2')
    const f2 = makeFrameAndOut(h.sessionKey, h.peerId, 'msg-b6-turn2', '请聚焦方案 B 继续完成发言与裁决')

    // Inject a late stale cancel targeting gen 1 right before/during resume to prove generation isolation
    const turn2Promise = executeRoundtableInboundTurn({
      nextDurableEventOrdinal: () => takeDurableEventOrdinal(h.session),
      host: h.inboundHost,
      frame: f2.frame,
      agent: makeAgentDef(workspaceDir),
      session: h.session,
      sessionKey: h.sessionKey,
      finalText: '请聚焦方案 B 继续完成发言与裁决',
      turnOpts: turn2,
      out: f2.out,
      manager,
    })
    coordinator.cancelRootTurn(gen1RootTurnId, 'late_stale_stop_from_gen1')
    const resumedOutcome = await turn2Promise
    assert.equal(resumedOutcome.stage, 'concluded')

    // 2 seats in gen1 + (2 seats + 1 judge) in gen2 = 5 remote-pool lane acquisitions total!
    assert.equal(
      ensurePayloads.length,
      5,
      'resumed cycle seats and judge must all pass acquireDelegateRoutesAndBilling without hitting stale cancelled state',
    )
    for (const payload of ensurePayloads.slice(2)) {
      assert.equal(payload.parentSpanYielded, true)
      assert.match(String(payload.slotGroupId ?? ''), /^sg-rt-/)
    }
    assert.ok(activeRt.getExecutionGeneration() >= 2)
    assert.notEqual(activeRt.rootTurnId, gen1RootTurnId)

    const memberPostsAfterResume = activeRt
      .getPosts()
      .filter((p) => p.cycle === 2 && p.text.includes('新周期成功获准远端委派并发言'))
    assert.equal(memberPostsAfterResume.length, 2, 'both members must successfully speak and post in resumed cycle')
    assert.equal(activeRt.getStage(), 'concluded')
  })

  it('calls sessions.interrupt(key, "system") on timeout abort, maps failureClass=timeout (never USER_CANCELLED), and preserves usage', async () => {
    const interruptCalls: Array<{ key: string; reason?: string }> = []
    let resolveDelegate!: () => void

    const executors = createGatewayRoundtableExecutors({
      host: {
        _runDelegateTask: async (input) => {
          await new Promise<void>((resolve) => {
            resolveDelegate = resolve
          })
          return {
            kind: 'completed',
            ok: false,
            output: '',
            error: '本轮因系统调度中断。',
            timedOut: false,
            cancelled: true,
            runId: 'run-timeout-1',
            sessionKey: input.sessionKey,
            tokensIn: 2400,
            tokensOut: 350,
            costUsd: 0.024,
          }
        },
        sessions: {
          interrupt: (key, reason) => {
            interruptCalls.push({ key, reason })
            resolveDelegate?.()
            return true
          },
        },
      },
      roundtableId: 'rt_timeout_sys',
      parentAgentId: 'main',
    })

    const member = {
      name: 'critic',
      displayName: '风险审查',
      model: 'gpt-6.2-astra',
      family: 'openai',
      agentId: 'main',
      status: 'waiting' as const,
      joinedAtRound: 1,
      turnsCompleted: 0,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
    }

    // 1) Mid-flight timeout abort must interrupt with 'system' and preserve usage without USER_CANCELLED
    const ctrl = new AbortController()
    const promise = executors.runMemberTurn({
      member,
      prompt: 'audit',
      readOnly: true,
      signal: ctrl.signal,
      workspaceDir: '/tmp',
      parentSessionKey: 'agent:main:webchat:dm:parent',
    })
    await new Promise((r) => setTimeout(r, 10))
    ctrl.abort('member_turn_timeout')
    const res = await promise

    assert.equal(interruptCalls.length, 1)
    assert.equal(interruptCalls[0]!.reason, 'system', 'timeout abort must call sessions.interrupt(..., "system"), never "user"')
    assert.equal(res.ok, false)
    assert.equal(res.cancelled, false)
    assert.equal(res.timedOut, true)
    assert.equal(res.failureClass, 'timeout')
    assert.equal(res.error, ROUNDTABLE_MEMBER_TIMEOUT_ERROR)
    assert.doesNotMatch(res.error ?? '', /USER_CANCELLED/)
    assert.equal(res.tokensIn, 2400)
    assert.equal(res.tokensOut, 350)
    assert.equal(res.costUsd, 0.024)

    // 2) Pre-aborted timeout signal returns failureClass=timeout and cancelled=false (never USER_CANCELLED)
    const preAborted = new AbortController()
    preAborted.abort('planner_turn_timeout')
    const earlyRes = await executors.runPlannerTurn({
      model: 'antigravity-gemini-4-neon',
      prompt: 'plan',
      readOnly: true,
      signal: preAborted.signal,
      workspaceDir: '/tmp',
      parentSessionKey: 'agent:main:webchat:dm:parent',
    })
    assert.equal(earlyRes.ok, false)
    assert.equal(earlyRes.cancelled, false)
    assert.equal(earlyRes.timedOut, true)
    assert.equal(earlyRes.failureClass, 'timeout')
    assert.doesNotMatch(earlyRes.error ?? '', /USER_CANCELLED/)
  })
})

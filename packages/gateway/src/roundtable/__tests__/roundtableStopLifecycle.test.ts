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
import type { OutboundMessage, SwarmSnapshot } from '@openclaude/protocol'
import type { AgentDef, OpenClaudeConfig } from '@openclaude/storage'
import type { RunDelegateInput } from '../../delegatePolicy.js'
import type { DelegateTaskResult } from '../../delegate/runtimeTypes.js'
import type { ExtendedInboundMessage, ExtractedTurnOptions, InboundDispatchHost } from '../../inbound/types.js'
import { OutboundRingBuffer } from '../../outboundRing.js'
import { lookupRecentTerminal, SessionManager, type AgentSession } from '../../sessionManager.js'
import { handleStop, type WsConnectionHost } from '../../wsFrameDelivery.js'
import {
  createGatewayRoundtableExecutors,
  executeRoundtableInboundTurn,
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
    safeConversationMode: 'default',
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
    assert.equal(outcome.stage, 'paused_for_user')
    assert.equal(outcome.round, 0)
    assert.equal(outcome.cycle, 1)
    assert.equal(outcome.pausedByUserStop, true)
    assert.match(outcome.summaryText, /\*\*圆桌讨论已暂停\*\*（会前摸排阶段）/)
    assert.doesNotMatch(outcome.summaryText, /等待你的拍板/)
    assert.doesNotMatch(outcome.summaryText, /第 0 轮/)

    const textFrames = h.delivered.flatMap((m) =>
      m.blocks.filter((b): b is Extract<typeof b, { kind: 'text' }> => b.kind === 'text').map((b) => b.text),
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
    assert.match(interruptedParents[0]!, /^agent:main:delegate:rt-rt_queue_abort-planner-/)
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
})

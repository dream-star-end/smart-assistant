import { persistServerAuthoredTurnOutcome } from '../../sessionTurnOutcome.js'
import { failClosedOnRunningCasMiss } from '../../turnDispatchInbox.js'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { SWARM_BOARD_TOOL_NAME, type OutboundMessage, type SwarmSnapshot } from '@openclaude/protocol'
import { type AgentDef, getTurnDispatchByDispatchId } from '@openclaude/storage'
import type { ExtendedInboundMessage, ExtractedTurnOptions, InboundDispatchHost } from '../../inbound/types.js'
import { OutboundRingBuffer } from '../../outboundRing.js'
import type { RunDelegateInput } from '../../delegatePolicy.js'
import { beginExternalTurnFlow, type ExternalTurnDeps } from '../../session/externalTurn.js'
import type { AgentSession } from '../../sessionTypes.js'
import {
  attachDispatchContext,
  attachDispatchReceiptSender,
  runDurableDispatchAdmission,
  type DispatchTurnContext,
} from '../../turnDispatchInbox.js'
import {
  setV3MasterSinkSingleton,
  type V3MasterSink,
  type V3MasterSinkPayload,
} from '../../v3MasterSink.js'
import { executeRoundtableInboundTurn } from '../inboundBridge.js'
import { RoundtableManager } from '../roundtableManager.js'
import {
  buildRoundtableSwarmToolEntry,
  persistRoundtableTurn,
  persistSidebandRoundtableConclusion,
} from '../turnPersistence.js'

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function makeAgentDef(cwd: string): AgentDef {
  return {
    id: 'main',
    name: 'Main',
    model: 'deepseek-v4-flash',
    cwd,
    tools: [],
  } as unknown as AgentDef
}

function makeSession(sessionKey: string, peerId: string, cwd: string): AgentSession {
  return {
    sessionKey,
    agentId: 'main',
    channel: 'webchat',
    peerId,
    userId: '2506',
    model: 'deepseek-v4-flash',
    workspaceCwd: cwd,
    lock: Promise.resolve(),
    turns: 0,
    totalCostUSD: 0,
    startedAt: Date.now(),
    lastUsedAt: Date.now(),
    runner: {
      isRunning: false,
      interrupt: () => false,
      shutdown: async () => {},
    },
  } as unknown as AgentSession
}

function makeHarness(opts: {
  peerId: string
  workspaceDir: string
  onDelegateTask: (input: RunDelegateInput) => Promise<unknown>
}) {
  const sessionKey = `agent:main:webchat:dm:${opts.peerId}`
  const session = makeSession(sessionKey, opts.peerId, opts.workspaceDir)
  const delivered: OutboundMessage[] = []
  const ring = new OutboundRingBuffer()
  const preStartStops = new Set<string>()
  const log = {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  }

  const externalDeps: ExternalTurnDeps = {
    getResumeMapId: () => undefined,
    trackPersistence: () => {},
    persistServerAuthoredTurn: async () => true,
    forgetResumeEntry: () => {},
    saveResumeMap: () => {},
    isRuntimeRecycleDraining: () => false,
    ownsPromptQueueExecutionFence: () => true,
    beginClientTurn: (s) => {
      s._activeClientTurnCount = (s._activeClientTurnCount ?? 0) + 1
    },
    endClientTurn: (s, outcome) => {
      s._activeClientTurnCount = Math.max(0, (s._activeClientTurnCount ?? 1) - 1)
      s._lastClientTurnOutcome = outcome
    },
    hasQueueExecutionSession: () => false,
    hasQueueExecutionKey: () => false,
    hasDispatchFenceKey: () => false,
    addQueueExecution: () => {},
    deleteQueueExecution: () => {},
  }

  const sessions = {
    persistServerAuthoredTurnOutcome,
    beginExternalTurn: (
      s: AgentSession,
      turnOpts?: { queueTurn?: boolean; clientMessageId?: string },
    ) => beginExternalTurnFlow(externalDeps, s, turnOpts),
    interrupt: () => false,
    interruptClientTurn: (key: string, cmid: string) => {
      if (key !== sessionKey || session._runningClientMessageId !== cmid) return false
      session._externalTurnAbort?.abort('user_stop')
      return true
    },
    consumePreStartStop: (peerId: string, cmid: string) => {
      const k = `${peerId}:${cmid}`
      if (!preStartStops.has(k)) return false
      preStartStops.delete(k)
      return true
    },
    drainPendingAgentGroups: () => [],
  }

  const inboundHost = {
    _failClosedOnRunningCasMiss: failClosedOnRunningCasMiss,
    sessions,
    log,
    _runLog: {
      start: () => ({ id: 'run-1' }),
      complete: () => {},
    },
    _outboundRing: ring,
    _recordRingEvictions: () => {},
    _promptQueueLifecycleByFrame: new WeakMap(),
    _promptQueueExecutionFenceByFrame: new WeakMap(),
    _updateWechatIdempotency: () => {},
    _getAgentsConfig: async () => ({ agents: [makeAgentDef(opts.workspaceDir)] }),
    _runDelegateTask: (input: RunDelegateInput) =>
      opts.onDelegateTask(input),
    _delegateQueueWaiters: new Map(),
    _interruptDelegationsForParent: () => false,
    deps: { config: { defaults: { model: 'deepseek-v4-flash' } } },
    deliver: (msg: OutboundMessage) => {
      delivered.push(msg)
    },
  } as unknown as InboundDispatchHost

  return { sessionKey, session, delivered, inboundHost, preStartStops }
}

function makeFrameAndOut(sessionKey: string, peerId: string, cmid: string, text: string) {
  const frame: ExtendedInboundMessage = {
    type: 'inbound.message',
    idempotencyKey: `idem-${cmid}`,
    channel: 'webchat',
    peer: { id: peerId, kind: 'dm' },
    content: { text },
    clientMessageId: cmid,
    ts: Date.now(),
    _userId: '2506',
  }
  const out: OutboundMessage & { _userId?: string } = {
    type: 'outbound.message',
    sessionKey,
    channel: 'webchat',
    peer: { id: peerId, kind: 'dm' },
    blocks: [],
    isFinal: false,
    clientMessageId: cmid,
    traceId: `trace-${cmid}`,
    _userId: '2506',
  }
  const turnOpts: ExtractedTurnOptions = {
    activeUserId: '2506',
    effectiveAgent: makeAgentDef('/tmp'),
    safeClientMessageId: cmid,
    safeRequestId: undefined,
    safeModel: 'deepseek-v4-flash',
    safeEffortLevel: 'medium',
    safeWorkspaceMode: null,
    safeCodexRoute: null,
    safeGrokRoute: null,
    safeZcodeRoute: null,
    safeAntigravityRoute: null,
    safeServiceTier: null,
    safeModelSwitchId: undefined,
    safeExpertTeam: undefined,
    safeRoundtableHandoff: undefined,
    inboundCollabMode: 'team',
    swarmMode: false,
    effectiveToolsets: undefined,
  }
  return { frame, out, turnOpts }
}

describe('Roundtable durable turn dispatch and reload persistence (OCV5-1130)', () => {
  it('activates turnDispatchInbox to running, persists SwarmBoard + summary to v3MasterSink before isFinal, and avoids orphan inboxReject', async () => {
    const workspaceDir = makeTempDir('rt-durable-')
    const manager = new RoundtableManager()
    const persistedPayloads: V3MasterSinkPayload[] = []
    const receiptStates: string[] = []
    let persistedBeforeFinal = false

    const runTag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const peerId = `web-rt-durable-${runTag}`
    let plannerBlocks: RunDelegateInput['onPlannerBlock']
    const h = makeHarness({
      peerId,
      workspaceDir,
      onDelegateTask: async (input) => {
        if (input.delegationGuardOwnerKey?.includes(':planner-')) {
          plannerBlocks = input.onPlannerBlock
          plannerBlocks?.({ kind: 'text', text: '进' })
          plannerBlocks?.({ kind: 'text', text: '展：我先核对文档要求。\n' })
          plannerBlocks?.({ kind: 'tool_use', blockId: 'read-1', toolName: 'Read', partial: true, messageId: 'child' })
          plannerBlocks?.({ kind: 'tool_use', blockId: 'read-1', toolName: 'Read', inputJson: { path: 'doc.md' } })
          plannerBlocks?.({ kind: 'tool_result', toolUseBlockId: 'read-1', toolName: 'Read', isError: false, output: '文档要求' })
          plannerBlocks?.({ kind: 'text', text: '{"members":[' })
          plannerBlocks?.({ kind: 'text', text: '"INTERNAL"]}' })
          return {
            kind: 'completed',
            ok: true,
            timedOut: false,
            runId: 'plan-1',
            output: JSON.stringify({
              briefing: '简报：飞书 vs Outline',
              rationale: '两席分工',
              recommendedRoundsPerCycle: 1,
              members: [
                { name: 'arch', displayName: '方案架构', model: 'antigravity-gemini-4-neon', stance: '架构' },
                { name: 'risk', displayName: '风险审查', model: 'gpt-6.2-astra', stance: '风控' },
              ],
            }),
          }
        }
        assert.equal(input.onPlannerBlock, undefined, 'blind votes and judge output must stay on the board')
        if (input.delegationGuardOwnerKey?.includes(':judge-')) {
          return {
            kind: 'completed',
            ok: true,
            timedOut: false,
            runId: 'judge-1',
            output: JSON.stringify({
              verdict: 'CONVERGED',
              reason: '双方已达成一致结论',
              resolutionTitle: '选型决议：首选飞书文档',
              resolutionSummary: '5 人团队优先选择飞书文档以实现零运维与强中文检索。',
              whiteboard: {
                consensus: ['首选飞书文档'],
                conflicts: [],
                openQuestions: [],
                nextFocus: [],
              },
            }),
          }
        }
        return {
          kind: 'completed',
          ok: true,
          timedOut: false,
          runId: 'member-1',
          output: '[tag: position] 首选飞书文档，零运维且中文检索强。[已达成共识]',
        }
      },
    })

    const origDeliver = h.inboundHost.deliver
    h.inboundHost.deliver = (msg: OutboundMessage, adapter) => {
      if (msg.isFinal) {
        persistedBeforeFinal = persistedPayloads.length > 0
      }
      origDeliver(msg, adapter)
    }

    const cmid = `m-rt-durable-${runTag}`
    const dispatchId = `disp-rt-${runTag}`
    const { frame, out, turnOpts } = makeFrameAndOut(
      h.sessionKey,
      peerId,
      cmid,
      '飞书文档 vs Outline',
    )
    const dctx: DispatchTurnContext = {
      uid: '2506',
      sessionId: peerId,
      clientMessageId: cmid,
      dispatchId,
      attemptNo: 1,
      payloadHash: 'a'.repeat(64),
      billingRequestId: 'b'.repeat(32),
    }
    attachDispatchContext(frame as object, dctx)
    attachDispatchReceiptSender(dctx, (row) => {
      receiptStates.push(row.state)
    })

    const prevSink = {
      persistOrQueue: async (payload: V3MasterSinkPayload) => {
        persistedPayloads.push(payload)
        return { ok: true, queued: false }
      },
    } as unknown as V3MasterSink
    setV3MasterSinkSingleton(prevSink)

    try {
      const admission = await runDurableDispatchAdmission({
        ctx: dctx,
        sendReceipt: (row) => {
          if (row) receiptStates.push(row.state)
        },
        dispatch: async () => {
          await executeRoundtableInboundTurn({
            host: h.inboundHost,
            frame,
            agent: makeAgentDef(workspaceDir),
            session: h.session,
            sessionKey: h.sessionKey,
            finalText: '飞书文档 vs Outline',
            turnOpts,
            out,
            manager,
          })
        },
      })

      assert.equal(admission, 'executed')
      assert.ok(receiptStates.includes('queued'), 'initial queued receipt sent')
      assert.ok(receiptStates.includes('running'), 'running receipt sent when roundtable activated')

      // Inbox row MUST NOT be rejected as DISPATCH_NOT_ACCEPTED by runDurableDispatchAdmission finally!
      const inboxRow = await getTurnDispatchByDispatchId(dispatchId, 1)
      assert.ok(inboxRow, 'inbox row exists')
      assert.notEqual(inboxRow.state, 'rejected', 'roundtable turn must never be orphan-rejected')
      assert.equal(inboxRow.state, 'running')

      assert.equal(persistedBeforeFinal, true, 'turn tape must persist BEFORE isFinal frame is delivered')
      assert.equal(persistedPayloads.length, 1)
      const persisted = persistedPayloads[0]!
      assert.equal(persisted.status, 'completed')
      assert.equal(persisted.clientMessageId, cmid)
      assert.equal(persisted.dispatchId, dispatchId)
      assert.equal(persisted.attemptNo, 1)
      assert.match(persisted.text, /选型决议：首选飞书文档/)
      const blocks = h.delivered.flatMap((msg) => msg.blocks ?? [])
      const firstBoard = blocks.findIndex((b) => b.kind === 'swarm_snapshot')
      assert.deepEqual(blocks.slice(0, firstBoard).map((b) => b.kind), [
        'text', 'tool_use', 'tool_use', 'tool_result', 'text',
      ])
      const first = blocks[firstBoard]!
      assert.ok(first.kind === 'swarm_snapshot')
      assert.equal(first.snapshot.roundtable?.stage, 'opening')
      assert.ok(first.snapshot.members.length > 0)
      const liveText = blocks.filter((b) => b.kind === 'text')
      assert.match(liveText[0]!.text, /我先核对文档要求/)
      assert.match(liveText[1]!.text, /简报：飞书 vs Outline/)
      assert.match(liveText[1]!.text, /两席分工/)
      assert.doesNotMatch(persisted.text, /INTERNAL|"members"|进展：/)
      assert.equal(persisted.assistantSegments?.map((s) => s.text).join(''), persisted.text)
      assert.deepEqual(liveText.map((b) => b.text), persisted.assistantSegments?.map((s) => s.text))
      const base = `srv-${peerId}-main-t${persisted.turnIndex}`
      assert.deepEqual(liveText.map((b) => b.messageId), [`${base}-s0`, `${base}-s1`, `${base}-s2`])
      assert.ok(Array.isArray(persisted.tools) && persisted.tools.length === 2)
      const [read, boardTool] = persisted.tools
      assert.equal(read!.output, '文档要求')
      assert.deepEqual(read!.inputJson, { path: 'doc.md' })
      assert.ok(blocks[1]?.kind === 'tool_use' && blocks[1].messageId === `${base}-tool-${read!.blockId}`)
      assert.ok(boardTool)
      const [intro, findings, result] = persisted.assistantSegments!
      assert.ok(intro!.eventOrdinal! < read!.eventOrdinal! && read!.eventOrdinal! < findings!.eventOrdinal!)
      assert.ok(findings!.eventOrdinal! < boardTool.eventOrdinal! && boardTool.eventOrdinal! < result!.eventOrdinal!)
      assert.ok(boardTool.arrivedAt >= findings!.ts)
      const frameCount = h.delivered.length
      plannerBlocks?.({ kind: 'tool_use', blockId: 'late', toolName: 'Read' })
      assert.equal(h.delivered.length, frameCount)
      assert.equal(boardTool.toolName, SWARM_BOARD_TOOL_NAME)
      const toolInput = boardTool.inputJson as { snapshot?: SwarmSnapshot }
      assert.equal(toolInput.snapshot?.boardMode, 'roundtable')
      assert.equal(toolInput.snapshot?.roundtable?.stage, 'concluded')
      assert.equal(h.session._currentDispatch, undefined, 'cleared in finally')
      assert.equal(h.session._currentTurnKey, undefined, 'cleared in finally')
    } finally {
      setV3MasterSinkSingleton(null)
    }
  })

  it('persists paused Phase 0 stop as interrupted and marks blindOpeningRevealed=true when resuming from Phase 0', async () => {
    const workspaceDir = makeTempDir('rt-resume-phase0-')
    const manager = new RoundtableManager()
    const persistedPayloads: V3MasterSinkPayload[] = []
    let releasePlannerStop!: () => void
    let plannerStartedResolve!: () => void
    const plannerStarted = new Promise<void>((r) => {
      plannerStartedResolve = r
    })

    const h = makeHarness({
      peerId: 'web-rt-phase0-2',
      workspaceDir,
      onDelegateTask: async (input) => {
        if (input.delegationGuardOwnerKey?.includes(':planner-')) {
          plannerStartedResolve()
          await new Promise<void>((resolve) => {
            releasePlannerStop = resolve
          })
          return {
            kind: 'rejected',
            httpStatus: 409,
            message: 'USER_CANCELLED',
            failureClass: 'cancelled',
            cancelled: true,
          }
        }
        if (input.delegationGuardOwnerKey?.includes(':judge-')) {
          return {
            kind: 'completed',
            ok: true,
            timedOut: false,
            runId: 'judge-2',
            output: JSON.stringify({
              verdict: 'NEED_USER_DECISION',
              reason: '待主席确认',
              whiteboard: { consensus: ['飞书零运维'], conflicts: [], openQuestions: ['合规要求？'], nextFocus: [] },
            }),
          }
        }
        return {
          kind: 'completed',
          ok: true,
          timedOut: false,
          runId: 'member-2',
          output: '[tag: position] 建议首选飞书文档。',
        }
      },
    })

    setV3MasterSinkSingleton({
      persistOrQueue: async (payload: V3MasterSinkPayload) => {
        persistedPayloads.push(payload)
        return { ok: true, queued: false }
      },
    } as unknown as V3MasterSink)

    try {
      const turn1 = makeFrameAndOut(h.sessionKey, 'web-rt-phase0-2', 'm-rt-p0-1', '文档库选型')
      const p1 = executeRoundtableInboundTurn({
        host: h.inboundHost,
        frame: turn1.frame,
        agent: makeAgentDef(workspaceDir),
        session: h.session,
        sessionKey: h.sessionKey,
        finalText: '文档库选型',
        turnOpts: turn1.turnOpts,
        out: turn1.out,
        manager,
      })

      await plannerStarted
      h.inboundHost.sessions.interruptClientTurn(h.sessionKey, 'm-rt-p0-1')
      releasePlannerStop()
      const outcome1 = await p1

      assert.equal(outcome1.stage, 'paused_for_user')
      assert.equal(outcome1.round, 0)
      assert.equal(persistedPayloads.length, 1)
      assert.equal(persistedPayloads[0]!.status, 'interrupted')
      assert.equal(persistedPayloads[0]!.tools, undefined)
      assert.ok(h.delivered.every((msg) => !msg.blocks?.some((b) => b.kind === 'swarm_snapshot')))
      assert.match(persistedPayloads[0]!.text, /\*\*圆桌讨论已暂停\*\*（会前摸排阶段）/)

      // Resume from paused Phase 0 — Round 1 runs as open cross-exam, so blindOpeningRevealed MUST be true!
      const turn2 = makeFrameAndOut(h.sessionKey, 'web-rt-phase0-2', 'm-rt-p0-2', '继续讨论')
      const outcome2 = await executeRoundtableInboundTurn({
        host: h.inboundHost,
        frame: turn2.frame,
        agent: makeAgentDef(workspaceDir),
        session: h.session,
        sessionKey: h.sessionKey,
        finalText: '继续讨论',
        turnOpts: turn2.turnOpts,
        out: turn2.out,
        manager,
      })
      assert.equal(outcome2.stage, 'paused_for_user')
      assert.equal(persistedPayloads.length, 2)
      const snap2 = (persistedPayloads[1]!.tools?.[0]?.inputJson as { snapshot?: SwarmSnapshot } | undefined)?.snapshot
      assert.equal(snap2?.roundtable?.blindOpeningRevealed, true, 'resuming from Phase 0 must not leave Round 1 marked blind')

      // Sideband conclude must also persist SwarmBoard + resolution summary to v3MasterSink
      const pausedSession = manager.getBySessionKey(h.sessionKey)!
      const concludeRes = await pausedSession.conclude({ note: '拍板选飞书' })
      assert.equal(concludeRes.ok, true)
      assert.equal(persistedPayloads.length, 3, 'sideband conclude must persist concluded turn')
      assert.equal(persistedPayloads[2]!.status, 'completed')
      assert.equal(persistedPayloads[2]!.clientMessageId, undefined)
      const snap3 = (persistedPayloads[2]!.tools?.[0]?.inputJson as { snapshot?: SwarmSnapshot } | undefined)?.snapshot
      assert.equal(snap3?.roundtable?.stage, 'concluded')
    } finally {
      setV3MasterSinkSingleton(null)
    }
  })

  it('persists explicit usageTotals and falls back to snapshot.members aggregation in persistRoundtableTurn & persistSidebandRoundtableConclusion', async () => {
    const workspaceDir = makeTempDir('rt-usage-totals-')
    const persistedPayloads: V3MasterSinkPayload[] = []
    const h = makeHarness({
      peerId: `web-rt-usage-${Date.now()}`,
      workspaceDir,
      onDelegateTask: async () => ({ kind: 'completed', ok: true, timedOut: false, runId: 'r', output: '' }),
    })

    const concludedSnap: SwarmSnapshot = {
      swarmId: 'rt-usage-1',
      title: '费用透传验证',
      phase: 'completed',
      boardMode: 'roundtable',
      revision: 5,
      updatedAt: Date.now(),
      startedAt: Date.now() - 10_000,
      members: [
        {
          name: 'arch',
          role: 'worker',
          status: 'waiting',
          stepCount: 2,
          unreadCount: 0,
          inputTokens: 1200,
          outputTokens: 450,
          costUsd: 0.025,
        },
        {
          name: 'risk',
          role: 'worker',
          status: 'waiting',
          stepCount: 2,
          unreadCount: 0,
          inputTokens: 800,
          outputTokens: 350,
          costUsd: 0.015,
        },
      ],
      channels: [{ name: 'roundtable', memberCount: 2, postCount: 4 }],
      posts: [],
      totalPosts: 4,
      roundtable: {
        roundtableId: 'rt-usage-1',
        stage: 'concluded',
        round: 2,
        cycle: 1,
        roundsPerCycle: 3,
        maxCycles: 3,
        blindOpeningRevealed: true,
        totalCostUsd: 0.04,
      },
    }

    const entry = buildRoundtableSwarmToolEntry(concludedSnap, Date.now() - 5000, 1)
    assert.equal(entry.output, '圆桌「费用透传验证」 · 2 成员 · 已结案 · 4 条讨论')

    setV3MasterSinkSingleton({
      persistOrQueue: async (payload: V3MasterSinkPayload) => {
        persistedPayloads.push(payload)
        return { ok: true, queued: false }
      },
    } as unknown as V3MasterSink)

    try {
      // 1. Explicit usageTotals passed to persistRoundtableTurn
      await persistRoundtableTurn({
        host: h.inboundHost,
        session: h.session,
        sessionKey: h.sessionKey,
        reservation: {
          turnIndex: 1,
          turnKey: 'a'.repeat(64),
          messageId: 'srv-usage-1',
          cancelledBeforeStart: false,
          durableEnabled: true,
        },
        userText: '费用测试',
        assistantText: '决议正文',
        status: 'completed',
        snapshot: concludedSnap,
        turnStartedAt: Date.now() - 5000,
        model: 'deepseek-v4-flash',
        usageTotals: {
          cost: 0.088,
          inputTokens: 3000,
          outputTokens: 1200,
        },
      })

      assert.equal(persistedPayloads.length, 1)
      const usage1 = persistedPayloads[0]!.usage as Record<string, unknown>
      assert.equal(usage1.inputTokens, 3000)
      assert.equal(usage1.outputTokens, 1200)
      assert.equal(usage1.totalTokens, 4200)
      assert.equal(usage1.cost, 0.088)

      // 2. Fallback aggregation from snapshot.members when usageTotals omitted
      await persistRoundtableTurn({
        host: h.inboundHost,
        session: h.session,
        sessionKey: h.sessionKey,
        reservation: {
          turnIndex: 2,
          turnKey: 'b'.repeat(64),
          messageId: 'srv-usage-2',
          cancelledBeforeStart: false,
          durableEnabled: true,
        },
        userText: '兜底聚合',
        assistantText: '决议正文2',
        status: 'completed',
        snapshot: concludedSnap,
        turnStartedAt: Date.now() - 5000,
      })

      assert.equal(persistedPayloads.length, 2)
      const usage2 = persistedPayloads[1]!.usage as Record<string, unknown>
      assert.equal(usage2.inputTokens, 2000)
      assert.equal(usage2.outputTokens, 800)
      assert.equal(usage2.totalTokens, 2800)
      assert.equal(usage2.cost, 0.04)

      // 3. Explicit usageTotals passed to persistSidebandRoundtableConclusion
      const sidebandRes = await persistSidebandRoundtableConclusion({
        host: h.inboundHost,
        session: h.session,
        sessionKey: h.sessionKey,
        snapshot: concludedSnap,
        summaryText: '旁路结案摘要',
        model: 'deepseek-v4-flash',
        usageTotals: {
          cost: 0.1234,
          inputTokens: 5000,
          outputTokens: 2500,
          totalTokens: 7500,
        },
      })
      assert.equal(sidebandRes.outcome, 'acked')
      assert.equal(persistedPayloads.length, 3)
      const usage3 = persistedPayloads[2]!.usage as Record<string, unknown>
      assert.equal(usage3.inputTokens, 5000)
      assert.equal(usage3.outputTokens, 2500)
      assert.equal(usage3.totalTokens, 7500)
      assert.equal(usage3.cost, 0.1234)
    } finally {
      setV3MasterSinkSingleton(null)
    }
  })
})

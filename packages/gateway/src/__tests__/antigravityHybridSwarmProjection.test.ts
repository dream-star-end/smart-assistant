/**
 * Antigravity hybrid swarm projection tests (OCV5-1209):
 *   1. `turnPreamble.prepareSwarmAndTurnPayload` marks parent session swarm-active on ON
 *      and clears stale projected delegates on OFF.
 *   2. Pure cross-family delegate projection via `turnLifecycle` (`ensureSwarmWatcher`,
 *      live `swarm_snapshot` emissions, `commitTerminalSwarmBoard` durable `SwarmBoard`
 *      persistence without native `swarmWatcher` activity, and zero post duplication).
 *   3. Hybrid native Antigravity + cross-family delegate projection (including native
 *      delta ticks interleaved with delegate activity/completion updates, monotonic
 *      revisions, and clean terminal settlement without duplicate posts).
 *   4. Local native swarm directive includes hybrid `delegate_task` / `delegate_tasks`
 *      + `memberName` + `workspace:"share"` guidance while keeping remote directive clean.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { SWARM_BOARD_TOOL_NAME, isSwarmSnapshot, type SwarmSnapshot } from '@openclaude/protocol'
import {
  clearProjectedDelegatesForParent,
  finishProjectedDelegateMember,
  hasProjectedDelegatesForParent,
  mergeProjectedDelegatesIntoSwarmSnapshot,
  subscribeProjectedDelegatesForParent,
  isParentSessionSwarmActive,
  markParentSessionSwarmActive,
  startProjectedDelegateMember,
  updateProjectedDelegateActivity,
} from '../delegate/swarmProjection.js'
import {
  commitTerminalSwarmBoard,
  ensureSwarmWatcher,
  stopSwarmWatcher,
  type AntigravityLifecycleHost,
} from '../engine/antigravity/turnLifecycle.js'
import type { TurnContext } from '../engine/antigravity/types.js'
import { applyAntigravitySwarmTurnDirective } from '../engine/antigravitySwarmDirective.js'
import type { EngineEvent } from '../engine/engineEvents.js'
import { prepareSwarmAndTurnPayload, type SwarmTurnContext } from '../inbound/turnPreamble.js'

const COORD_CONV = '11111111-2222-4333-8444-555555555555'
const NATIVE_WORKER_CONV = '66666666-7777-4888-8999-aaaaaaaaaaaa'

function makeTestLifecycleFixture(opts: {
  sessionKey: string
  brainDir: string
  model?: string
}): {
  ctx: TurnContext
  host: AntigravityLifecycleHost
  events: EngineEvent[]
  snapshots: SwarmSnapshot[]
} {
  const events: EngineEvent[] = []
  const snapshots: SwarmSnapshot[] = []
  let ordinal = 0
  const ctx = {
    startedAt: Date.now() - 500,
    terminal: false,
    abandoned: false,
    interrupted: false,
    sawResult: false,
    procClosed: false,
    proc: { pid: 12345 },
    conversationId: COORD_CONV,
    requestedConversationId: null,
    resumedLaunch: false,
    model: opts.model ?? 'antigravity-gemini-4-neon',
    projection: { sessionBrainDir: opts.brainDir },
    tools: new Map(),
    swarmWatcher: null,
    unregisterSwarmWake: null,
    unregisterProjectedDelegates: null,
    projectedSessionKey: null,
    swarmBlockId: null,
    swarmEventOrdinal: undefined,
    swarmCommitted: false,
    lastEmittedSwarmSnapshot: null,
    workerUsageDelta: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0 },
    params: {
      readOnly: false,
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
      nextDurableEventOrdinal: () => {
        ordinal += 1
        return ordinal
      },
      onEvent: (ev: EngineEvent) => {
        events.push(ev)
        if (ev.kind === 'block' && ev.block.kind === 'swarm_snapshot') {
          snapshots.push(structuredClone(ev.block.snapshot))
        }
      },
    },
  } as unknown as TurnContext

  const host = {
    delegates: {
      has: hasProjectedDelegatesForParent,
      merge: mergeProjectedDelegatesIntoSwarmSnapshot,
      subscribe: subscribeProjectedDelegatesForParent,
    },
    sessionKey: opts.sessionKey,
    deliveryDeps: {},
    getTimingHooks: () => ({ swarmWatcher: { pollMs: 60_000 } }),
    ensureSwarmWatcher: (c: TurnContext, id: string) => ensureSwarmWatcher(c, id, host),
    stopKeepalive: () => {},
    commitTerminalSwarmBoard: (c: TurnContext, phase: any, o: any) =>
      commitTerminalSwarmBoard(c, phase, o, host.delegates),
    reapTurnProcessGroupBounded: async () => true,
    commitNativeId: () => {},
    emitAdapterEvent: () => {},
    getActive: () => ctx,
    clearActiveIf: () => {},
    getDrain: async () => {},
    markActivity: () => {},
    injectSwarmDirective: (async () => ({ ok: true })) as any,
    renewRouteLease: (async () => ({ ok: true })) as any,
  } as unknown as AntigravityLifecycleHost

  return { ctx, host, events, snapshots }
}

test('OCV5-1209: prepareSwarmAndTurnPayload toggles parent swarm-active state and clears stale projections on OFF', async () => {
  const sessionKey = 'agent:main:webchat:dm:ocv5-1209-preamble'
  clearProjectedDelegatesForParent(sessionKey)
  try {
    const fakeHost: any = {
      log: { info: () => {}, warn: () => {} },
      _ensureRemoteSwarmRuntime: () => null,
    }
    const fakeSession: any = { workspaceCwd: process.cwd() }
    const fakeAgent: any = { id: 'main', cwd: process.cwd() }
    const fakeFrame: any = { _antigravitySwarmAllowedModels: ['antigravity-gemini-4-neon'] }
    const onSwarmCtx: SwarmTurnContext = {
      effectiveModelForSwarm: 'antigravity-gemini-4-neon',
      isAntigravityTurn: true,
      isRemoteAntigravity: false,
      boundSwarmConversationId: undefined,
      topLevelCollabEligible: true,
      effectiveSwarmMode: true,
      swarmRequested: true,
      isAntigravitySwarmActive: true,
      effectiveCollabMode: 'swarm',
      teamMode: false,
    }

    await prepareSwarmAndTurnPayload({
      host: fakeHost,
      frame: fakeFrame,
      agent: fakeAgent,
      session: fakeSession,
      sessionKey,
      finalText: '启动跨家族蜂群任务',
      rawUserText: '启动跨家族蜂群任务',
      safeEffortLevel: undefined,
      savedMedia: [],
      turnAuthority: undefined,
      swarmCtx: onSwarmCtx,
    })

    assert.equal(isParentSessionSwarmActive(sessionKey), true)
    assert.equal(fakeSession._swarmRequiredFamily, 'google')
    for (const optIn of [true, 'true', false]) {
      const turn = await prepareSwarmAndTurnPayload({
        host: fakeHost, agent: fakeAgent, session: fakeSession, sessionKey,
        frame: { ...fakeFrame, swarmAllowCrossFamily: optIn, _antigravitySwarmAllowedModels: [
          'antigravity-gemini-4-neon', 'antigravity-claude-opus-5.5',
        ] },
        finalText: '继续', rawUserText: '继续', safeEffortLevel: undefined,
        savedMedia: [], turnAuthority: undefined, swarmCtx: onSwarmCtx,
      })
      assert.equal(fakeSession._swarmRequiredFamily, optIn === true ? undefined : 'google')
      assert.equal(turn.finalText.includes('混合跨家族编排'), optIn === true)
      assert.equal(turn.finalText.includes('跨家族调用已关闭'), optIn !== true)
      assert.equal(turn.antigravitySwarmCompactionCtx?.availableLocalSwarmModels?.length, optIn === true ? 2 : 1)
    }
    const started = startProjectedDelegateMember({
      parentSessionKey: sessionKey,
      runId: 'run-preamble-1',
      targetAgentId: 'coding-assistant',
      model: 'gpt-6.2-astra',
      goal: '实现解析模块',
    })
    assert.ok(started)
    assert.equal(hasProjectedDelegatesForParent(sessionKey), true)

    const offSwarmCtx: SwarmTurnContext = {
      ...onSwarmCtx,
      effectiveSwarmMode: false,
      swarmRequested: false,
      isAntigravitySwarmActive: false,
      effectiveCollabMode: 'solo',
    }
    await prepareSwarmAndTurnPayload({
      host: fakeHost,
      frame: fakeFrame,
      agent: fakeAgent,
      session: fakeSession,
      sessionKey,
      finalText: '普通单兵追问',
      rawUserText: '普通单兵追问',
      safeEffortLevel: undefined,
      savedMedia: [],
      turnAuthority: undefined,
      swarmCtx: offSwarmCtx,
    })

    assert.equal(isParentSessionSwarmActive(sessionKey), false)
    assert.equal(fakeSession._swarmRequiredFamily, undefined)
    assert.equal(hasProjectedDelegatesForParent(sessionKey), false)
  } finally {
    clearProjectedDelegatesForParent(sessionKey)
  }
})

test('OCV5-1209: pure cross-family delegate swarm streams live swarm_snapshot frames and commits terminal SwarmBoard without post duplication', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-hybrid-pure-delegate-'))
  const sessionKey = 'agent:main:webchat:dm:ocv5-1209-pure-delegate'
  clearProjectedDelegatesForParent(sessionKey)
  markParentSessionSwarmActive(sessionKey, true)
  try {
    const { ctx, host, snapshots } = makeTestLifecycleFixture({
      sessionKey,
      brainDir,
      model: 'antigravity-gemini-4-carbon',
    })

    ensureSwarmWatcher(ctx, COORD_CONV, host)
    assert.equal(typeof ctx.unregisterProjectedDelegates, 'function')
    assert.equal(ctx.projectedSessionKey, sessionKey)
    assert.equal(snapshots.length, 0)

    // 1. Start cross-family GPT delegate member
    startProjectedDelegateMember({
      parentSessionKey: sessionKey,
      runId: 'run-pure-1',
      memberName: 'gpt-author',
      targetAgentId: 'coding-assistant',
      model: 'gpt-6.2-astra',
      effort: 'xhigh',
      goal: '重构跨家族网关投影并补齐测试',
      workspaceMode: 'share',
      workspacePath: '/tmp/wt-gpt-author',
      workspaceBranch: 'swarm/gpt-author',
      now: 1_000,
    })
    assert.equal(snapshots.length, 1)
    assert.equal(isSwarmSnapshot(snapshots[0]), true)
    assert.equal(snapshots[0]!.swarmId, COORD_CONV)
    assert.equal(snapshots[0]!.phase, 'running')
    assert.deepEqual(
      snapshots[0]!.members.map((m) => `${m.name}:${m.status}:${m.model ?? ''}`),
      ['coordinator:working:antigravity-gemini-4-carbon', 'gpt-author:working:gpt-6.2-astra'],
    )
    assert.equal(snapshots[0]!.posts.length, 1)
    assert.match(snapshots[0]!.posts[0]!.text, /^@gpt-author /)

    // 2. Activity update emits updated snapshot without duplicating brief post
    updateProjectedDelegateActivity({
      parentSessionKey: sessionKey,
      runId: 'run-pure-1',
      activity: '编辑 swarmProjection.ts',
      stepIncrement: 3,
      toolCallIncrement: 2,
      inputTokens: 4_200,
      outputTokens: 900,
      now: 2_000,
    })
    assert.equal(snapshots.length, 2)
    assert.ok(snapshots[1]!.revision > snapshots[0]!.revision)
    assert.equal(snapshots[1]!.posts.length, 1)
    const authorLive = snapshots[1]!.members.find((m) => m.name === 'gpt-author')
    assert.equal(authorLive?.activity, '编辑 swarmProjection.ts')
    assert.equal(authorLive?.stepCount, 3)

    // 3. Finish delegate -> adds [done] post (#2)
    finishProjectedDelegateMember({
      parentSessionKey: sessionKey,
      runId: 'run-pure-1',
      ok: true,
      output: '已完成全部投影逻辑与单测',
      now: 3_000,
    })
    assert.equal(snapshots.length, 3)
    assert.ok(snapshots[2]!.revision > snapshots[1]!.revision)
    assert.equal(snapshots[2]!.posts.length, 2)
    assert.match(snapshots[2]!.posts[1]!.text, /^\[done\] @coordinator /)

    // 4. Commit terminal SwarmBoard even though native swarmWatcher had zero native disk activity
    assert.equal(ctx.swarmWatcher?.hasTurnActivity(), false)
    commitTerminalSwarmBoard(ctx, 'completed', { emitEvent: true, readDisk: true }, host.delegates)
    assert.equal(ctx.unregisterProjectedDelegates, null)
    assert.equal(ctx.swarmCommitted, true)
    assert.equal(snapshots.length, 4)

    const terminalSnap = snapshots[3]!
    assert.equal(isSwarmSnapshot(terminalSnap), true)
    assert.equal(terminalSnap.phase, 'completed')
    assert.ok(terminalSnap.revision > snapshots[2]!.revision)
    assert.equal(terminalSnap.posts.length, 2, 'terminal commit must NOT duplicate projected posts')
    assert.equal(terminalSnap.totalPosts, 2)
    assert.ok(terminalSnap.members.every((m) => m.status === 'waiting'))

    const durableEntry = [...ctx.tools.values()].find((t) => t.toolName === SWARM_BOARD_TOOL_NAME)
    assert.ok(durableEntry, 'durable SwarmBoard tool entry must be persisted onto ctx.tools')
    assert.equal(durableEntry.completed, true)
    const persistedSnap = (durableEntry.inputJson as { snapshot?: SwarmSnapshot })?.snapshot
    assert.equal(persistedSnap?.phase, 'completed')
    assert.equal(persistedSnap?.posts.length, 2)

    // 5. Post-commit delegate updates must NOT emit onto the already-committed turn
    startProjectedDelegateMember({
      parentSessionKey: sessionKey,
      runId: 'run-late',
      memberName: 'late-worker',
      targetAgentId: 'coding-assistant',
      model: 'deepseek-v4-flash',
      goal: '迟到任务',
      now: 4_000,
    })
    assert.equal(snapshots.length, 4)
  } finally {
    clearProjectedDelegatesForParent(sessionKey)
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('OCV5-1209: hybrid native + cross-family delegate swarm merges native delta ticks and projected updates monotonically without duplicating posts', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-hybrid-mixed-swarm-'))
  const sessionKey = 'agent:main:webchat:dm:ocv5-1209-mixed-swarm'
  clearProjectedDelegatesForParent(sessionKey)
  markParentSessionSwarmActive(sessionKey, true)
  try {
    const swarmDir = path.join(brainDir, COORD_CONV, '.system_generated', 'swarm')
    const workerLogDir = path.join(brainDir, NATIVE_WORKER_CONV, '.system_generated', 'logs')
    await mkdir(swarmDir, { recursive: true })
    await mkdir(workerLogDir, { recursive: true })

    await writeFile(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: '跨家族混合攻坚',
        members: {
          coordinator: {
            conversation_id: COORD_CONV,
            role: 'coordinator',
            model: 'gemini-4-neon-high',
            last_read_seq: 1,
            killed: false,
          },
          'native-scout': {
            conversation_id: NATIVE_WORKER_CONV,
            role: 'worker',
            model: 'gemini-4-hydrogen-medium',
            last_read_seq: 1,
            killed: false,
          },
        },
      }),
    )
    const post1 = JSON.stringify({
      seq: 1,
      agent: 'coordinator',
      channel: 'main',
      text: '@native-scout 盘点现有调用方',
      time: '2026-12-12T01:00:00.000Z',
    })
    const post2 = JSON.stringify({
      seq: 2,
      agent: 'native-scout',
      channel: 'main',
      text: '@coordinator [done] 已完成调用方盘点',
      time: '2026-12-12T01:01:00.000Z',
    })
    await writeFile(path.join(swarmDir, 'board.jsonl'), `${post1}\n${post2}\n`)
    await writeFile(
      path.join(workerLogDir, 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE' })}\n`,
    )

    const { ctx, host, snapshots } = makeTestLifecycleFixture({
      sessionKey,
      brainDir,
      model: 'antigravity-gemini-4-neon',
    })

    // 1. Start watcher -> emits initial native snapshot (2 members, 2 posts)
    ensureSwarmWatcher(ctx, COORD_CONV, host)
    assert.equal(snapshots.length, 1)
    assert.equal(snapshots[0]!.title, '跨家族混合攻坚')
    assert.equal(snapshots[0]!.posts.length, 2)

    // 2. Launch two cross-family delegates in parallel (GPT author + Kimi auditor)
    startProjectedDelegateMember({
      parentSessionKey: sessionKey,
      runId: 'run-hybrid-gpt',
      memberName: 'gpt-writer',
      targetAgentId: 'coding-assistant',
      model: 'gpt-6.2-astra',
      goal: '实现核心补丁',
      workspaceMode: 'share',
      workspaceBranch: 'swarm/gpt-writer',
      now: 10_000,
    })
    startProjectedDelegateMember({
      parentSessionKey: sessionKey,
      runId: 'run-hybrid-auditor',
      memberName: 'kimi-auditor',
      targetAgentId: 'code-reviewer',
      model: 'k3.1-pro',
      goal: '独立跨家族安全审计',
      now: 10_500,
    })

    const afterDelegatesStart = snapshots.at(-1)!
    assert.equal(isSwarmSnapshot(afterDelegatesStart), true)
    assert.deepEqual(
      afterDelegatesStart.members.map((m) => m.name),
      ['coordinator', 'native-scout', 'gpt-writer', 'kimi-auditor'],
    )
    assert.equal(
      afterDelegatesStart.members.find((m) => m.name === 'kimi-auditor')?.role,
      'verifier',
    )
    // 2 native posts + 2 projected briefs = 4 posts (remapped seqs 1..4)
    assert.deepEqual(
      afterDelegatesStart.posts.map((p) => p.seq),
      [1, 2, 3, 4],
    )

    // 3. Native board appends post #3 -> watcher emits a delta tick internally;
    //    turnLifecycle must merge against the full native snapshot so #1..#2 stay intact
    //    and projected briefs become seq #4..#5 without duplication!
    const post3 = JSON.stringify({
      seq: 3,
      agent: 'coordinator',
      channel: 'main',
      text: '@native-scout 收到盘点结果',
      time: '2026-12-12T01:02:00.000Z',
    })
    await writeFile(path.join(swarmDir, 'board.jsonl'), `${post1}\n${post2}\n${post3}\n`)
    ctx.swarmWatcher!.kick()

    const afterNativeDelta = snapshots.at(-1)!
    assert.equal(isSwarmSnapshot(afterNativeDelta), true)
    assert.equal(afterNativeDelta.postsMode, 'full')
    assert.deepEqual(
      afterNativeDelta.posts.map((p) => p.seq),
      [1, 2, 3, 4, 5],
    )

    // 4. Finish both cross-family delegates -> adds 2 [done] posts (total 3 + 4 = 7 posts)
    finishProjectedDelegateMember({
      parentSessionKey: sessionKey,
      runId: 'run-hybrid-gpt',
      ok: true,
      output: '核心补丁完成',
      now: 12_000,
    })
    finishProjectedDelegateMember({
      parentSessionKey: sessionKey,
      runId: 'run-hybrid-auditor',
      ok: true,
      output: '跨家族审计零阻塞',
      now: 12_500,
    })

    // 5. Commit terminal SwarmBoard and verify strictly monotonic revisions & zero duplicate posts
    commitTerminalSwarmBoard(ctx, 'completed', { emitEvent: true, readDisk: true }, host.delegates)
    stopSwarmWatcher(ctx)
    assert.equal(ctx.unregisterProjectedDelegates, null)

    for (let i = 1; i < snapshots.length; i += 1) {
      assert.ok(
        snapshots[i]!.revision > snapshots[i - 1]!.revision,
        `revision must increase strictly (${snapshots[i - 1]!.revision} -> ${snapshots[i]!.revision})`,
      )
    }

    const finalSnap = snapshots.at(-1)!
    assert.equal(finalSnap.phase, 'completed')
    assert.deepEqual(
      finalSnap.posts.map((p) => p.seq),
      [1, 2, 3, 4, 5, 6, 7],
    )
    assert.equal(finalSnap.totalPosts, 7)
    assert.deepEqual(
      finalSnap.members.map((m) => `${m.name}:${m.status}`),
      ['coordinator:waiting', 'native-scout:waiting', 'gpt-writer:waiting', 'kimi-auditor:waiting'],
    )

    const durableEntry = [...ctx.tools.values()].find((t) => t.toolName === SWARM_BOARD_TOOL_NAME)
    assert.ok(durableEntry)
    const persisted = (durableEntry.inputJson as { snapshot?: SwarmSnapshot })?.snapshot
    assert.equal(persisted?.posts.length, 7)
    assert.equal(persisted?.members.length, 4)
  } finally {
    clearProjectedDelegatesForParent(sessionKey)
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('OCV5-1209: local native swarm directive includes hybrid cross-family delegate_task/delegate_tasks + memberName guidance', () => {
  const localFresh = applyAntigravitySwarmTurnDirective({
    allowCrossFamily: true,
    finalText: '混合模型并行实现与跨家族审计',
    rawUserText: '混合模型并行实现与跨家族审计',
    isAntigravityTurn: true,
    isRemoteAntigravity: false,
    swarmMode: true,
    hasHistoricalSwarm: false,
    availableLocalSwarmModels: ['antigravity-gemini-4-neon'],
  })
  assert.equal(localFresh.mode, 'on')
  assert.ok(localFresh.text.includes('gpt-6.3-astra'))
  assert.ok(localFresh.text.includes('deepseek-v4-flash'))
  assert.ok(localFresh.text.includes('MiniMax-M4'))
  assert.ok(localFresh.text.includes('kimi-k3'))
  assert.ok(localFresh.text.includes('pi-gemini-*'))
  assert.ok(localFresh.text.includes('delegate_tasks'))
  assert.ok(localFresh.text.includes('memberName'))
  assert.ok(localFresh.text.includes('workspace:"share"'))
  assert.ok(localFresh.text.includes('SwarmBoard'))

  const localResumed = applyAntigravitySwarmTurnDirective({
    allowCrossFamily: true,
    finalText: '继续下一轮',
    rawUserText: '继续下一轮',
    isAntigravityTurn: true,
    isRemoteAntigravity: false,
    swarmMode: true,
    hasHistoricalSwarm: true,
    availableLocalSwarmModels: ['antigravity-gemini-4-neon'],
  })
  assert.ok(localResumed.text.includes('memberName'))
  assert.ok(localResumed.text.length < localFresh.text.length * 0.6)

  const remoteFresh = applyAntigravitySwarmTurnDirective({
    finalText: '远端任务',
    rawUserText: '远端任务',
    isAntigravityTurn: true,
    isRemoteAntigravity: true,
    swarmMode: true,
    hasHistoricalSwarm: false,
  })
  assert.ok(!remoteFresh.text.includes('混合跨家族编排'))
  const enabled = applyAntigravitySwarmTurnDirective({
    allowCrossFamily: true, finalText: '远端任务', rawUserText: '远端任务',
    isAntigravityTurn: true, isRemoteAntigravity: true, swarmMode: true, hasHistoricalSwarm: false,
  })
  assert.match(enabled.text, /delegate_tasks.*memberName.*同一蜂群看板/)
})

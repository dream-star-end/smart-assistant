import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, it } from 'node:test'
import type { SwarmTurnContext } from '../../inbound/turnPreamble.js'
import { handleInternalSwarmCommand } from '../../routes/swarmCommandRoute.js'
import {
  RoundtableManager,
  RoundtableSession,
  shouldInterceptRoundtableTurn,
  type RoundtableMember,
} from '../index.js'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'rt-route-'))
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

function makeMockReq(body: unknown, userId = 'u1'): IncomingMessage {
  const raw = typeof body === 'string' ? body : JSON.stringify(body)
  const req = Readable.from([Buffer.from(raw, 'utf8')]) as unknown as IncomingMessage
  req.method = 'POST'
  req.headers = { 'x-openclaude-user-id': userId }
  return req
}

function makeMockRes(): {
  res: ServerResponse
  status: () => number
  json: () => Record<string, unknown>
} {
  let code = 0
  let body = ''
  const headers = new Map<string, string>()
  const res = {
    get statusCode() {
      return code
    },
    set statusCode(v: number) {
      code = v
    },
    setHeader(k: string, v: string) {
      headers.set(k.toLowerCase(), String(v))
    },
    end(chunk?: string | Buffer) {
      if (chunk) body += chunk.toString()
    },
  } as unknown as ServerResponse
  return {
    res,
    status: () => code,
    json: () => JSON.parse(body || '{}') as Record<string, unknown>,
  }
}

function makePausedSession(
  workspaceDir: string,
  sessionId = 'sess-rt-1',
  hooks?: {
    onSnapshot?: (snap: import('@openclaude/protocol').SwarmSnapshot) => void
    onControlConcluded?: (
      outcome: import('../types.js').RoundtableTurnOutcome,
      snap: import('@openclaude/protocol').SwarmSnapshot,
    ) => void
  },
): RoundtableSession {
  const members: RoundtableMember[] = [
    {
      name: 'architect',
      displayName: '方案架构',
      model: 'antigravity-gemini-4-neon',
      family: 'google',
      agentId: 'main',
      status: 'waiting',
      joinedAtRound: 1,
      turnsCompleted: 0,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
    },
    {
      name: 'critic',
      displayName: '风险审查',
      model: 'gpt-6.2-astra',
      family: 'openai',
      agentId: 'main',
      status: 'waiting',
      joinedAtRound: 1,
      turnsCompleted: 0,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
    },
  ]
  return new RoundtableSession({
    roundtableId: 'rt_ctrl_01',
    sessionKey: `agent:main:webchat:dm:${sessionId}`,
    sessionId,
    topic: '测试圆桌控制面',
    workspaceDir,
    parentAgentId: 'main',
    roundsPerCycle: 1,
    members,
    callbacks: {
      onSnapshot: (snap) => hooks?.onSnapshot?.(snap),
      onControlConcluded: (outcome, snap) => hooks?.onControlConcluded?.(outcome, snap),
    },
    runMemberTurn: async (input) => ({
      ok: true,
      output: `[tag: position] ${input.member.name} 回复`,
    }),
    runJudgeTurn: async () => ({
      ok: true,
      output: JSON.stringify({
        verdict: 'NEED_USER_DECISION',
        reason: '等待主席决策',
        whiteboard: {
          consensus: ['基础共识'],
          conflicts: [],
          decisionsNeeded: ['选择方案 A 或 B'],
          nextFocus: [],
          summary: '待拍板',
        },
      }),
    }),
  })
}

describe('swarmCommandRoute roundtable control plane', () => {
  it('handles add_member, steer, terminate, next_round, conclude and rejects forbidden fields', async () => {
    const workspaceDir = makeTempDir()
    const manager = new RoundtableManager()
    let pausedSnapshotCount = 0
    let concludedDeliveries = 0
    let lastConcludedSummary = ''
    const session = makePausedSession(workspaceDir, 'sess-rt-1', {
      onSnapshot: () => {
        pausedSnapshotCount += 1
      },
      onControlConcluded: (outcome, snap) => {
        concludedDeliveries += 1
        lastConcludedSummary = outcome.summaryText
        assert.equal(snap.roundtable?.stage, 'concluded')
      },
    })
    manager.register(session)
    await session.runInitial()
    assert.equal(session.getStage(), 'paused_for_user')
    const snapshotsBeforeControl = pausedSnapshotCount

    const url = new URL('http://127.0.0.1/internal/swarm/command/sess-rt-1')
    const invoke = async (body: unknown) => {
      const mock = makeMockRes()
      await handleInternalSwarmCommand(makeMockReq(body), mock.res, url, {
        verifyAuth: () => true,
        getRoundtableManager: () => manager,
      })
      return { status: mock.status(), body: mock.json() }
    }

    // Reject brainDir override
    const forbidden = await invoke({ action: 'steer', target: 'all', message: 'hi', brainDir: '/tmp' })
    assert.equal(forbidden.status, 400)
    assert.equal(forbidden.body.code, 'FORBIDDEN_FIELD')

    // Reject disallowed model on add_member (returns Chinese actionable message)
    const badModel = await invoke({ action: 'add_member', model: 'box-api-claude-opus-5-5' })
    assert.equal(badModel.status, 400)
    assert.equal(badModel.body.code, 'INVALID_MODEL')
    assert.match(String(badModel.body.error), /暂不支持作为圆桌席位/)

    // add_member accepts Moonshot/Kimi (k3.1-pro)
    const addedKimi = await invoke({
      action: 'add_member',
      model: 'k3.1-pro',
      name: 'kimi-reviewer',
      displayName: 'Kimi 评审',
      stance: '关注长上下文细节',
      triggerTurn: false,
    })
    assert.equal(addedKimi.status, 200)
    assert.equal(addedKimi.body.ok, true)
    assert.equal(addedKimi.body.action, 'add_member')
    assert.equal((addedKimi.body.member as { model?: string } | undefined)?.model, 'k3.1-pro')

    // add_member valid
    const added = await invoke({
      action: 'add_member',
      model: 'MiniMax-M4',
      name: 'product',
      displayName: '产品经理',
      stance: '关注用户转化率',
      triggerTurn: false,
    })
    assert.equal(added.status, 200)
    assert.equal(added.body.ok, true)
    assert.equal(added.body.action, 'add_member')
    assert.equal(added.body.roundtableId, 'rt_ctrl_01')
    assert.equal(added.body.triggeredTurn, false)

    // steer
    const steered = await invoke({
      action: 'steer',
      target: 'architect',
      message: '请补充容灾预案',
    })
    assert.equal(steered.status, 200)
    assert.equal(steered.body.ok, true)
    assert.equal(steered.body.action, 'steer')
    assert.equal(steered.body.wakeDelivery, 'woken')

    // terminate + idempotent second kill
    const killed = await invoke({ action: 'terminate', memberName: 'product' })
    assert.equal(killed.status, 200)
    assert.equal(killed.body.status, 'confirmed')
    const killedAgain = await invoke({ action: 'kill', memberName: 'product' })
    assert.equal(killedAgain.status, 200)
    assert.equal(killedAgain.body.status, 'already_killed')
    assert.equal(killedAgain.body.alreadyKilled, true)

    // next_round
    const next = await invoke({ action: 'next_round', focus: '补充灰度发布方案', rounds: 1 })
    assert.equal(next.status, 200)
    assert.equal(next.body.ok, true)
    assert.equal(next.body.action, 'next_round')
    await new Promise((r) => setTimeout(r, 30))

    // conclude returns immediately as non-blocking accepted and finishes via sideband callback
    const concluded = await invoke({ action: 'conclude', note: '按方案 A 推进' })
    assert.equal(concluded.status, 200)
    assert.equal(concluded.body.ok, true)
    assert.equal(concluded.body.action, 'conclude')
    assert.equal(concluded.body.status, 'concluding')
    assert.equal(concluded.body.accepted, true)
    for (let i = 0; i < 40 && concludedDeliveries === 0; i++) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.ok(pausedSnapshotCount > snapshotsBeforeControl, 'paused control ops must emit live snapshots')
    assert.equal(concludedDeliveries, 1, 'paused conclude must emit final summary text delivery')
    assert.match(lastConcludedSummary, /圆桌讨论已达成决议/)

    // Subsequent conclude after completion is idempotent and returns concluded + resolutionPath
    const concludedAgain = await invoke({ action: 'conclude' })
    assert.equal(concludedAgain.status, 200)
    assert.equal(concludedAgain.body.ok, true)
    assert.equal(concludedAgain.body.status, 'concluded')
    assert.equal(typeof concludedAgain.body.resolutionPath, 'string')
  })

  it('deduplicates concurrent conclude commands so slow judge never spawns multiple judges or blocks HTTP', async () => {
    const workspaceDir = makeTempDir()
    const manager = new RoundtableManager()
    let judgeCalls = 0
    let concludeDeliveries = 0
    let releaseJudge!: () => void
    const judgeGate = new Promise<void>((resolve) => {
      releaseJudge = resolve
    })

    const members: RoundtableMember[] = [
      {
        name: 'architect',
        displayName: '方案架构',
        model: 'antigravity-gemini-4-neon',
        family: 'google',
        agentId: 'main',
        status: 'waiting',
        joinedAtRound: 1,
        turnsCompleted: 0,
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
      },
    ]
    const session = new RoundtableSession({
      roundtableId: 'rt_ctrl_conclude_dedup',
      sessionKey: 'agent:main:webchat:dm:sess-rt-dedup',
      sessionId: 'sess-rt-dedup',
      topic: '测试并发拍板结案防重入',
      workspaceDir,
      parentAgentId: 'main',
      roundsPerCycle: 1,
      members,
      callbacks: {
        onSnapshot: () => {},
        onControlConcluded: () => {
          concludeDeliveries += 1
        },
      },
      runMemberTurn: async () => ({ ok: true, output: '[tag: position] 架构建议' }),
      runJudgeTurn: async () => {
        judgeCalls += 1
        if (judgeCalls === 1) {
          return {
            ok: true,
            output: JSON.stringify({
              verdict: 'NEED_USER_DECISION',
              reason: '等待主席决策',
              whiteboard: {
                consensus: ['先跑主路径'],
                conflicts: [],
                decisionsNeeded: ['是否拍板'],
                nextFocus: [],
                summary: '待主席拍板',
              },
            }),
          }
        }
        // Slow final judge (simulating multi-minute real judge run)
        await judgeGate
        return {
          ok: true,
          output: JSON.stringify({
            verdict: 'CONVERGED',
            reason: '主席已拍板',
            resolutionTitle: '最终决议',
            resolutionSummary: '按方案 A 推进',
            whiteboard: {
              consensus: ['按方案 A 推进'],
              conflicts: [],
              decisionsNeeded: [],
              nextFocus: [],
              summary: '已结案',
            },
          }),
        }
      },
    })
    manager.register(session)
    await session.runInitial()
    assert.equal(session.getStage(), 'paused_for_user')
    assert.equal(judgeCalls, 1)

    const url = new URL('http://127.0.0.1/internal/swarm/command/sess-rt-dedup')
    const invoke = async (body: unknown) => {
      const mock = makeMockRes()
      await handleInternalSwarmCommand(makeMockReq(body), mock.res, url, {
        verifyAuth: () => true,
        getRoundtableManager: () => manager,
      })
      return { status: mock.status(), body: mock.json() }
    }

    // Fire 3 rapid conclude commands while the final judge is still running
    const [r1, r2, r3] = await Promise.all([
      invoke({ action: 'conclude', note: '按方案 A' }),
      invoke({ action: 'conclude', note: '按方案 A' }),
      invoke({ action: 'conclude', note: '按方案 A' }),
    ])
    for (const r of [r1, r2, r3]) {
      assert.equal(r.status, 200)
      assert.equal(r.body.ok, true)
      assert.equal(r.body.action, 'conclude')
      assert.equal(r.body.status, 'concluding')
      assert.equal(r.body.accepted, true)
    }
    assert.equal(session.isRunning(), true)

    // next_round must be rejected while conclude is in flight
    const busyNext = await invoke({ action: 'next_round' })
    assert.equal(busyNext.status, 409)
    assert.equal(busyNext.body.code, 'ROUNDTABLE_BUSY')

    // Give microtasks a chance to enter runJudgeTurn
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(judgeCalls, 2, 'concurrent conclude clicks must spawn only ONE final judge')

    // Release judge and verify single delivery + final concluded state
    releaseJudge()
    for (let i = 0; i < 40 && concludeDeliveries === 0; i++) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(concludeDeliveries, 1)
    assert.equal(judgeCalls, 2)
    assert.equal(session.getStage(), 'concluded')
    assert.equal(session.isRunning(), false)
  })

  it('handles pause and stop actions during active sideband next_round and when already paused', async () => {
    const workspaceDir = makeTempDir()
    const manager = new RoundtableManager()
    let secondCycleStartedResolve!: () => void
    const secondCycleStarted = new Promise<void>((r) => {
      secondCycleStartedResolve = r
    })
    let callCount = 0
    let abortedCount = 0

    const members: RoundtableMember[] = [
      {
        name: 'architect',
        displayName: '方案架构',
        model: 'antigravity-gemini-4-neon',
        family: 'google',
        agentId: 'main',
        status: 'waiting',
        joinedAtRound: 1,
        turnsCompleted: 0,
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
      },
    ]
    const session = new RoundtableSession({
      roundtableId: 'rt_ctrl_pause',
      sessionKey: 'agent:main:webchat:dm:sess-rt-pause',
      sessionId: 'sess-rt-pause',
      topic: '测试侧栏暂停指令',
      workspaceDir,
      parentAgentId: 'main',
      roundsPerCycle: 1,
      members,
      callbacks: { onSnapshot: () => {} },
      runMemberTurn: async (input) => {
        callCount += 1
        if (callCount === 1) {
          return { ok: true, output: '[tag: position] 首轮发言' }
        }
        secondCycleStartedResolve()
        await new Promise<void>((resolve) => {
          input.signal.addEventListener(
            'abort',
            () => {
              abortedCount += 1
              resolve()
            },
            { once: true },
          )
        })
        return { ok: false, output: '', cancelled: true }
      },
      runJudgeTurn: async () => ({
        ok: true,
        output: JSON.stringify({
          verdict: 'NEED_USER_DECISION',
          reason: '等待主席决策',
          whiteboard: {
            consensus: [],
            conflicts: [],
            decisionsNeeded: ['是否继续'],
            nextFocus: [],
            summary: '待拍板',
          },
        }),
      }),
    })
    manager.register(session)
    await session.runInitial()
    assert.equal(session.getStage(), 'paused_for_user')

    const url = new URL('http://127.0.0.1/internal/swarm/command/sess-rt-pause')
    const invoke = async (body: unknown) => {
      const mock = makeMockRes()
      await handleInternalSwarmCommand(makeMockReq(body), mock.res, url, {
        verifyAuth: () => true,
        getRoundtableManager: () => manager,
      })
      return { status: mock.status(), body: mock.json() }
    }

    // Start sideband next_round
    const next = await invoke({ action: 'next_round', rounds: 1 })
    assert.equal(next.status, 200)
    await secondCycleStarted
    assert.equal(session.isRunning(), true)

    // Pause active sideband next_round
    const paused = await invoke({ action: 'pause', reason: 'user_stop' })
    assert.equal(paused.status, 200)
    assert.equal(paused.body.ok, true)
    assert.equal(paused.body.action, 'pause')
    assert.equal(paused.body.roundtableId, 'rt_ctrl_pause')
    assert.equal(paused.body.interrupted, true)
    assert.equal(paused.body.stage, 'paused_for_user')
    assert.equal(abortedCount, 1)
    assert.equal(session.isRunning(), false)

    // Idempotent stop alias when already paused
    const stopAgain = await invoke({ action: 'stop' })
    assert.equal(stopAgain.status, 200)
    assert.equal(stopAgain.body.ok, true)
    assert.equal(stopAgain.body.action, 'pause')
    assert.equal(stopAgain.body.interrupted, false)
    assert.equal(stopAgain.body.stage, 'paused_for_user')
  })
})

describe('shouldInterceptRoundtableTurn gating', () => {
  const baseCtx: SwarmTurnContext = {
    effectiveModelForSwarm: 'antigravity-gemini-4-neon',
    isAntigravityTurn: true,
    isRemoteAntigravity: false,
    boundSwarmConversationId: undefined,
    topLevelCollabEligible: true,
    effectiveSwarmMode: false,
    swarmRequested: false,
    isAntigravitySwarmActive: false,
    effectiveCollabMode: 'team',
    teamMode: true,
  }

  it('intercepts team mode and council expertTeam by default, and respects OPENCLAUDE_ROUNDTABLE_RUNTIME=0 rollback', () => {
    assert.equal(shouldInterceptRoundtableTurn({ swarmCtx: baseCtx, env: {} }), true)
    assert.equal(
      shouldInterceptRoundtableTurn({ swarmCtx: baseCtx, env: { OPENCLAUDE_ROUNDTABLE_RUNTIME: '0' } }),
      false,
    )
    assert.equal(
      shouldInterceptRoundtableTurn({
        swarmCtx: { ...baseCtx, effectiveCollabMode: 'solo', teamMode: false },
        safeExpertTeam: {
          id: 't1',
          name: 'Council',
          memberSlugs: ['a'],
          collabMode: 'swarm',
          systemHint: 'debate',
          executionMode: 'council',
        },
        env: {},
      }),
      true,
    )
    assert.equal(
      shouldInterceptRoundtableTurn({
        swarmCtx: { ...baseCtx, effectiveCollabMode: 'swarm', teamMode: false, isAntigravitySwarmActive: true },
        env: {},
      }),
      false,
    )
  })
})

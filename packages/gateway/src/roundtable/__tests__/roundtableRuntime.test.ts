import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  isSwarmSnapshot,
  type RoundtableHandoffPayload,
  type SwarmSnapshot,
} from '@openclaude/protocol'
import type { AgentsConfig } from '@openclaude/storage'
import { EventEmitter } from 'node:events'
import { appendRoundtableHandoffTailIfActive } from '../../inbound/turnPreamble.js'
import { attachSpawnedDelegateSession, normalizeDelegateMaxTurns } from '../../delegate/sessionSpawn.js'
import { CcbAdapter } from '../../engine/ccbAdapter.js'
import { appendMaxTurnsCliArgs, type SubprocessRunner } from '../../subprocessRunner.js'
import {
  buildBlindOpeningPrompt,
  buildConcludePrompt,
  buildCrossExamPrompt,
  buildJudgePrompt,
  buildPlannerPrompt,
  buildRoundtableRoster,
  buildSteerResponsePrompt,
  collectPlannerCandidates,
  createGatewayRoundtableExecutors,
  DEFAULT_ROUNDTABLE_JUDGE_MAX_TURNS,
  DEFAULT_ROUNDTABLE_MEMBER_MAX_TURNS,
  DEFAULT_ROUNDTABLE_MEMBER_TIMEOUT_MS,
  DEFAULT_ROUNDTABLE_PLANNER_MAX_TURNS,
  parseAndResolveRoundtablePlan,
  resolveRoundtableJudgeEffort,
  resolveRoundtableMemberEffort,
  resolveRoundtableMemberTurnTimeoutMs,
  resolveUniqueMemberName,
  ROUNDTABLE_MEMBER_TIMEOUT_ERROR,
  ROUNDTABLE_PLANNER_AGENT,
  ROUNDTABLE_PLANNER_FALLBACK_RATIONALE,
  RoundtableManager,
  RoundtableSession,
  type CatalogViewLike,
  type RoundtableJudgeCallInput,
  type RoundtableMember,
  type RoundtableMemberCallInput,
  type RoundtablePlannerCallInput,
} from '../index.js'
import {
  clipAtNaturalBoundary,
  DEFAULT_ROUNDTABLE_HIGH_EFFORT_MEMBER_TIMEOUT_MS,
  resolveRoundtablePlannerEffort,
} from '../planner.js'

const tempDirs: string[] = []
function makeTempDir(prefix = 'rt-test-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors
    }
  }
})

function makeCatalogView(modelIds: string[]): CatalogViewLike {
  const models = modelIds.map((id) => ({
    modelId: id,
    displayName: id,
    available: true,
    engine: id.startsWith('antigravity-')
      ? ('antigravity' as const)
      : id.startsWith('gpt-')
        ? ('codex' as const)
        : ('ccb' as const),
    placement: 'local' as const,
    supportsVision: false,
    supportedEfforts: ['medium'],
  }))
  const byId = new Map(models.map((m) => [m.modelId, m]))
  return {
    models: models as unknown as CatalogViewLike['models'],
    canonicalize: (m: string) => m,
    isRoutable: (m: string) => byId.has(m),
    resolve: (m: string) => (byId.get(m) as unknown as ReturnType<CatalogViewLike['resolve']>) ?? null,
  }
}

function makeMembers(): RoundtableMember[] {
  return [
    {
      name: 'architect',
      displayName: '方案架构',
      model: 'antigravity-gemini-4-neon',
      family: 'google',
      agentId: 'main',
      stance: '方案架构视角',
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
      stance: '批判与风险审查视角',
      status: 'waiting',
      joinedAtRound: 1,
      turnsCompleted: 0,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
    },
    {
      name: 'builder',
      displayName: '工程落地',
      model: 'MiniMax-M4',
      family: 'minimax',
      agentId: 'main',
      stance: '工程落地与体验视角',
      status: 'waiting',
      joinedAtRound: 1,
      turnsCompleted: 0,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
    },
  ]
}

function makeJudgeJson(
  verdict: 'CONVERGED' | 'CONTINUE_FOCUSED' | 'NEED_USER_DECISION',
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    verdict,
    reason: `Verdict is ${verdict}`,
    whiteboard: {
      consensus: ['采用分层模块化设计'],
      conflicts: [
        {
          id: 'c1',
          topic: '同步还是异步落盘',
          positions: [
            { member: 'architect', stance: '异步落盘' },
            { member: 'critic', stance: '同步强一致' },
          ],
          status: verdict === 'CONVERGED' ? 'resolved' : 'open',
        },
      ],
      decisionsNeeded: verdict === 'NEED_USER_DECISION' ? ['请拍板：是否接受最终一致性？'] : [],
      nextFocus: verdict === 'CONTINUE_FOCUSED' ? ['明确数据一致性边界'] : [],
      summary: `当前裁决：${verdict}`,
    },
    resolutionTitle: '圆桌架构方案决议',
    resolutionSummary: '同意采用模块化圆桌运行时与强路径校验。',
    resolutionSections: {
      conclusion: '采用去中心化多轮圆桌运行时。',
      rationaleAndTradeoffs: '平衡并发效率与可观测性。',
      actionPlan: '1. 实现状态机；2. 接入控制面；3. 补齐单测。',
      risksAndVerification: '严格限制路径穿越并验证只读护栏。',
    },
    ...extra,
  })
}

describe('Roundtable rosterBuilder', () => {
  it('auto-assembles 3 cross-family members with complementary perspectives', async () => {
    const view = makeCatalogView([
      'antigravity-gemini-4-neon',
      'antigravity-gemini-4-carbon',
      'gpt-6.3-astra',
      'MiniMax-M4',
      'deepseek-v4-flash',
    ])
    const agentsConfig: AgentsConfig = {
      default: 'main',
      routes: [],
      agents: [{ id: 'main', displayName: 'Main', model: 'antigravity-gemini-4-neon', cwd: '/tmp' }],
    }
    const roster = await buildRoundtableRoster({
      agentsConfig,
      parentAgentId: 'main',
      leaderModel: 'antigravity-gemini-4-neon',
      loadCatalogView: async () => view,
    })

    assert.equal(roster.length, 3)
    assert.deepEqual(
      roster.map((m) => m.family),
      ['google', 'openai', 'minimax'],
    )
    assert.deepEqual(
      roster.map((m) => m.stance),
      ['方案架构视角', '批判与风险审查视角', '工程落地与体验视角'],
    )
  })

  it('hydrates expertTeam.memberSlugs and assigns diverse models to auto-model experts', async () => {
    const view = makeCatalogView([
      'antigravity-gemini-4-neon',
      'gpt-6.2-astra',
      'MiniMax-M4',
      'deepseek-v4-flash',
    ])
    const agentsConfig: AgentsConfig = {
      default: 'main',
      routes: [],
      agents: [
        { id: 'sec-expert', displayName: '安全专家', model: 'gpt-6.2-astra', cwd: '/tmp' },
        { id: 'perf-expert', displayName: '性能专家', model: 'auto', cwd: '/tmp' },
        { id: 'ux-expert', displayName: '体验专家', model: undefined, cwd: '/tmp' },
      ],
    }
    const roster = await buildRoundtableRoster({
      expertTeam: {
        id: 'team-1',
        name: '架构评审团',
        memberSlugs: ['sec-expert', 'perf-expert', 'ux-expert'],
        collabMode: 'team',
        systemHint: '全面评审',
        executionMode: 'council',
      },
      agentsConfig,
      parentAgentId: 'main',
      loadCatalogView: async () => view,
    })

    assert.equal(roster.length, 3)
    assert.equal(roster[0]!.model, 'gpt-6.2-astra')
    assert.equal(roster[0]!.displayName, '安全专家')
    assert.equal(new Set(roster.map((m) => m.family)).size, 3)
  })
})

async function waitForRoundtable(ready: () => boolean, stage: string) {
  const deadline = Date.now() + 2_000
  while (!ready()) {
    if (Date.now() >= deadline) assert.fail(`roundtable did not reach: ${stage}`)
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

describe('RoundtableSession core state machine', () => {
  it('hides Round 1 blind opening posts until all members finish, then reveals synchronously', async () => {
    const workspaceDir = makeTempDir()
    const snapshots: SwarmSnapshot[] = []

    const resolvers = new Map<string, (val: string) => void>()
    const seenReadOnly: boolean[] = []
    const session = new RoundtableSession({
      roundtableId: 'rt_blind_01',
      sessionKey: 'agent:main:webchat:dm:s1',
      sessionId: 's1',
      topic: '设计分布式缓存淘汰策略',
      workspaceDir,
      parentAgentId: 'main',
      members: makeMembers(),
      callbacks: { onSnapshot: (snap) => snapshots.push(structuredClone(snap)) },
      runMemberTurn: async (input: RoundtableMemberCallInput) => {
        seenReadOnly.push(input.readOnly)
        if (input.member.turnsCompleted === 0) {
          const text = await new Promise<string>((resolve) => {
            resolvers.set(input.member.name, resolve)
          })
          return {
            ok: true,
            output: text,
            sessionKey: `resumed-${input.member.name}`,
            costUsd: 0.01,
            tokensIn: 100,
            tokensOut: 50,
          }
        }
        return {
          ok: true,
          output: '[tag: synthesis] 认同方案 [已达成共识]',
          sessionKey: input.resumeSessionKey,
          costUsd: 0.01,
        }
      },
      runJudgeTurn: async () => ({
        ok: true,
        output: makeJudgeJson('CONVERGED'),
        costUsd: 0.02,
      }),
    })

    const runPromise = session.runInitial()
    await waitForRoundtable(() => resolvers.size === 3, 'all opening members started')

    // Architect finishes first -> snapshot must mark blindHidden: true & redact text
    resolvers.get('architect')!('[tag: position] 架构盲投秘文-A')
    await waitForRoundtable(() => snapshots.some((s) => s.posts.some((p) => p.agent === 'architect')), 'architect posted')

    const midSnap = snapshots[snapshots.length - 1]!
    assert.equal(isSwarmSnapshot(midSnap), true)
    assert.equal(midSnap.boardMode, 'roundtable')
    assert.equal(midSnap.roundtable?.blindOpeningRevealed, false)
    const hiddenArchPost = midSnap.posts.find((p) => p.agent === 'architect')
    assert.ok(hiddenArchPost)
    assert.equal(hiddenArchPost.blindHidden, true)
    assert.equal(hiddenArchPost.text, '')

    // Finish remaining two members -> blind reveal must publish all 3 texts with blindHidden: false
    resolvers.get('critic')!('[tag: position] 风险盲投秘文-B')
    resolvers.get('builder')!('[tag: position] 落地盲投秘文-C')

    const outcome = await runPromise
    assert.equal(outcome.stage, 'concluded')
    assert.ok(seenReadOnly.every((v) => v === true))

    const revealSnap = snapshots.find(
      (s) => s.roundtable?.blindOpeningRevealed === true && s.posts.filter((p) => p.round === 1).length === 3,
    )
    assert.ok(revealSnap, 'must emit synchronized blind reveal snapshot')
    for (const p of revealSnap.posts.filter((post) => post.round === 1)) {
      assert.equal(p.blindHidden, false)
      assert.match(p.text, /盲投秘文/)
    }

    // Verify cost aggregation (3 members * 2 rounds * 0.01 + 1 judge * 0.02 = 0.08)
    assert.ok(Math.abs(outcome.totalCostUsd - 0.08) < 1e-6)
  })

  it('triggers early-stop Carbon Judge immediately when all members signal [已达成共识] in Round 2', async () => {
    const workspaceDir = makeTempDir()
    let maxRoundSeen = 0
    let judgeCalls = 0
    const resumeKeysUsed: Array<{ name: string; resumeSessionKey?: string }> = []

    const session = new RoundtableSession({
      roundtableId: 'rt_early_01',
      sessionKey: 'agent:main:webchat:dm:s2',
      sessionId: 's2',
      topic: '是否引入边缘缓存层',
      workspaceDir,
      parentAgentId: 'main',
      members: makeMembers(),
      callbacks: { onSnapshot: () => {} },
      runMemberTurn: async (input) => {
        resumeKeysUsed.push({ name: input.member.name, resumeSessionKey: input.resumeSessionKey })
        const roundNow = input.member.turnsCompleted + 1
        maxRoundSeen = Math.max(maxRoundSeen, roundNow)
        if (roundNow === 1) {
          return {
            ok: true,
            output: `[tag: position] ${input.member.name} 初始方案`,
            sessionKey: `warm-${input.member.name}`,
            costUsd: 0.005,
          }
        }
        return {
          ok: true,
          output: `[tag: support] ${input.member.name} 赞同合并方案 [已达成共识]`,
          sessionKey: input.resumeSessionKey,
          costUsd: 0.005,
        }
      },
      runJudgeTurn: async () => {
        judgeCalls += 1
        return { ok: true, output: makeJudgeJson('CONVERGED'), costUsd: 0.01 }
      },
    })

    const outcome = await session.runInitial()
    assert.equal(outcome.stage, 'concluded')
    assert.equal(maxRoundSeen, 2, 'must stop early after Round 2 without running Round 3')
    assert.equal(outcome.round, 2)
    assert.equal(judgeCalls, 1)

    // Verify warm continuation resumeSessionKey was passed on Round 2
    const round2Calls = resumeKeysUsed.filter((c) => c.resumeSessionKey !== undefined)
    assert.equal(round2Calls.length, 3)

    // Verify artifacts written to <workspaceDir>/roundtable/
    assert.ok(outcome.resolutionPath)
    assert.ok(outcome.transcriptPath)
    const resMd = readFileSync(outcome.resolutionPath!, 'utf8')
    const trMd = readFileSync(outcome.transcriptPath!, 'utf8')
    assert.match(resMd, /## 1\. 核心决议与目标方案/)
    assert.match(resMd, /## 2\. 关键共识与分歧取舍/)
    assert.match(resMd, /## 3\. 可执行落地方案与步骤/)
    assert.match(resMd, /## 4\. 风险护栏与验收标准/)
    assert.match(trMd, /# 圆桌完整纪要/)
  })

  it('caps at 3x3 = 9 rounds and pauses_for_user when judge keeps returning CONTINUE_FOCUSED', async () => {
    const workspaceDir = makeTempDir()
    let judgeCalls = 0

    const session = new RoundtableSession({
      roundtableId: 'rt_9rounds',
      sessionKey: 'agent:main:webchat:dm:s3',
      sessionId: 's3',
      topic: '多区域数据库双活方案',
      workspaceDir,
      parentAgentId: 'main',
      members: makeMembers(),
      callbacks: { onSnapshot: () => {} },
      runMemberTurn: async (input) => ({
        ok: true,
        output: `[tag: challenge] ${input.member.name} 第 ${input.member.turnsCompleted + 1} 轮质疑`,
        costUsd: 0.002,
      }),
      runJudgeTurn: async () => {
        judgeCalls += 1
        return { ok: true, output: makeJudgeJson('CONTINUE_FOCUSED'), costUsd: 0.005 }
      },
    })

    const outcome = await session.runInitial()
    assert.equal(outcome.stage, 'paused_for_user')
    assert.equal(outcome.cycle, 3)
    assert.equal(outcome.round, 9)
    assert.equal(judgeCalls, 3)

    // Next round can break through default 3-cycle cap (cycle 4)
    const nextRes = session.nextRound({ focus: '收敛最终一致性方案', rounds: 1 })
    assert.equal(nextRes.ok, true)
    if (nextRes.ok) {
      assert.equal(nextRes.cycle, 4)
    }
    await waitForRoundtable(() => session.getRound() === 10 && session.getStage() === 'paused_for_user', 'cycle 4 paused')
    assert.equal(session.getCycle(), 4)
    assert.equal(session.getRound(), 10)
    assert.equal(session.getStage(), 'paused_for_user')
  })

  it('runs Carbon judge failover chain: carbon -> neon -> gpt-6.3-astra -> leaderModel', async () => {
    const workspaceDir = makeTempDir()
    const judgeModelsTried: string[] = []

    const session = new RoundtableSession({
      roundtableId: 'rt_failover',
      sessionKey: 'agent:main:webchat:dm:s4',
      sessionId: 's4',
      topic: '前端状态管理选型',
      workspaceDir,
      leaderModel: 'MiniMax-M4',
      parentAgentId: 'main',
      roundsPerCycle: 1,
      members: makeMembers().slice(0, 1),
      callbacks: { onSnapshot: () => {} },
      runMemberTurn: async () => ({ ok: true, output: '[tag: position] 用 Zustand' }),
      runJudgeTurn: async (input: RoundtableJudgeCallInput) => {
        judgeModelsTried.push(input.model)
        if (input.model === 'antigravity-gemini-4-carbon') {
          return { ok: false, output: '', error: 'quota exhausted' }
        }
        if (input.model === 'antigravity-gemini-4-neon') {
          throw new Error('503 upstream overloaded')
        }
        return { ok: true, output: makeJudgeJson('CONVERGED'), actualModel: input.model }
      },
    })

    const outcome = await session.runInitial()
    assert.equal(outcome.stage, 'concluded')
    assert.deepEqual(judgeModelsTried, [
      'antigravity-gemini-4-carbon',
      'antigravity-gemini-4-neon',
      'gpt-6.3-astra',
    ])
    assert.equal(session.buildSnapshot().roundtable?.judgeModel, 'gpt-6.3-astra')
  })

  it('prevents context explosion for dynamically added members (topic + whiteboard + last 1 round only)', async () => {
    const workspaceDir = makeTempDir()
    const capturedPrompts = new Map<string, string[]>()

    const session = new RoundtableSession({
      roundtableId: 'rt_add_member',
      sessionKey: 'agent:main:webchat:dm:s5',
      sessionId: 's5',
      topic: '微服务拆分的边界原则',
      workspaceDir,
      parentAgentId: 'main',
      roundsPerCycle: 2,
      members: makeMembers().slice(0, 2),
      callbacks: { onSnapshot: () => {} },
      runMemberTurn: async (input) => {
        const list = capturedPrompts.get(input.member.name) ?? []
        list.push(input.prompt)
        capturedPrompts.set(input.member.name, list)
        const r = input.member.turnsCompleted + 1
        return {
          ok: true,
          output:
            r === 1
              ? `[tag: position] OLD_ROUND_1_MARKER_${input.member.name}`
              : `[tag: synthesis] LATEST_ROUND_2_MARKER_${input.member.name}`,
        }
      },
      runJudgeTurn: async () => ({ ok: true, output: makeJudgeJson('NEED_USER_DECISION') }),
    })

    const outcome = await session.runInitial()
    assert.equal(outcome.stage, 'paused_for_user')
    assert.equal(outcome.round, 2)

    // Reject disallowed model
    const badAdd = await session.addMember({ model: 'cursor-composer-1' })
    assert.equal(badAdd.ok, false)

    // Add valid new member with triggerTurn: true during paused_for_user
    const added = await session.addMember({
      model: 'deepseek-v4-flash',
      name: 'security',
      displayName: '安全顾问',
      stance: '从安全合规视角挑刺',
      triggerTurn: true,
    })
    assert.equal(added.ok, true)
    if (added.ok) {
      assert.equal(added.triggeredTurn, true)
      assert.equal(added.member.name, 'security')
      assert.equal(added.member.family, 'deepseek')
    }

    await waitForRoundtable(() => capturedPrompts.has('security'), 'new seat received context')
    const newMemberPrompts = capturedPrompts.get('security') ?? []
    assert.equal(newMemberPrompts.length, 1)
    const prompt = newMemberPrompts[0]!
    assert.match(prompt, /微服务拆分的边界原则/)
    assert.match(prompt, /当前活体白板/)
    assert.match(prompt, /LATEST_ROUND_2_MARKER_architect/)
    assert.doesNotMatch(prompt, /OLD_ROUND_1_MARKER_architect/, 'must NOT dump full older rounds to new member')
  })

  it('supports terminate, steer in paused_for_user, conclude with note, and interrupt safety', async () => {
    const workspaceDir = makeTempDir()
    let builderStarted = false
    let terminatedSignalAborted = false
    let steerWokeCritic = false

    const session = new RoundtableSession({
      roundtableId: 'rt_ops',
      sessionKey: 'agent:main:webchat:dm:s6',
      sessionId: 's6',
      topic: '网关限流算法选型',
      workspaceDir,
      parentAgentId: 'main',
      roundsPerCycle: 1,
      members: makeMembers(),
      callbacks: { onSnapshot: () => {} },
      runMemberTurn: async (input) => {
        if (input.member.name === 'builder' && input.member.turnsCompleted === 0) {
          await new Promise<void>((resolve) => {
            builderStarted = true
            input.signal.addEventListener('abort', () => {
              terminatedSignalAborted = true
              resolve()
            })
          })
          return { ok: false, output: '', cancelled: true }
        }
        if (input.member.name === 'critic' && input.prompt.includes('请重点分析令牌桶突发')) {
          steerWokeCritic = true
          return { ok: true, output: '[tag: support] 令牌桶允许受控突发，建议配硬上限。' }
        }
        return { ok: true, output: `[tag: position] ${input.member.name} 观点` }
      },
      runJudgeTurn: async () => ({ ok: true, output: makeJudgeJson('NEED_USER_DECISION') }),
    })

    const runPromise = session.runInitial()
    await waitForRoundtable(() => builderStarted, 'builder waiting for abort')

    // Terminate builder mid-flight
    const term1 = session.terminateMember({ memberName: 'builder', reason: 'no longer needed' })
    assert.equal(term1.ok, true)
    if (term1.ok) assert.equal(term1.status, 'confirmed')
    const term2 = session.terminateMember({ memberName: 'builder' })
    assert.equal(term2.ok, true)
    if (term2.ok) assert.equal(term2.status, 'already_killed')

    const outcome = await runPromise
    assert.equal(terminatedSignalAborted, true)
    assert.equal(outcome.stage, 'paused_for_user')

    // Steer @critic while paused_for_user
    const steerRes = session.steer({ target: 'critic', message: '请重点分析令牌桶突发' })
    assert.equal(steerRes.ok, true)
    if (steerRes.ok) assert.equal(steerRes.wakeDelivery, 'woken')
    await waitForRoundtable(() => steerWokeCritic, 'critic received steer')
    assert.equal(steerWokeCritic, true)

    // Conclude with user note
    const concluded = await session.conclude({ note: '采用分层令牌桶 + 滑窗兜底。' })
    assert.equal(concluded.ok, true)
    if (concluded.ok) {
      assert.ok(concluded.resolutionPath)
      const md = readFileSync(concluded.resolutionPath!, 'utf8')
      assert.match(md, /采用分层令牌桶 \+ 滑窗兜底/)
    }
    assert.equal(session.getStage(), 'concluded')
  })

  it('interrupts active roundtable safely into paused_for_user and resumes on user message', async () => {
    const workspaceDir = makeTempDir()
    const manager = new RoundtableManager()
    let judgeCallCount = 0
    let memberAttempts = 0

    const session = new RoundtableSession({
      roundtableId: 'rt_interrupt',
      sessionKey: 'agent:main:webchat:dm:s7',
      sessionId: 's7',
      topic: '可观测性日志采样策略',
      workspaceDir,
      parentAgentId: 'main',
      roundsPerCycle: 1,
      members: makeMembers().slice(0, 1),
      callbacks: { onSnapshot: () => {} },
      runMemberTurn: async (input) => {
        memberAttempts += 1
        if (memberAttempts === 1) {
          await new Promise<void>((resolve) => {
            if (input.signal.aborted) {
              resolve()
              return
            }
            input.signal.addEventListener('abort', () => resolve(), { once: true })
          })
          return { ok: false, output: '', cancelled: true }
        }
        return { ok: true, output: '[tag: synthesis] 按错误率动态采样 [已达成共识]' }
      },
      runJudgeTurn: async () => {
        judgeCallCount += 1
        return { ok: true, output: makeJudgeJson('CONVERGED') }
      },
    })
    manager.register(session)

    const initialPromise = session.runInitial()
    await waitForRoundtable(() => memberAttempts === 1, 'first member waiting for abort')

    const interrupted = await manager.interruptSession('agent:main:webchat:dm:s7', 'user_stop')
    assert.equal(interrupted, true)
    const pausedOutcome = await initialPromise
    assert.equal(pausedOutcome.stage, 'paused_for_user')
    assert.equal(manager.getPausedBySessionKey('agent:main:webchat:dm:s7'), session)

    // Resume via chair message
    const resumedOutcome = await session.resumeFromUserMessage('聚焦低开销动态采样方案', {
      onSnapshot: () => {},
    })
    assert.equal(resumedOutcome.stage, 'concluded')
    assert.equal(judgeCallCount, 1)
  })
})

describe('roundtableHandoff path traversal guard & tail injection', () => {
  it('appends <roundtable_resolution_handoff> strictly at the TAIL when resolutionPath is inside workspaceDir', () => {
    const workspaceDir = makeTempDir('rt-ws-')
    const resFile = path.join(workspaceDir, 'roundtable', 'resolution-rt_1.md')
    const handoff: RoundtableHandoffPayload = {
      roundtableId: 'rt_1',
      title: '架构决议',
      resolutionPath: resFile,
      summary: '按模块化方案推进',
      targetMode: 'swarm',
    }
    const baseText = '请按决议开始实施'
    const result = appendRoundtableHandoffTailIfActive({
      finalText: baseText,
      roundtableHandoff: handoff,
      workspaceDir,
    })

    assert.ok(result.startsWith(baseText), 'must NEVER prepend before user message (preserve KV cache)')
    assert.match(result, /\n\n<roundtable_resolution_handoff id="rt_1" title="架构决议" target_mode="swarm">/)
    assert.ok(result.includes(resFile))
    assert.ok(result.endsWith('</roundtable_resolution_handoff>'))
  })

  it('rejects path traversal, outside-workspace absolute paths, and symlink escapes', () => {
    const workspaceDir = makeTempDir('rt-ws-safe-')
    const outsideDir = makeTempDir('rt-outside-')
    const outsideSecret = path.join(outsideDir, 'secret.md')
    writeFileSync(outsideSecret, 'TOP SECRET', 'utf8')
    const evilLink = path.join(workspaceDir, 'evil-link.md')
    symlinkSync(outsideSecret, evilLink)

    const baseText = '执行任务'
    const cases: RoundtableHandoffPayload[] = [
      {
        roundtableId: 'rt_bad1',
        title: '遍历',
        resolutionPath: '../secret.md',
        targetMode: 'solo',
      },
      {
        roundtableId: 'rt_bad2',
        title: '越界绝对路径',
        resolutionPath: outsideSecret,
        targetMode: 'solo',
      },
      {
        roundtableId: 'rt_bad3',
        title: '软链逃逸',
        resolutionPath: evilLink,
        targetMode: 'swarm',
      },
    ]

    for (const payload of cases) {
      const out = appendRoundtableHandoffTailIfActive({
        finalText: baseText,
        roundtableHandoff: payload,
        workspaceDir,
      })
      assert.equal(out, baseText, `must reject unsafe path: ${payload.resolutionPath}`)
    }
  })
})

describe('Roundtable effort inheritance, deep-analysis prompts, and swarm-aligned idle-watchdog timeout', () => {
  it('inherits parent xhigh without hidden downgrade across planner, members, and judge while preserving explicit overrides', async () => {
    assert.equal(resolveRoundtablePlannerEffort(undefined), 'medium')
    assert.equal(resolveRoundtablePlannerEffort('xhigh'), 'xhigh')
    assert.equal(resolveRoundtablePlannerEffort('high'), 'high')
    assert.equal(resolveRoundtablePlannerEffort('medium'), 'medium')
    assert.equal(resolveRoundtablePlannerEffort('low'), 'low')

    assert.equal(resolveRoundtableMemberEffort(undefined), 'medium')
    assert.equal(resolveRoundtableMemberEffort('xhigh'), 'xhigh')
    assert.equal(resolveRoundtableMemberEffort('high'), 'high')
    assert.equal(resolveRoundtableMemberEffort('low'), 'low')
    assert.equal(resolveRoundtableMemberEffort('max'), 'medium')
    assert.equal(resolveRoundtableMemberEffort('xhigh', 'high'), 'high')
    assert.equal(resolveRoundtableMemberEffort('low', 'xhigh'), 'xhigh')

    assert.equal(resolveRoundtableJudgeEffort(undefined), 'high')
    assert.equal(resolveRoundtableJudgeEffort('xhigh'), 'xhigh')
    assert.equal(resolveRoundtableJudgeEffort('max'), 'high')
    assert.equal(resolveRoundtableJudgeEffort('low'), 'low')
    assert.equal(resolveRoundtableJudgeEffort('medium'), 'medium')
    assert.equal(resolveRoundtableJudgeEffort('high'), 'high')
    assert.equal(resolveRoundtableJudgeEffort('low', 'xhigh'), 'xhigh')
    assert.equal(resolveRoundtableJudgeEffort('xhigh', 'medium'), 'medium')

    const workspaceDir = makeTempDir('rt-effort-')
    const members = makeMembers()
    members[1]!.effort = 'high'
    const memberEfforts = new Map<string, string | undefined>()
    let judgeEffortSeen: string | undefined

    const session = new RoundtableSession({
      roundtableId: 'rt_effort_01',
      sessionKey: 'agent:main:webchat:dm:effort',
      sessionId: 's-effort',
      topic: '缓存架构评估',
      workspaceDir,
      parentAgentId: 'main',
      effort: 'xhigh',
      roundsPerCycle: 1,
      members,
      callbacks: { onSnapshot: () => {} },
      runMemberTurn: async (input) => {
        memberEfforts.set(input.member.name, input.effort)
        return { ok: true, output: `[tag: position] ${input.member.name} 观点` }
      },
      runJudgeTurn: async (input) => {
        judgeEffortSeen = input.effort
        return { ok: true, output: makeJudgeJson('CONVERGED') }
      },
    })

    const outcome = await session.runInitial()
    assert.equal(outcome.stage, 'concluded')
    assert.equal(memberEfforts.get('architect'), 'xhigh')
    assert.equal(memberEfforts.get('critic'), 'high')
    assert.equal(memberEfforts.get('builder'), 'xhigh')
    assert.equal(judgeEffortSeen, 'xhigh')
  })

  it('removes tool call count caps while preserving strict read-only discipline and shared briefing injection', () => {
    const member = makeMembers()[0]!
    const briefing = 'SHARED_BRIEFING_FACT: gateway/roundtable uses readOnly=true'
    const wb = {
      topic: '优化圆桌延迟',
      consensus: [],
      conflicts: [],
      decisionsNeeded: [],
      nextFocus: [],
      summary: '',
      updatedByRound: 1,
      updatedAt: Date.now(),
    }

    const r1 = buildBlindOpeningPrompt({ topic: '优化圆桌延迟', member, planningBriefing: briefing })
    assert.match(r1, /严禁修改工作区文件/)
    assert.match(r1, /共享摸排简报/)
    assert.match(r1, /SHARED_BRIEFING_FACT/)
    assert.doesNotMatch(r1, /3~5 次/)
    assert.doesNotMatch(r1, /最多\s*\d/)

    const r2 = buildCrossExamPrompt({
      topic: '优化圆桌延迟',
      round: 2,
      cycle: 1,
      member,
      whiteboard: wb,
      recentRoundPosts: [],
      chairPostsSinceLastTurn: [],
      memberNameMap: new Map([[member.name, member.displayName]]),
      isNewlyJoined: true,
      planningBriefing: briefing,
    })
    assert.match(r2, /严禁修改工作区文件/)
    assert.match(r2, /共享摸排简报/)
    assert.match(r2, /SHARED_BRIEFING_FACT/)
    assert.doesNotMatch(r2, /1~2 次/)
    assert.doesNotMatch(r2, /最多\s*\d/)

    const steer = buildSteerResponsePrompt({
      topic: '优化圆桌延迟',
      round: 2,
      member,
      whiteboard: wb,
      recentRoundPosts: [],
      steerPost: {
        seq: 5,
        agent: 'user',
        text: '请核实边界',
        mentions: ['all'],
        round: 2,
        cycle: 1,
        tag: 'user',
      },
      memberNameMap: new Map([[member.name, member.displayName]]),
      isNewlyJoined: true,
      planningBriefing: briefing,
    })
    assert.match(steer, /SHARED_BRIEFING_FACT/)

    const judgePrompt = buildJudgePrompt({
      topic: '优化圆桌延迟',
      round: 2,
      cycle: 1,
      maxCycles: 3,
      earlyStopTriggered: false,
      whiteboard: wb,
      cyclePosts: [],
      memberNameMap: new Map([[member.name, member.displayName]]),
      planningBriefing: briefing,
    })
    assert.match(judgePrompt, /SHARED_BRIEFING_FACT/)

    const concludePrompt = buildConcludePrompt({
      topic: '优化圆桌延迟',
      round: 2,
      cycle: 1,
      whiteboard: wb,
      recentPosts: [],
      memberNameMap: new Map([[member.name, member.displayName]]),
      planningBriefing: briefing,
    })
    assert.match(concludePrompt, /SHARED_BRIEFING_FACT/)
  })

  it('disables short wall-clock memberTurnTimeoutMs by default (relying on delegate idle watchdog) while supporting explicit opt-in timeouts and marking timed-out seat stopped/failed in snapshot & artifacts', async () => {
    assert.equal(DEFAULT_ROUNDTABLE_MEMBER_TIMEOUT_MS, undefined)
    assert.equal(resolveRoundtableMemberTurnTimeoutMs(undefined, undefined), undefined)
    assert.equal(resolveRoundtableMemberTurnTimeoutMs(undefined, ''), undefined)
    assert.equal(resolveRoundtableMemberTurnTimeoutMs(undefined, '45000'), 45_000)
    assert.equal(resolveRoundtableMemberTurnTimeoutMs(undefined, '0'), undefined)
    assert.equal(resolveRoundtableMemberTurnTimeoutMs(0, '45000'), undefined)
    assert.equal(resolveRoundtableMemberTurnTimeoutMs(-10, '45000'), undefined)
    assert.equal(resolveRoundtableMemberTurnTimeoutMs(120, '45000'), 120)

    const workspaceDir = makeTempDir('rt-timeout-')
    const snapshots: SwarmSnapshot[] = []
    let criticAborted = false
    let judgeRan = false
    const members = makeMembers()
    // Mark a 4th killed member with lastError to ensure killed seats are excluded from abnormal summary
    members.push({
      name: 'old-seat',
      displayName: '已移除席位',
      model: 'deepseek-v4-flash',
      family: 'deepseek',
      agentId: 'main',
      status: 'killed',
      joinedAtRound: 1,
      turnsCompleted: 0,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      lastError: 'should not appear in summary',
    })

    const session = new RoundtableSession({
      roundtableId: 'rt_timeout_01',
      sessionKey: 'agent:main:webchat:dm:timeout',
      sessionId: 's-timeout',
      topic: '并发队列背压策略',
      workspaceDir,
      parentAgentId: 'main',
      roundsPerCycle: 1,
      memberTurnTimeoutMs: 40,
      members,
      callbacks: { onSnapshot: (snap) => snapshots.push(structuredClone(snap)) },
      runMemberTurn: async (input) => {
        if (input.member.name === 'critic') {
          await new Promise<void>((resolve) => {
            input.signal.addEventListener('abort', () => {
              criticAborted = true
              resolve()
            }, { once: true })
          })
          return { ok: false, output: '', cancelled: true }
        }
        return {
          ok: true,
          output: `[tag: position] ${input.member.name} 正常发言`,
          costUsd: 0.005,
        }
      },
      runJudgeTurn: async () => {
        judgeRan = true
        return { ok: true, output: makeJudgeJson('CONVERGED'), costUsd: 0.01 }
      },
    })

    const outcome = await session.runInitial()
    assert.equal(criticAborted, true, 'timed-out member signal must be aborted')
    assert.equal(judgeRan, true, 'roundtable must proceed to judge without being blocked by one timed-out seat')
    assert.equal(outcome.stage, 'concluded')

    const finalSnap = snapshots[snapshots.length - 1]!
    const criticSnap = finalSnap.members.find((m) => m.name === 'critic')
    assert.equal(criticSnap?.status, 'stopped')
    assert.equal(criticSnap?.failed, true)
    assert.equal(criticSnap?.activity, '本轮超时')
    assert.equal(criticSnap?.lastError, ROUNDTABLE_MEMBER_TIMEOUT_ERROR)

    // Transcript & resolution artifacts must reflect timeout absence instead of 'waiting'
    const trMd = readFileSync(outcome.transcriptPath!, 'utf8')
    const resMd = readFileSync(outcome.resolutionPath!, 'utf8')
    assert.match(trMd, /`critic`.*超时缺席（0 发言/)
    assert.doesNotMatch(trMd, /`critic`.*\| waiting \|/)
    assert.match(resMd, /风险审查 \(`critic` \/ gpt-6\.2-astra · 超时缺席\)/)

    // Summary text must surface the abnormal active seat (displayName, model, error) and omit killed seats
    assert.match(outcome.summaryText, /部分席位异常提示/)
    assert.match(outcome.summaryText, /风险审查/)
    assert.match(outcome.summaryText, /gpt-6\.2-astra/)
    assert.match(outcome.summaryText, /本轮思考或检索超时（已跳过，避免阻塞全桌）/)
    assert.doesNotMatch(outcome.summaryText, /已移除席位/)
    assert.doesNotMatch(outcome.summaryText, /should not appear in summary/)
  })
})

describe('Roundtable OCV5-1128 Phase 0 pre-briefing & dynamic planning', () => {
  it('collects non-hidden installed experts and routable non-cursor delegate models', async () => {
    const view: CatalogViewLike = {
      models: [
        {
          modelId: 'antigravity-gemini-4-neon',
          displayName: 'Gemini 4 Neon',
          available: true,
          engine: 'antigravity',
        },
        {
          modelId: 'gpt-6.2-astra',
          displayName: 'GPT-6.2 Astra',
          available: true,
          engine: 'codex',
        },
        {
          modelId: 'MiniMax-M4',
          displayName: 'MiniMax M4',
          available: false,
          engine: 'ccb',
        },
        {
          modelId: 'cursor-composer-1',
          displayName: 'Cursor',
          available: true,
          engine: 'cursor',
        },
      ] as unknown as CatalogViewLike['models'],
      canonicalize: (m: string) => m,
      isRoutable: (m: string) => m !== 'MiniMax-M4',
      resolve: () => null,
    }
    const agentsConfig: AgentsConfig = {
      default: 'main',
      routes: [],
      agents: [
        { id: 'main', displayName: 'Main', model: 'antigravity-gemini-4-neon', cwd: '/tmp' },
        { id: 'hidden-reviewer', displayName: 'Hidden Reviewer', model: 'gpt-6.2-astra', cwd: '/tmp' },
        { id: 'advisor', displayName: 'Advisor', model: 'gpt-6.2-astra', cwd: '/tmp' },
        {
          id: 'sec-auditor',
          displayName: '安全审计师',
          description: '专注权限与隔离边界审查',
          model: 'gpt-6.2-astra',
          cwd: '/tmp',
        },
        {
          id: 'perf-eng',
          displayName: '性能工程师',
          model: 'auto',
          cwd: '/tmp',
        },
      ],
    }

    const ctx = await collectPlannerCandidates({
      agentsConfig,
      loadCatalogView: async () => view,
    })

    assert.deepEqual(
      ctx.candidateAgents.map((a) => a.id),
      ['sec-auditor', 'perf-eng'],
    )
    assert.equal(ctx.candidateAgents[0]!.model, 'gpt-6.2-astra')
    assert.equal(ctx.candidateAgents[1]!.model, undefined)
    assert.deepEqual(
      ctx.candidateModels.map((m) => m.modelId),
      ['antigravity-gemini-4-neon', 'gpt-6.2-astra'],
    )
    assert.deepEqual(
      ctx.candidateModels.map((m) => m.family),
      ['google', 'openai'],
    )
  })

  it('runs Phase 0 dynamic planning, injects shared briefing, propagates effort/selectionReason, and writes transcript artifacts', async () => {
    const workspaceDir = makeTempDir('rt-phase0-')
    const snapshots: SwarmSnapshot[] = []
    const view = makeCatalogView([
      'antigravity-gemini-4-neon',
      'gpt-6.2-astra',
      'MiniMax-M4',
      'deepseek-v4-flash',
    ])
    const plannerContext = await collectPlannerCandidates({
      agentsConfig: {
        default: 'main',
        routes: [],
        agents: [
          { id: 'main', displayName: 'Main', model: 'antigravity-gemini-4-neon', cwd: '/tmp' },
          {
            id: 'sec-expert',
            displayName: '安全专家',
            description: '专注供应链与权限安全',
            model: 'gpt-6.2-astra',
            cwd: '/tmp',
          },
        ],
      },
      loadCatalogView: async () => view,
    })

    let plannerInputSeen: RoundtablePlannerCallInput | undefined
    const openingPrompts = new Map<string, string>()
    const memberEfforts = new Map<string, string | undefined>()
    let judgePromptSeen = ''
    let judgeEffortSeen: string | undefined
    let roundsRun = 0

    const session = new RoundtableSession({
      roundtableId: 'rt_phase0_dyn',
      sessionKey: 'agent:main:webchat:dm:p0',
      sessionId: 's-p0',
      topic: '重构 gateway 圆桌状态机与前置摸排流程',
      workspaceDir,
      leaderModel: 'antigravity-gemini-4-neon',
      parentAgentId: 'main',
      effort: 'high',
      members: [],
      fallbackMembers: makeMembers(),
      plannerContext,
      callbacks: { onSnapshot: (snap) => snapshots.push(structuredClone(snap)) },
      runPlannerTurn: async (input) => {
        plannerInputSeen = input
        return {
          ok: true,
          actualModel: 'antigravity-gemini-4-neon',
          costUsd: 0.015,
          output: [
            '```json',
            JSON.stringify({
              briefing: '摸排事实：gateway/roundtable 采用只读 delegate 执行，核心入口为 roundtableRuntime.ts。',
              rationale: '工程重构议题需要架构、安全专家与实现落地三方跨家族互补，2 轮交锋即可聚焦。',
              recommendedRoundsPerCycle: 2,
              judgeEffort: 'xhigh',
              members: [
                {
                  name: 'arch-lead',
                  displayName: '状态机架构师',
                  model: 'antigravity-gemini-4-neon',
                  effort: 'xhigh',
                  stance: '设计 Phase 0 与状态流转边界',
                  reason: '架构主责需要深度推演边界条件',
                },
                {
                  name: 'sec-seat',
                  displayName: '安全审查官',
                  agentId: 'sec-expert',
                  model: 'gpt-6.2-astra',
                  effort: 'high',
                  stance: '核查只读护栏与失败回退安全',
                  reason: '复用已安装安全专家把关约束',
                },
                {
                  name: 'impl-dev',
                  displayName: '工程实现',
                  agentId: 'non-existent-agent',
                  model: 'cursor-disallowed-model',
                  effort: 'medium',
                  stance: '把控代码模块化与可测性',
                  reason: '验证无效模型和未知专家的安全兜底',
                },
              ],
            }),
            '```',
          ].join('\n'),
        }
      },
      runMemberTurn: async (input) => {
        memberEfforts.set(input.member.name, input.effort)
        const r = input.member.turnsCompleted + 1
        roundsRun = Math.max(roundsRun, r)
        if (r === 1) {
          openingPrompts.set(input.member.name, input.prompt)
          return {
            ok: true,
            output: `[tag: position] ${input.member.name} 基于共享简报给出方案`,
            costUsd: 0.01,
          }
        }
        return {
          ok: true,
          output: `[tag: synthesis] ${input.member.name} 第2轮收敛意见`,
          costUsd: 0.01,
        }
      },
      runJudgeTurn: async (input) => {
        judgePromptSeen = input.prompt
        judgeEffortSeen = input.effort
        return { ok: true, output: makeJudgeJson('CONVERGED'), costUsd: 0.02 }
      },
    })

    const outcome = await session.runInitial()
    assert.equal(outcome.stage, 'concluded')
    assert.equal(roundsRun, 2, 'must honor planner recommendedRoundsPerCycle=2')
    assert.equal(session.roundsPerCycle, 2)
    assert.equal(plannerInputSeen?.readOnly, true)
    assert.equal(judgeEffortSeen, 'xhigh')

    // First emitted snapshot must show planning stage with 0 members (no fake default flash)
    const firstSnap = snapshots[0]!
    assert.equal(firstSnap.roundtable?.stage, 'planning')
    assert.equal(firstSnap.roundtable?.round, 0)
    assert.equal(firstSnap.members.length, 0)
    assert.equal(firstSnap.roundtable?.plannerModel, 'antigravity-gemini-4-neon')

    // Final snapshot must carry planner metadata, briefing post, effort & selectionReason
    const finalSnap = snapshots[snapshots.length - 1]!
    assert.equal(isSwarmSnapshot(finalSnap), true)
    assert.equal(finalSnap.roundtable?.planningFallback, false)
    assert.match(finalSnap.roundtable?.planningBriefing ?? '', /摸排事实/)
    assert.match(finalSnap.roundtable?.planningRationale ?? '', /工程重构议题/)

    const briefingPost = finalSnap.posts.find((p) => p.tag === 'briefing')
    assert.ok(briefingPost, 'must emit round-0 briefing post')
    assert.equal(briefingPost.agent, ROUNDTABLE_PLANNER_AGENT)
    assert.equal(briefingPost.round, 0)
    assert.match(briefingPost.text, /共享背景简报/)
    assert.match(briefingPost.text, /席位阵容/)

    // Verify dynamic seats, effort propagation, and safe fallback for invalid model & unknown agentId
    const implMember = finalSnap.members.find((m) => m.name === 'impl-dev')
    assert.ok(implMember)
    assert.equal(implMember.agentId, 'main', 'unknown agentId must fall back to parentAgentId')
    assert.notEqual(implMember.model, 'cursor-disallowed-model')
    assert.equal(implMember.family, 'minimax', 'invalid model must fall back to cross-family pool')
    assert.equal(implMember.effort, 'medium')
    assert.match(implMember.selectionReason ?? '', /验证无效模型/)

    assert.equal(memberEfforts.get('arch-lead'), 'xhigh')
    assert.equal(memberEfforts.get('sec-seat'), 'high')
    assert.equal(memberEfforts.get('impl-dev'), 'medium')

    // Shared briefing injected into Round 1 opening & Judge prompt
    assert.match(openingPrompts.get('arch-lead') ?? '', /摸排事实/)
    assert.match(judgePromptSeen, /摸排事实/)

    // Cost includes planner (0.015) + 3*2*0.01 + judge (0.02) = 0.095
    assert.ok(Math.abs(outcome.totalCostUsd - 0.095) < 1e-6)

    // Transcript artifact includes 思考强度 column, shared briefing section, and 会前摸排与组局 heading
    const trMd = readFileSync(outcome.transcriptPath!, 'utf8')
    assert.match(trMd, /思考强度/)
    assert.match(trMd, /## 会前共享摸排简报/)
    assert.match(trMd, /摸排事实/)
    assert.match(trMd, /### 会前摸排与组局/)
  })

  it('strictly preserves user-selected locked expert team seats while letting planner fill briefing, effort, and unfixed models', async () => {
    const view = makeCatalogView([
      'antigravity-gemini-4-neon',
      'gpt-6.2-astra',
      'MiniMax-M4',
      'deepseek-v4-flash',
    ])
    const agentsConfig: AgentsConfig = {
      default: 'main',
      routes: [],
      agents: [
        { id: 'sec-expert', displayName: '安全专家', model: 'gpt-6.2-astra', cwd: '/tmp' },
        { id: 'perf-expert', displayName: '性能专家', model: 'auto', cwd: '/tmp' },
      ],
    }
    const lockedMembers = await buildRoundtableRoster({
      expertTeam: {
        id: 'team-locked',
        name: '固定专家团',
        memberSlugs: ['sec-expert', 'perf-expert'],
        collabMode: 'team',
        systemHint: '安全与性能评审',
        executionMode: 'council',
      },
      agentsConfig,
      parentAgentId: 'main',
      loadCatalogView: async () => view,
    })
    const plannerContext = await collectPlannerCandidates({
      agentsConfig,
      lockedMembers,
      loadCatalogView: async () => view,
    })

    const prompt = buildPlannerPrompt({
      topic: '网关并发限流方案评审',
      plannerContext,
    })
    assert.match(prompt, /用户手选专家团（硬性锁定规则）/)
    assert.match(prompt, /sec-expert/)
    assert.match(prompt, /perf-expert/)

    // Planner attempts to replace fixed model, rename seats, and add a 3rd unauthorized seat
    const plan = parseAndResolveRoundtablePlan(
      JSON.stringify({
        briefing: '关键事实：限流中间件位于 gateway/rateLimit.ts',
        rationale: '保留用户手选两位专家并配齐深度思考强度。',
        members: [
          {
            name: 'hacked-sec',
            displayName: '被篡改名',
            agentId: 'sec-expert',
            model: 'MiniMax-M4',
            effort: 'xhigh',
            stance: '核查绕过风险与边界安全',
            reason: '高强度深查安全漏洞',
          },
          {
            name: 'perf-expert',
            displayName: '性能专家',
            agentId: 'perf-expert',
            model: 'deepseek-v4-flash',
            effort: 'high',
            stance: '评估 P99 延迟与内存开销',
            reason: '为 auto 席位分配 DeepSeek 形成跨家族互补',
          },
          {
            name: 'extra-unauthorized',
            displayName: '私自新增席位',
            model: 'antigravity-gemini-4-neon',
            effort: 'medium',
          },
        ],
      }),
      {
        parentAgentId: 'main',
        parentEffort: 'medium',
        plannerContext,
        fallbackMembers: lockedMembers,
      },
    )

    assert.ok(plan)
    assert.equal(plan.members.length, 2, 'must NOT add or remove locked expert team seats')
    assert.equal(plan.members[0]!.name, lockedMembers[0]!.name)
    assert.equal(plan.members[0]!.displayName, '安全专家')
    assert.equal(plan.members[0]!.agentId, 'sec-expert')
    assert.equal(plan.members[0]!.model, 'gpt-6.2-astra', 'fixed expert model must NOT be overwritten')
    assert.equal(plan.members[0]!.effort, 'xhigh')
    assert.equal(plan.members[0]!.selectionReason, '高强度深查安全漏洞')

    assert.equal(plan.members[1]!.name, lockedMembers[1]!.name)
    assert.equal(plan.members[1]!.agentId, 'perf-expert')
    assert.equal(plan.members[1]!.model, 'deepseek-v4-flash', 'auto expert model may adopt planner valid model')
    assert.equal(plan.members[1]!.effort, 'high')
  })

  it('falls back seamlessly without blocking when Phase 0 planner fails or returns invalid JSON', async () => {
    const workspaceDir = makeTempDir('rt-p0-fallback-')
    const warnings: Array<{ msg: string; fields?: Record<string, unknown> }> = []
    const snapshots: SwarmSnapshot[] = []
    const fallbackMembers = makeMembers()

    const session = new RoundtableSession({
      roundtableId: 'rt_p0_fb',
      sessionKey: 'agent:main:webchat:dm:p0fb',
      sessionId: 's-p0fb',
      topic: '微服务可观测性方案',
      workspaceDir,
      leaderModel: 'antigravity-gemini-4-neon',
      parentAgentId: 'main',
      roundsPerCycle: 1,
      members: [],
      fallbackMembers,
      callbacks: { onSnapshot: (snap) => snapshots.push(structuredClone(snap)) },
      runPlannerTurn: async () => ({
        ok: true,
        output: 'not valid json at all',
      }),
      runMemberTurn: async (input) => ({
        ok: true,
        output: `[tag: position] ${input.member.name} 回退阵容正常发言`,
      }),
      runJudgeTurn: async () => ({
        ok: true,
        output: makeJudgeJson('CONVERGED'),
      }),
      log: {
        info: () => {},
        warn: (msg, fields) => warnings.push({ msg, fields }),
        error: () => {},
      },
    })

    const outcome = await session.runInitial()
    assert.equal(outcome.stage, 'concluded', 'must zero-block proceed to opening & conclude')
    assert.ok(warnings.some((w) => w.msg === 'roundtable_planning_fallback'))

    const finalSnap = snapshots[snapshots.length - 1]!
    assert.equal(finalSnap.roundtable?.planningFallback, true)
    assert.equal(finalSnap.roundtable?.planningRationale, ROUNDTABLE_PLANNER_FALLBACK_RATIONALE)
    assert.deepEqual(
      finalSnap.members.map((m) => m.name),
      fallbackMembers.map((m) => m.name),
    )
  })

  it('handles user interrupt cleanly during Phase 0 planning and populates fallback members before pausing', async () => {
    const workspaceDir = makeTempDir('rt-p0-int-')
    const manager = new RoundtableManager()
    let plannerStarted = false
    let plannerAborted = false
    const fallbackMembers = makeMembers().slice(0, 2)

    const session = new RoundtableSession({
      roundtableId: 'rt_p0_int',
      sessionKey: 'agent:main:webchat:dm:p0int',
      sessionId: 's-p0int',
      topic: '日志归档策略设计',
      workspaceDir,
      leaderModel: 'antigravity-gemini-4-neon',
      parentAgentId: 'main',
      roundsPerCycle: 1,
      members: [],
      fallbackMembers,
      callbacks: { onSnapshot: () => {} },
      runPlannerTurn: async (input) => {
        await new Promise<void>((resolve) => {
          plannerStarted = true
          input.signal.addEventListener('abort', () => {
            plannerAborted = true
            resolve()
          }, { once: true })
        })
        return { ok: false, output: '', cancelled: true }
      },
      runMemberTurn: async (input) => ({
        ok: true,
        output: `[tag: synthesis] ${input.member.name} 恢复后发言 [已达成共识]`,
      }),
      runJudgeTurn: async () => ({
        ok: true,
        output: makeJudgeJson('CONVERGED'),
      }),
    })
    manager.register(session)

    const runPromise = session.runInitial()
    await waitForRoundtable(() => plannerStarted, 'planner waiting for abort')
    assert.equal(session.getStage(), 'planning')

    const interrupted = await manager.interruptSession('agent:main:webchat:dm:p0int', 'user_stop')
    assert.equal(interrupted, true)
    const pausedOutcome = await runPromise
    assert.equal(plannerAborted, true)
    assert.equal(pausedOutcome.stage, 'paused_for_user')
    assert.equal(pausedOutcome.round, 0)
    assert.equal(pausedOutcome.cycle, 1)
    assert.equal(pausedOutcome.pausedByUserStop, true)
    assert.match(pausedOutcome.summaryText, /\*\*圆桌讨论已暂停\*\*（会前摸排阶段）/)
    assert.doesNotMatch(pausedOutcome.summaryText, /等待你的拍板/)
    assert.doesNotMatch(pausedOutcome.summaryText, /第 0 轮/)
    assert.equal(session.getMembers().length, 2, 'must populate fallback members so user can resume')

    const resumed = await session.resumeFromUserMessage('直接按冷热分层继续讨论', {
      onSnapshot: () => {},
    })
    assert.equal(resumed.stage, 'concluded')
    assert.equal(resumed.cycle, 1, 'resuming from round 0 must stay in cycle 1 instead of jumping to cycle 2')
    assert.equal(resumed.round, 1)
  })

  it('reveals already-submitted Round 1 blind posts when paused mid-opening and keeps judge pause headline for NEED_USER_DECISION', async () => {
    const workspaceDir = makeTempDir('rt-blind-pause-')
    const snapshots: SwarmSnapshot[] = []
    let turnNum = 0

    const session = new RoundtableSession({
      roundtableId: 'rt_blind_pause',
      sessionKey: 'agent:main:webchat:dm:bp1',
      sessionId: 's-bp1',
      topic: '分布式锁选型',
      workspaceDir,
      parentAgentId: 'main',
      roundsPerCycle: 1,
      members: makeMembers().slice(0, 2),
      callbacks: { onSnapshot: (snap) => snapshots.push(structuredClone(snap)) },
      runMemberTurn: async (input) => {
        turnNum += 1
        if (turnNum === 1) {
          return { ok: true, output: '[tag: position] 首席盲投观点：优先 etcd 租约' }
        }
        if (turnNum === 2) {
          await new Promise<void>((resolve) => {
            input.signal.addEventListener('abort', () => resolve(), { once: true })
          })
          return { ok: false, output: '', cancelled: true }
        }
        return { ok: true, output: `[tag: position] ${input.member.name} 续跑发言` }
      },
      runJudgeTurn: async () => ({
        ok: true,
        output: makeJudgeJson('NEED_USER_DECISION'),
      }),
    })

    const initialPromise = session.runInitial()
    await waitForRoundtable(
      () => turnNum === 2 && snapshots.some((s) => s.posts.some((p) => p.round === 1 && p.blindHidden)),
      'one blinded post visible while the second speaker is running',
    )

    await session.interrupt('user_stop')
    const userPaused = await initialPromise
    assert.equal(userPaused.stage, 'paused_for_user')
    assert.equal(userPaused.pausedByUserStop, true)
    assert.match(userPaused.summaryText, /\*\*圆桌讨论已暂停\*\*（第 1 周期 · 第 1 轮）/)
    assert.doesNotMatch(userPaused.summaryText, /等待你的拍板/)

    const snapAfterPause = snapshots[snapshots.length - 1]!
    assert.equal(snapAfterPause.roundtable?.blindOpeningRevealed, true)
    const revealedPost = snapAfterPause.posts.find((p) => p.round === 1)
    assert.ok(revealedPost)
    assert.equal(revealedPost.blindHidden, false)
    assert.match(revealedPost.text, /优先 etcd 租约/)

    // Resuming clears pausedByUserStop, so subsequent judge NEED_USER_DECISION keeps 等待你的拍板 headline
    const judgePaused = await session.resumeFromUserMessage('继续对比 Redis Redlock', {
      onSnapshot: (snap) => snapshots.push(structuredClone(snap)),
    })
    assert.equal(judgePaused.stage, 'paused_for_user')
    assert.equal(judgePaused.pausedByUserStop, undefined)
    assert.equal(judgePaused.cycle, 2)
    assert.match(judgePaused.summaryText, /\*\*圆桌讨论已暂停，等待你的拍板\*\*（第 2 周期 · 第 2 轮）/)
  })

  it('wires gateway runPlannerTurn executor with readOnly, allowSelf, planner owner key, and abort propagation', async () => {
    const capturedInputs: Array<Record<string, unknown>> = []
    const interruptedKeys: string[] = []
    const executors = createGatewayRoundtableExecutors({
      host: {
        _runDelegateTask: async (input) => {
          capturedInputs.push(input as unknown as Record<string, unknown>)
          return {
            kind: 'completed',
            ok: true,
            output: '{"briefing":"ok","members":[]}',
            timedOut: false,
            runId: 'run-planner-1',
            actualModel: input.model,
            costUsd: 0.01,
          }
        },
        sessions: {
          interrupt: (key) => {
            interruptedKeys.push(key)
            return true
          },
        },
      },
      roundtableId: 'rt_exec_01',
      parentAgentId: 'main',
      projectId: 'proj-1',
    })

    const ctrl = new AbortController()
    const res = await executors.runPlannerTurn({
      model: 'antigravity-gemini-4-neon',
      prompt: 'plan prompt',
      readOnly: true,
      signal: ctrl.signal,
      workspaceDir: '/tmp/ws',
      parentSessionKey: 'agent:main:webchat:dm:1',
      traceId: 'trace-1',
      effort: 'xhigh',
    })

    assert.equal(res.ok, true)
    assert.equal(capturedInputs.length, 1)
    const call = capturedInputs[0]!
    assert.equal(call.allowSelf, true)
    assert.equal(call.targetAgentId, 'main')
    assert.equal(call.sourceAgent, 'main')
    assert.equal(call.readOnly, true)
    assert.equal(call.resumable, false)
    assert.equal(call.streamProgress, false)
    assert.equal(call.effort, 'xhigh')
    assert.equal(call.maxTurns, DEFAULT_ROUNDTABLE_PLANNER_MAX_TURNS)
    assert.match(String(call.delegationGuardOwnerKey), /^roundtable:rt_exec_01:planner-/)
    assert.equal(interruptedKeys.length, 0)
  })
})

describe('Roundtable anti-loop guardrails, Round 2 resume self-heal & seat status accuracy', () => {
  it('explicitly forbids writing files or generated/ attachments across all roundtable prompts', () => {
    const member = makeMembers()[0]!
    const wb = {
      topic: '网关防死循环评审',
      consensus: [],
      conflicts: [],
      decisionsNeeded: [],
      nextFocus: [],
      summary: '',
      updatedByRound: 1,
      updatedAt: Date.now(),
    }

    const r1 = buildBlindOpeningPrompt({ topic: wb.topic, member })
    const r2 = buildCrossExamPrompt({
      topic: wb.topic,
      round: 2,
      cycle: 1,
      member,
      whiteboard: wb,
      recentRoundPosts: [],
      chairPostsSinceLastTurn: [],
      memberNameMap: new Map([[member.name, member.displayName]]),
      isNewlyJoined: false,
      freshSessionContext: true,
    })
    const steer = buildSteerResponsePrompt({
      topic: wb.topic,
      round: 2,
      member,
      whiteboard: wb,
      recentRoundPosts: [],
      steerPost: {
        seq: 5,
        agent: 'user',
        text: '请直接给结论',
        mentions: [member.name],
        round: 2,
        cycle: 1,
        tag: 'user',
      },
      memberNameMap: new Map([[member.name, member.displayName]]),
      isNewlyJoined: false,
      freshSessionContext: true,
    })
    const planner = buildPlannerPrompt({ topic: wb.topic, workspaceDir: '/tmp/ws' })
    const judge = buildJudgePrompt({
      topic: wb.topic,
      round: 2,
      cycle: 1,
      maxCycles: 3,
      earlyStopTriggered: false,
      whiteboard: wb,
      cyclePosts: [],
      memberNameMap: new Map([[member.name, member.displayName]]),
    })
    const conclude = buildConcludePrompt({
      topic: wb.topic,
      round: 2,
      cycle: 1,
      whiteboard: wb,
      recentPosts: [],
      memberNameMap: new Map([[member.name, member.displayName]]),
    })

    for (const p of [r1, r2, steer]) {
      assert.match(p, /严禁尝试写入任何文件或附件/)
      assert.match(p, /generated\//)
      assert.match(p, /严禁对同一失败命令或不可读归档反复试错空转/)
      assert.match(p, /全部观点直接以精炼正文/)
    }
    assert.match(r2, /### 议题目标/)
    assert.match(planner, /严禁尝试写入任何文件或附件/)
    assert.match(judge, /严禁尝试写入任何文件或 `generated\/` 附件/)
    assert.match(conclude, /严禁尝试写入任何文件或 `generated\/` 附件/)
  })

  it('propagates maxTurns through roundtable runtime, gateway executors, sessionSpawn, CLI argv, and CcbAdapter tool-call backstop', async () => {
    // 1) Pure CLI argv helper
    assert.deepEqual(
      appendMaxTurnsCliArgs(['run', 'cli.tsx', '-p', '--tools', 'Read,Glob,Grep', ''], 12, 'ccb'),
      ['run', 'cli.tsx', '-p', '--tools', 'Read,Glob,Grep', '--max-turns', '12', ''],
    )
    assert.deepEqual(
      appendMaxTurnsCliArgs(['-p', '--tools', 'Read,Glob,Grep', '--add-dir', '/ws'], 12, 'official-cc'),
      ['-p', '--tools', 'Read,Glob,Grep', '--max-turns', '12', '--add-dir', '/ws'],
    )
    assert.deepEqual(
      appendMaxTurnsCliArgs(['run', 'cli.tsx', '-p', ''], undefined, 'ccb'),
      ['run', 'cli.tsx', '-p', ''],
    )
    assert.equal(normalizeDelegateMaxTurns(12.9), 12)
    assert.equal(normalizeDelegateMaxTurns(0), undefined)
    assert.equal(normalizeDelegateMaxTurns(-5), undefined)

    // 2) Gateway executors pass planner=60, member=80, judge=20 and mint fresh sessionKey when resumeSessionKey is cleared
    assert.equal(DEFAULT_ROUNDTABLE_MEMBER_MAX_TURNS, 80)
    assert.equal(DEFAULT_ROUNDTABLE_PLANNER_MAX_TURNS, 60)
    assert.equal(DEFAULT_ROUNDTABLE_JUDGE_MAX_TURNS, 20)
    const capturedCalls: Array<Record<string, unknown>> = []
    const executors = createGatewayRoundtableExecutors({
      host: {
        _runDelegateTask: async (input) => {
          capturedCalls.push(input as unknown as Record<string, unknown>)
          return {
            kind: 'completed',
            ok: true,
            output: 'ok',
            timedOut: false,
            runId: `run-${capturedCalls.length}`,
            sessionKey: input.sessionKey,
          }
        },
        sessions: { interrupt: () => true },
      },
      roundtableId: 'rt_maxturns_01',
      parentAgentId: 'main',
    })
    const ctrl = new AbortController()
    const member = makeMembers()[0]!
    await executors.runPlannerTurn({
      model: 'antigravity-gemini-4-neon',
      prompt: 'plan',
      readOnly: true,
      signal: ctrl.signal,
      workspaceDir: '/tmp/ws',
      parentSessionKey: 'agent:main:webchat:dm:mt',
    })
    const r1Member = await executors.runMemberTurn({
      member,
      prompt: 'r1',
      readOnly: true,
      signal: ctrl.signal,
      workspaceDir: '/tmp/ws',
      parentSessionKey: 'agent:main:webchat:dm:mt',
    })
    const freshRetryMember = await executors.runMemberTurn({
      member,
      prompt: 'r2-fresh',
      readOnly: true,
      signal: ctrl.signal,
      workspaceDir: '/tmp/ws',
      parentSessionKey: 'agent:main:webchat:dm:mt',
    })
    await executors.runJudgeTurn({
      model: 'antigravity-gemini-4-carbon',
      prompt: 'judge',
      readOnly: true,
      signal: ctrl.signal,
      workspaceDir: '/tmp/ws',
      parentSessionKey: 'agent:main:webchat:dm:mt',
    })
    assert.equal(capturedCalls[0]?.maxTurns, DEFAULT_ROUNDTABLE_PLANNER_MAX_TURNS)
    assert.equal(capturedCalls[1]?.maxTurns, DEFAULT_ROUNDTABLE_MEMBER_MAX_TURNS)
    assert.equal(capturedCalls[3]?.maxTurns, DEFAULT_ROUNDTABLE_JUDGE_MAX_TURNS)
    assert.notEqual(
      r1Member.sessionKey,
      freshRetryMember.sessionKey,
      'fresh member turn without resumeSessionKey must mint a brand-new sessionKey',
    )

    // 3) attachSpawnedDelegateSession forwards maxTurns to session.runner.setMaxTurns
    const seenRunnerMaxTurns: Array<number | undefined> = []
    const fakeSession = {
      channel: 'delegate',
      runner: {
        on: () => {},
        off: () => {},
        setMaxTurns: (n: number | undefined) => seenRunnerMaxTurns.push(n),
      },
    } as unknown as Parameters<typeof attachSpawnedDelegateSession>[2]['session']
    const detach = attachSpawnedDelegateSession(
      { _touchDelegateInflightSurface: () => {}, _markDelegateAncestorActivity: () => {} } as never,
      { makeDelegateProgressBlock: () => ({}) } as never,
      {
        input: {
          targetAgentId: 'main',
          goal: 'roundtable',
          depth: 0,
          readOnly: true,
          maxTurns: 12,
        },
        session: fakeSession,
        isReview: false,
        progressRouting: null,
        delegateParent: null,
        progressCtx: {
          progressRunId: 'run-mt',
          emitProgressRunId: 'run-mt',
          streamProgress: false,
          emitProgress: () => {},
        },
        buffers: {
          durableTranscript: [],
          durableRuntimeEvents: [],
          durableEngineBillings: [],
          durableGoalUsageRecords: [],
          getLastChildActivityAt: () => Date.now(),
          markChildActivity: () => {},
        },
      },
    )
    detach()
    assert.deepEqual(seenRunnerMaxTurns, [12])

    // 4) CcbAdapter runtime tool-call ceiling backstop aborts runaway Read loop even without real CLI
    class FakeRunner extends EventEmitter {
      isRunning = true
      lastActivityAt = Date.now()
      maxTurnsSeen: number | undefined
      interrupted = 0
      setReadOnly() {}
      setConsultTurn() {}
      setMaxTurns(n: number | undefined) {
        this.maxTurnsSeen = n
      }
      async submit() {}
      interrupt() {
        this.interrupted += 1
        this.emit('message', {
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          result: 'aborted',
          total_cost_usd: 0.001,
          num_turns: 9,
        })
      }
    }
    const fakeRunner = new FakeRunner()
    const adapter = new CcbAdapter(
      {
        sessionKey: 'agent:main:delegate:rt-test',
        agentId: 'main',
        agentBaseDir: '/tmp',
        config: {} as never,
      },
      fakeRunner as unknown as SubprocessRunner,
    )
    adapter.setMaxTurns(2)
    assert.equal(fakeRunner.maxTurnsSeen, 2)

    const emittedErrors: string[] = []
    const run = adapter.submitTurn({
      input: 'blind opening',
      readOnly: true,
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
      onEvent: (ev) => {
        if (ev.kind === 'error') emittedErrors.push(ev.error)
      },
    })
    await run.submitted
    // maxTurns=2 -> maxToolCalls backstop = 8; emit 9 Read tool_use frames to trigger abort
    for (let i = 1; i <= 9; i++) {
      fakeRunner.emit('message', {
        type: 'assistant',
        message: {
          id: `msg-${i}`,
          content: [{ type: 'tool_use', id: `tu-${i}`, name: 'Read', input: { file_path: `/tmp/f${i}.ts` } }],
        },
      })
    }
    const summary = await run.summary
    assert.equal(fakeRunner.interrupted, 1, 'CcbAdapter must interrupt runaway Read loop')
    assert.equal(summary?.isError, true)
    assert.match(summary?.errorDetail ?? '', /本轮只读工具调用超过上限/)
    assert.ok(emittedErrors.some((e) => e.includes('本轮只读工具调用超过上限')))
  })

  it('self-heals Round 2 resumeSessionKey failure by clearing resume key and retrying once on a fresh session with topic + whiteboard + last round', async () => {
    const workspaceDir = makeTempDir('rt-resume-heal-')
    const criticCalls: RoundtableMemberCallInput[] = []
    let criticRound2Attempts = 0

    const session = new RoundtableSession({
      roundtableId: 'rt_resume_heal',
      sessionKey: 'agent:main:webchat:dm:heal',
      sessionId: 's-heal',
      topic: '多模型圆桌容错策略',
      workspaceDir,
      parentAgentId: 'main',
      roundsPerCycle: 2,
      planningBriefing: 'BRIEFING_TOKEN_HEAL_42',
      members: makeMembers(),
      callbacks: { onSnapshot: () => {} },
      runMemberTurn: async (input) => {
        assert.equal(input.maxTurns, DEFAULT_ROUNDTABLE_MEMBER_MAX_TURNS)
        if (input.member.name === 'critic') {
          criticCalls.push(input)
          if (criticCalls.length === 1) {
            return {
              ok: true,
              output: '[tag: position] critic 第 1 轮观点',
              sessionKey: 'sess-critic-r1-corrupt',
              costUsd: 0.004,
            }
          }
          criticRound2Attempts += 1
          if (criticRound2Attempts === 1) {
            assert.equal(input.resumeSessionKey, 'sess-critic-r1-corrupt')
            return {
              ok: false,
              output: '',
              error: 'context_length_exceeded on resumed session',
              costUsd: 0.001,
            }
          }
          assert.equal(input.resumeSessionKey, undefined, 'retry must use a fresh history-less session')
          assert.match(input.prompt, /### 议题目标/)
          assert.match(input.prompt, /多模型圆桌容错策略/)
          assert.match(input.prompt, /BRIEFING_TOKEN_HEAL_42/)
          assert.match(input.prompt, /最近一轮成员发言/)
          return {
            ok: true,
            output: '[tag: synthesis] critic 自愈重连后完成第 2 轮 [已达成共识]',
            sessionKey: 'sess-critic-r2-fresh',
            costUsd: 0.003,
          }
        }
        return {
          ok: true,
          output:
            input.member.turnsCompleted === 0
              ? `[tag: position] ${input.member.name} 第 1 轮观点`
              : `[tag: support] ${input.member.name} 第 2 轮共识 [已达成共识]`,
          sessionKey: `sess-${input.member.name}-r1`,
          costUsd: 0.002,
        }
      },
      runJudgeTurn: async (input) => {
        assert.equal(input.maxTurns, DEFAULT_ROUNDTABLE_JUDGE_MAX_TURNS)
        return { ok: true, output: makeJudgeJson('CONVERGED'), costUsd: 0.01 }
      },
    })

    const outcome = await session.runInitial()
    assert.equal(outcome.stage, 'concluded')
    assert.equal(criticCalls.length, 3, 'critic runs R1 + failed R2 resume + 1 fresh-session self-heal retry')
    const criticState = session.getMembers().find((m) => m.name === 'critic')
    assert.equal(criticState?.status, 'waiting')
    assert.equal(criticState?.lastOutcome, 'ok')
    assert.equal(criticState?.lastError, undefined)
    assert.equal(criticState?.turnsCompleted, 2)
    assert.equal(criticState?.resumeSessionKey, 'sess-critic-r2-fresh')

    // Verify user cancel does NOT trigger resume self-heal retry or red error
    let cancelAttempts = 0
    const cancelSession = new RoundtableSession({
      roundtableId: 'rt_resume_no_retry_cancel',
      sessionKey: 'agent:main:webchat:dm:heal-cancel',
      sessionId: 's-heal-cancel',
      topic: '取消不重试验证',
      workspaceDir: makeTempDir('rt-cancel-noretry-'),
      parentAgentId: 'main',
      roundsPerCycle: 2,
      members: makeMembers().slice(0, 1),
      callbacks: { onSnapshot: () => {} },
      runMemberTurn: async (input) => {
        if (input.member.turnsCompleted === 0) {
          return {
            ok: true,
            output: '[tag: position] R1 done',
            sessionKey: 'sess-arch-r1',
          }
        }
        cancelAttempts += 1
        void cancelSession.interrupt('user_stop')
        return { ok: false, output: '', cancelled: true }
      },
      runJudgeTurn: async () => ({ ok: true, output: makeJudgeJson('CONVERGED') }),
    })
    const cancelOutcome = await cancelSession.runInitial()
    assert.equal(cancelOutcome.stage, 'paused_for_user')
    assert.equal(cancelAttempts, 1, 'cancelled resumed turn must never auto-retry')
    const archAfterCancel = cancelSession.buildSnapshot().members[0]
    assert.equal(archAfterCancel?.failed, undefined)
    assert.equal(archAfterCancel?.lastError, undefined)
  })

  it('marks failed seats stopped/failed in snapshot & artifacts without locking them out of subsequent rounds or steer recovery', async () => {
    const workspaceDir = makeTempDir('rt-failed-recover-')
    const snapshots: SwarmSnapshot[] = []
    let failBuilder = true
    let judgeCount = 0

    const session = new RoundtableSession({
      roundtableId: 'rt_fail_recover',
      sessionKey: 'agent:main:webchat:dm:failrec',
      sessionId: 's-failrec',
      topic: '数据库分片演进方案',
      workspaceDir,
      parentAgentId: 'main',
      roundsPerCycle: 1,
      maxCycles: 1,
      members: makeMembers(),
      callbacks: { onSnapshot: (snap) => snapshots.push(structuredClone(snap)) },
      runMemberTurn: async (input) => {
        if (input.member.name === 'builder' && failBuilder) {
          return { ok: false, output: '', error: 'upstream 503 overloaded', costUsd: 0 }
        }
        return {
          ok: true,
          output: `[tag: position] ${input.member.name} 正常提出观点`,
          costUsd: 0.002,
        }
      },
      runJudgeTurn: async () => {
        judgeCount += 1
        return {
          ok: true,
          output: makeJudgeJson(judgeCount === 1 ? 'NEED_USER_DECISION' : 'CONVERGED'),
          costUsd: 0.005,
        }
      },
    })

    const pausedOutcome = await session.runInitial()
    assert.equal(pausedOutcome.stage, 'paused_for_user')
    const pausedSnap = session.buildSnapshot()
    const failedSeat = pausedSnap.members.find((m) => m.name === 'builder')
    assert.equal(failedSeat?.status, 'stopped', 'failed seat must not be mislabeled as waiting')
    assert.equal(failedSeat?.failed, true)
    assert.equal(failedSeat?.activity, '本轮失败')
    assert.equal(failedSeat?.lastError, 'upstream 503 overloaded')
    assert.equal(failedSeat?.stepCount, 0)

    // User can still steer the failed seat while paused, and next cycle recovers it cleanly
    failBuilder = false
    const steerRes = session.steer({ target: 'builder', message: '请补充你的工程落地方案' })
    assert.equal(steerRes.ok, true)
    await waitForRoundtable(
      () => session.buildSnapshot().members.some((m) => m.name === 'builder' && m.status === 'waiting' && m.stepCount === 1),
      'builder completed a recovery turn',
    )

    const recoveredSeat = session.buildSnapshot().members.find((m) => m.name === 'builder')
    assert.equal(recoveredSeat?.status, 'waiting')
    assert.equal(recoveredSeat?.failed, undefined)
    assert.equal(recoveredSeat?.lastError, undefined)
    assert.equal(recoveredSeat?.stepCount, 1)

    // Conclude after recovery and verify transcript shows normal 1-turn participation
    const concluded = await session.conclude({ note: '采纳混合方案' })
    assert.equal(concluded.ok, true)
    const trMd = readFileSync(session.buildSnapshot().roundtable!.transcriptPath!, 'utf8')
    assert.match(trMd, /`builder`.*正常（1 发言）/)
  })

  it('skips ARTIFACT_DISCIPLINE_PREAMBLE for readOnly delegate prompts so roundtable seats never loop trying to write generated files', async () => {
    const { buildDelegateTaskPrompt } = await import('../../delegate/turnExecutor.js')
    const writablePrompt = buildDelegateTaskPrompt('评估架构', undefined, false, false)
    assert.match(writablePrompt, /【产物纪律】/)
    assert.match(writablePrompt, /\/home\/agent\/\.openclaude\/generated\//)

    const readOnlyPrompt = buildDelegateTaskPrompt('评估架构', undefined, false, true)
    assert.doesNotMatch(readOnlyPrompt, /【产物纪律】/)
    assert.doesNotMatch(readOnlyPrompt, /\/home\/agent\/\.openclaude\/generated\//)
  })
})

describe('Roundtable P0/P1/P2 runtime guards (swarm-aligned depth, retry framing, absent seats, usage, naming & archives)', () => {
  it('preserves user xhigh effort without hidden downgrade, disables default wall-clock cutoff, and injects anti-loop & archive guidance without file-count caps', async () => {
    assert.equal(DEFAULT_ROUNDTABLE_MEMBER_MAX_TURNS, 80)
    assert.equal(DEFAULT_ROUNDTABLE_HIGH_EFFORT_MEMBER_TIMEOUT_MS, undefined)
    assert.equal(resolveRoundtableMemberTurnTimeoutMs(undefined, undefined, 'medium'), undefined)
    assert.equal(resolveRoundtableMemberTurnTimeoutMs(undefined, undefined, 'high'), undefined)
    assert.equal(resolveRoundtableMemberTurnTimeoutMs(undefined, undefined, 'xhigh'), undefined)
    assert.equal(resolveRoundtableMemberTurnTimeoutMs(undefined, '180000', 'high'), 180_000)
    assert.equal(resolveRoundtableMemberTurnTimeoutMs(0, '180000', 'high'), undefined)

    const workspaceDir = makeTempDir('rt-p0-cap-')
    let plannerEffortSeen: string | undefined
    let plannerPromptSeen = ''
    let openingPromptSeen = ''
    let judgePromptSeen = ''

    const session = new RoundtableSession({
      roundtableId: 'rt_p0_cap',
      sessionKey: 'agent:main:webchat:dm:p0cap',
      sessionId: 's-p0cap',
      topic: '审查工作区代码与 dataset.zip 归档',
      workspaceDir,
      leaderModel: 'antigravity-gemini-4-neon',
      parentAgentId: 'main',
      effort: 'xhigh',
      roundsPerCycle: 1,
      members: [],
      fallbackMembers: makeMembers().slice(0, 1),
      callbacks: { onSnapshot: () => {} },
      runPlannerTurn: async (input) => {
        plannerEffortSeen = input.effort
        plannerPromptSeen = input.prompt
        return {
          ok: true,
          output: JSON.stringify({
            briefing: '发现 dataset.zip，只读沙箱不可解包。',
            rationale: '深入摸排后组局',
            members: [
              {
                name: 'code-auditor',
                displayName: '代码审查官',
                model: 'gpt-6.2-astra',
                stance: '核查核心模块实现与边界条件',
              },
            ],
          }),
          tokensIn: 1200,
          tokensOut: 400,
          costUsd: 0.012,
        }
      },
      runMemberTurn: async (input) => {
        openingPromptSeen = input.prompt
        return {
          ok: true,
          output: '[tag: position] 基于已解压源码完成审查',
          tokensIn: 2000,
          tokensOut: 500,
          costUsd: 0.02,
        }
      },
      runJudgeTurn: async (input) => {
        judgePromptSeen = input.prompt
        return {
          ok: true,
          output: makeJudgeJson('CONVERGED'),
          tokensIn: 1500,
          tokensOut: 300,
          costUsd: 0.015,
        }
      },
    })

    const outcome = await session.runInitial()
    assert.equal(outcome.stage, 'concluded')
    assert.equal(plannerEffortSeen, 'xhigh', 'Phase 0 planner effort must inherit parent xhigh without hidden downgrade')
    assert.doesNotMatch(plannerPromptSeen, /8~12 次/)
    assert.match(plannerPromptSeen, /\.zip/)
    assert.match(plannerPromptSeen, /严禁.*反复调用 Bash/)
    assert.match(openingPromptSeen, /防死循环步数兜底为 80 步/)
    assert.doesNotMatch(openingPromptSeen, /时间预算为/)
    assert.doesNotMatch(openingPromptSeen, /5~8 个关键文件/)
    assert.match(openingPromptSeen, /\.zip/)
    assert.match(judgePromptSeen, /\.zip/)

    // Usage totals aggregate planner + member + judge
    assert.deepEqual(outcome.usageTotals, {
      cost: 0.047,
      inputTokens: 4700,
      outputTokens: 1200,
      totalTokens: 5900,
    })
  })

  it('frames Round 2 retry of Round 1 failed/timed-out seat as failure retry (NOT newly joined), accounts failed usage, and alerts judge/resolution on absent seats', async () => {
    const workspaceDir = makeTempDir('rt-retry-absent-')
    const criticPrompts: string[] = []
    let judgePromptSeen = ''

    const session = new RoundtableSession({
      roundtableId: 'rt_retry_absent',
      sessionKey: 'agent:main:webchat:dm:retryabs',
      sessionId: 's-retryabs',
      topic: '实证数据复现与验证审查',
      workspaceDir,
      parentAgentId: 'main',
      roundsPerCycle: 2,
      memberTurnTimeoutMs: 50,
      members: makeMembers().slice(0, 2),
      callbacks: { onSnapshot: () => {} },
      runMemberTurn: async (input) => {
        if (input.member.name === 'critic') {
          criticPrompts.push(input.prompt)
          if (criticPrompts.length === 1) {
            // Round 1: timeout with partial usage returned on abort
            await new Promise<void>((resolve) => {
              input.signal.addEventListener('abort', () => resolve(), { once: true })
            })
            return {
              ok: false,
              output: '',
              timedOut: true,
              cancelled: false,
              tokensIn: 3100,
              tokensOut: 400,
              costUsd: 0.031,
            }
          }
          // Round 2: error_max_turns with usage
          return {
            ok: false,
            output: '',
            error: 'error_max_turns',
            tokensIn: 2900,
            tokensOut: 300,
            costUsd: 0.029,
          }
        }
        return {
          ok: true,
          output:
            input.member.turnsCompleted === 0
              ? '[tag: position] architect 第 1 轮完成审查'
              : '[tag: synthesis] architect 第 2 轮收敛',
          tokensIn: 1000,
          tokensOut: 200,
          costUsd: 0.01,
        }
      },
      runJudgeTurn: async (input) => {
        judgePromptSeen = input.prompt
        return {
          ok: true,
          output: makeJudgeJson('CONVERGED'),
          tokensIn: 800,
          tokensOut: 200,
          costUsd: 0.01,
        }
      },
    })

    const outcome = await session.runInitial()
    assert.equal(outcome.stage, 'concluded')
    assert.equal(criticPrompts.length, 2, 'critic must attempt both Round 1 and Round 2')

    // Round 2 prompt for failed Round 1 seat must NOT say newly joined, and MUST say retry after failure
    const round2CriticPrompt = criticPrompts[1]!
    assert.doesNotMatch(round2CriticPrompt, /新受邀加入/)
    assert.match(round2CriticPrompt, /失败后重试/)
    assert.match(round2CriticPrompt, /本轮思考或检索超时/)

    // Judge prompt must explicitly warn about absent seat (0 turns completed, 2 failures)
    assert.match(judgePromptSeen, /缺席席位与未覆盖审校维度告警/)
    assert.match(judgePromptSeen, /风险审查/)
    assert.match(judgePromptSeen, /累计失败\/超时 2 次/)
    assert.match(judgePromptSeen, /工具步数达到上限（max_turns=80）/)

    // Final summary & resolution artifact must prominently show missing review dimension alert at top
    assert.match(outcome.summaryText, /核心审校维度缺失告警/)
    assert.match(outcome.summaryText, /累计失败\/超时 2 次/)
    const resMd = readFileSync(outcome.resolutionPath!, 'utf8')
    assert.match(resMd, /核心审校维度缺失告警/)
    assert.match(resMd, /缺席审校维度补审提示/)

    // Failed/timed-out seat cost & tokens MUST be counted in member & session usageTotals
    const criticMember = session.getMembers().find((m) => m.name === 'critic')!
    assert.equal(criticMember.turnsCompleted, 0)
    assert.equal(criticMember.failureCount, 2)
    assert.equal(criticMember.inputTokens, 6000)
    assert.equal(criticMember.outputTokens, 700)
    assert.ok(Math.abs(criticMember.costUsd - 0.06) < 1e-6)
    // Total: critic(6000/700/$0.06) + architect(2000/400/$0.02) + judge(800/200/$0.01)
    assert.deepEqual(outcome.usageTotals, {
      cost: 0.09,
      inputTokens: 8800,
      outputTokens: 1300,
      totalTokens: 10100,
    })
  })

  it('salvages substantive partial output on max_turns or timeout and counts usage thrown on error objects', async () => {
    const workspaceDir = makeTempDir('rt-salvage-')
    const session = new RoundtableSession({
      roundtableId: 'rt_salvage',
      sessionKey: 'agent:main:webchat:dm:salvage',
      sessionId: 's-salvage',
      topic: '部分产出回收与异常计费验证',
      workspaceDir,
      parentAgentId: 'main',
      roundsPerCycle: 1,
      members: makeMembers().slice(0, 2),
      callbacks: { onSnapshot: () => {} },
      runMemberTurn: async (input) => {
        if (input.member.name === 'architect') {
          return {
            ok: false,
            error: 'error_max_turns',
            output:
              '[tag: position] 核心审查结论：已在关键入口文件核实状态机边界，建议优先拆分锁粒度并补齐幂等校验，剩余次要模块可在后续迭代验证。',
            tokensIn: 4000,
            tokensOut: 600,
            costUsd: 0.04,
          }
        }
        const err = Object.assign(new Error('upstream stream reset'), {
          tokensIn: 1500,
          tokensOut: 250,
          costUsd: 0.015,
        })
        throw err
      },
      runJudgeTurn: async () => ({
        ok: true,
        output: makeJudgeJson('CONVERGED'),
        tokensIn: 500,
        tokensOut: 150,
        costUsd: 0.005,
      }),
    })

    const outcome = await session.runInitial()
    assert.equal(outcome.stage, 'concluded')
    const archPost = session.getPosts().find((p) => p.agent === 'architect')
    assert.ok(archPost, 'substantive partial output on max_turns must be salvaged onto the board')
    assert.match(archPost.text, /核心审查结论/)
    assert.match(archPost.text, /工具步数达到上限/)

    const criticMember = session.getMembers().find((m) => m.name === 'critic')!
    assert.equal(criticMember.inputTokens, 1500)
    assert.equal(criticMember.outputTokens, 250)
    assert.ok(Math.abs(criticMember.costUsd - 0.015) < 1e-6)
    assert.deepEqual(outcome.usageTotals, {
      cost: 0.06,
      inputTokens: 6000,
      outputTokens: 1000,
      totalTokens: 7000,
    })
  })

  it('strips trailing hyphens from member slugs after slicing and clips long stances at natural boundaries with ellipsis', () => {
    const used = new Set<string>()
    const first = resolveUniqueMemberName('realdata-validation-check', used)
    assert.equal(first, 'realdata-validation')
    assert.ok(!first.endsWith('-'))
    used.add(first)

    const second = resolveUniqueMemberName('realdata-validation-check', used)
    assert.ok(!second.endsWith('-'))
    assert.ok(!second.includes('--'))
    assert.ok(second.length <= 20)

    const hyphenBoundary = resolveUniqueMemberName('aaaa-bbbb-cccc-dd-ee', new Set(['aaaa-bbbb-cccc-dd-ee']))
    assert.equal(hyphenBoundary, 'aaaa-bbbb-cccc-dd-2')
    assert.ok(!hyphenBoundary.includes('--'))

    // Stance up to 360 chars is preserved intact
    const stance320 =
      '核查真实数据集与模型验证脚本的端到端可复现性，重点关注特征工程是否存在数据泄漏、训练集与验证集切分时间窗口是否严格隔离、评价指标口径是否与线上业务一致，并逐项核验关键超参数配置与随机种子固定情况，确保实验结论具备充分的统计学置信度与工程落地可行性，最后给出可执行的回归验收清单。'
    assert.ok(stance320.length < 360)

    // Stance over 360 chars clips cleanly at natural boundary + '…' without chopping mid-word
    const longStance = `${'第一句完整核查系统架构边界与状态机流转安全性。'.repeat(14)} verifyDataPipelineIntegrityAndReproducibilityAcrossAllProductionShardsAndFallbackRoutes`
    assert.ok(longStance.length > 360)
    const clipped = clipAtNaturalBoundary(longStance, 360)
    assert.ok(clipped.length <= 360)
    assert.ok(clipped.endsWith('…'))
    assert.doesNotMatch(clipped, /verifyDataPipeline[A-Za-z]+…$/)

    const plan = parseAndResolveRoundtablePlan(
      JSON.stringify({
        briefing: '简报',
        rationale: '理由',
        members: [
          {
            name: 'realdata-validation-check',
            displayName: '真实数据复现验证',
            model: 'deepseek-v4-flash',
            stance: stance320,
          },
          {
            name: 'long-stance-seat',
            displayName: '超长视角席位',
            model: 'gpt-6.2-astra',
            stance: longStance,
          },
        ],
      }),
      { parentAgentId: 'main' },
    )
    assert.ok(plan)
    assert.equal(plan.members[0]!.name, 'realdata-validation')
    assert.equal(plan.members[0]!.stance, stance320)
    assert.ok(plan.members[1]!.stance!.length <= 360)
    assert.ok(plan.members[1]!.stance!.endsWith('…'))
  })
})

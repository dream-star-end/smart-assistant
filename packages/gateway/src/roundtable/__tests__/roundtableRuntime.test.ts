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
import { appendRoundtableHandoffTailIfActive } from '../../inbound/turnPreamble.js'
import {
  buildBlindOpeningPrompt,
  buildCrossExamPrompt,
  buildRoundtableRoster,
  resolveRoundtableJudgeEffort,
  resolveRoundtableMemberEffort,
  resolveRoundtableMemberTurnTimeoutMs,
  ROUNDTABLE_MEMBER_TIMEOUT_ERROR,
  RoundtableManager,
  RoundtableSession,
  type CatalogViewLike,
  type RoundtableJudgeCallInput,
  type RoundtableMember,
  type RoundtableMemberCallInput,
} from '../index.js'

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
      'gpt-6.2-astra',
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
    // Wait a tick for all 3 Round 1 calls to start
    await new Promise((r) => setTimeout(r, 15))

    // Architect finishes first -> snapshot must mark blindHidden: true & redact text
    resolvers.get('architect')!('[tag: position] 架构盲投秘文-A')
    await new Promise((r) => setTimeout(r, 15))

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
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(session.getCycle(), 4)
    assert.equal(session.getRound(), 10)
    assert.equal(session.getStage(), 'paused_for_user')
  })

  it('runs Carbon judge failover chain: carbon -> neon -> gpt-6.2-astra -> leaderModel', async () => {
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
      'gpt-6.2-astra',
    ])
    assert.equal(session.buildSnapshot().roundtable?.judgeModel, 'gpt-6.2-astra')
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

    await new Promise((r) => setTimeout(r, 30))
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
    await new Promise((r) => setTimeout(r, 15))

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
    await new Promise((r) => setTimeout(r, 25))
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
    await new Promise((r) => setTimeout(r, 15))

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

describe('Roundtable OCV5-1125 speedup & robustness guardrails', () => {
  it('decouples member and judge reasoning effort from parent xhigh while honoring member overrides', async () => {
    assert.equal(resolveRoundtableMemberEffort(undefined), 'medium')
    assert.equal(resolveRoundtableMemberEffort('xhigh'), 'medium')
    assert.equal(resolveRoundtableMemberEffort('high'), 'medium')
    assert.equal(resolveRoundtableMemberEffort('low'), 'low')
    assert.equal(resolveRoundtableMemberEffort('xhigh', 'high'), 'high')
    assert.equal(resolveRoundtableMemberEffort('low', 'xhigh'), 'xhigh')

    assert.equal(resolveRoundtableJudgeEffort(undefined), 'high')
    assert.equal(resolveRoundtableJudgeEffort('xhigh'), 'high')
    assert.equal(resolveRoundtableJudgeEffort('max'), 'high')
    assert.equal(resolveRoundtableJudgeEffort('low'), 'low')
    assert.equal(resolveRoundtableJudgeEffort('medium'), 'medium')
    assert.equal(resolveRoundtableJudgeEffort('high'), 'high')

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
    assert.equal(memberEfforts.get('architect'), 'medium')
    assert.equal(memberEfforts.get('critic'), 'high')
    assert.equal(memberEfforts.get('builder'), 'medium')
    assert.equal(judgeEffortSeen, 'high')
  })

  it('enforces read-only tool call budget and concise density guidance in Round 1 and Round 2+ prompts', () => {
    const member = makeMembers()[0]!
    const r1 = buildBlindOpeningPrompt({ topic: '优化圆桌延迟', member })
    assert.match(r1, /3~5 次定向只读工具调用/)
    assert.match(r1, /禁止全仓地毯式扫描/)
    assert.match(r1, /400~800 字/)

    const r2 = buildCrossExamPrompt({
      topic: '优化圆桌延迟',
      round: 2,
      cycle: 1,
      member,
      whiteboard: {
        topic: '优化圆桌延迟',
        consensus: [],
        conflicts: [],
        decisionsNeeded: [],
        nextFocus: [],
        summary: '',
        updatedByRound: 1,
        updatedAt: Date.now(),
      },
      recentRoundPosts: [],
      chairPostsSinceLastTurn: [],
      memberNameMap: new Map([[member.name, member.displayName]]),
      isNewlyJoined: false,
    })
    assert.match(r2, /不要重复扫仓/)
    assert.match(r2, /1~2 次定向只读核对/)
    assert.match(r2, /250~500 字/)
  })

  it('aborts only a timed-out member turn without blocking the roundtable and appends abnormal-seat summary', async () => {
    assert.equal(resolveRoundtableMemberTurnTimeoutMs(undefined, undefined), 180_000)
    assert.equal(resolveRoundtableMemberTurnTimeoutMs(undefined, '45000'), 45_000)
    assert.equal(resolveRoundtableMemberTurnTimeoutMs(undefined, '0'), undefined)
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
    assert.equal(criticSnap?.status, 'waiting')
    assert.equal(criticSnap?.failed, true)
    assert.equal(criticSnap?.lastError, ROUNDTABLE_MEMBER_TIMEOUT_ERROR)

    // Summary text must surface the abnormal active seat (displayName, model, error) and omit killed seats
    assert.match(outcome.summaryText, /部分席位异常提示/)
    assert.match(outcome.summaryText, /风险审查/)
    assert.match(outcome.summaryText, /gpt-6\.2-astra/)
    assert.match(outcome.summaryText, /本轮思考或检索超时（已跳过，避免阻塞全桌）/)
    assert.doesNotMatch(outcome.summaryText, /已移除席位/)
    assert.doesNotMatch(outcome.summaryText, /should not appear in summary/)
  })
})

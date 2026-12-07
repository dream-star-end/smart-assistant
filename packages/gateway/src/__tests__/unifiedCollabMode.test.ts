/**
 * Unified 4-state collaboration mode (solo / advisor / team / swarm) and
 * top-level expert agent eligibility tests for Gateway (OCV5-1053 Phase 1).
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/unifiedCollabMode.test.ts
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { AgentDef, AgentsConfig } from '@openclaude/storage'
import { isTopLevelCollabAgent, isTopLevelInteractiveSessionKey } from '../agentVisibility.js'
import { listCollaboratorAgents } from '../collaboratorAgents.js'
import { resolveTeamReviewSetup } from '../delegate/preflightAndContext.js'
import { buildLeaderSubmitOptions } from '../inbound/finalizeInbound.js'
import { extractTurnOptions } from '../inbound/precheck.js'
import {
  applyAdvisorPreambleIfActive,
  applyTeamModePreambleIfActive,
  resolveSwarmTurnContext,
  stashSessionTurnState,
} from '../inbound/turnPreamble.js'
import type { ExtendedInboundMessage, InboundDispatchHost } from '../inbound/types.js'
import type { AgentSession } from '../sessionManager.js'

const AGENTS_CFG: AgentsConfig = {
  default: 'main',
  routes: [],
  agents: [
    { id: 'main', displayName: '全能助手', model: 'glm-5.2' },
    { id: 'coding-assistant', displayName: '编程专家', model: 'glm-5.2', source: 'marketplace' },
    { id: 'research-assistant', displayName: '科研专家', model: 'glm-5.2', source: 'marketplace' },
    { id: 'advisor', displayName: '顾问', model: 'gpt-6-astra' },
    { id: 'hidden-reviewer', displayName: '隐藏审查员', model: 'gpt-6-astra' },
  ],
}

function makeHost(): InboundDispatchHost {
  const hiddenResets: string[] = []
  const memberResets: string[] = []
  return {
    lastActiveChannel: new Map(),
    deps: {
      config: {
        gateway: { port: 18789 },
        defaults: { model: 'glm-5.2' },
      },
    },
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    sessions: {
      resolveAntigravitySwarmTarget: () => undefined,
    },
    _getAgentsConfig: async () => AGENTS_CFG,
    _freezeAdvisorTurn: async (requested: string) => ({ ok: true as const, advisorModel: requested }),
    _hiddenDelegateGuard: { resetForParent: (k: string) => hiddenResets.push(k) },
    _memberDelegateGuard: { resetForParent: (k: string) => memberResets.push(k) },
    _turnDelegatedNonHiddenByParent: new Set<string>(),
  } as unknown as InboundDispatchHost
}

function makeFrame(overrides: Partial<ExtendedInboundMessage> = {}): ExtendedInboundMessage {
  return {
    type: 'inbound.message',
    channel: 'webchat',
    peer: { id: 'wsess-collab-1', kind: 'dm' },
    content: { text: '帮我完成任务', media: [] },
    _userId: '1',
    ...overrides,
  } as ExtendedInboundMessage
}

function makeSession(agentId: string, sessionKey: string): AgentSession {
  return {
    sessionKey,
    agentId,
    channel: 'webchat',
    peerId: 'wsess-collab-1',
    userId: '1',
    turns: 0,
    runner: {},
  } as unknown as AgentSession
}

const NOOP_ROUTE_BUILDERS = {
  buildCodex: () => null,
  buildGrok: () => null,
  buildZcode: () => null,
  buildAntigravity: () => null,
}

describe('top-level collaboration eligibility predicates', () => {
  it('allows main and user experts while rejecting hidden system roles and empty ids', () => {
    assert.equal(isTopLevelCollabAgent('main'), true)
    assert.equal(isTopLevelCollabAgent('coding-assistant'), true)
    assert.equal(isTopLevelCollabAgent('research-assistant'), true)
    assert.equal(isTopLevelCollabAgent('personal-butler'), true)
    assert.equal(isTopLevelCollabAgent('advisor'), false)
    assert.equal(isTopLevelCollabAgent('hidden-reviewer'), false)
    assert.equal(isTopLevelCollabAgent(''), false)
    assert.equal(isTopLevelCollabAgent(undefined), false)
  })

  it('distinguishes top-level interactive session keys from delegate/cron/inter/advisor sessions', () => {
    assert.equal(isTopLevelInteractiveSessionKey('agent:main:webchat:dm:s1'), true)
    assert.equal(isTopLevelInteractiveSessionKey('agent:coding-assistant:webchat:dm:s1'), true)
    assert.equal(isTopLevelInteractiveSessionKey('agent:coding-assistant:delegate:d1'), false)
    assert.equal(isTopLevelInteractiveSessionKey('agent:main:cron:job1'), false)
    assert.equal(isTopLevelInteractiveSessionKey('agent:main:inter:peer1'), false)
    assert.equal(isTopLevelInteractiveSessionKey('advisor:turn1:c1'), false)
  })
})

describe('extractTurnOptions four-state collabMode normalization', () => {
  it('normalizes explicit collabMode, legacy swarmMode/teamMode, and precedence', () => {
    const host = makeHost()
    const agent: AgentDef = AGENTS_CFG.agents[1]!

    const explicitSwarm = extractTurnOptions(
      host,
      makeFrame({ collabMode: 'swarm' }),
      agent,
      'agent:coding-assistant:webchat:dm:s1',
      'agy-pro-high',
      undefined,
      NOOP_ROUTE_BUILDERS,
    )
    assert.equal(explicitSwarm.inboundCollabMode, 'swarm')
    assert.equal(explicitSwarm.swarmMode, true)

    const legacySwarm = extractTurnOptions(
      host,
      makeFrame({ swarmMode: true }),
      agent,
      'agent:coding-assistant:webchat:dm:s1',
      'agy-pro-high',
      undefined,
      NOOP_ROUTE_BUILDERS,
    )
    assert.equal(legacySwarm.inboundCollabMode, 'swarm')
    assert.equal(legacySwarm.swarmMode, true)

    const explicitTeamWinsOverLegacySwarm = extractTurnOptions(
      host,
      makeFrame({ collabMode: 'team', swarmMode: true }),
      agent,
      'agent:coding-assistant:webchat:dm:s1',
      'glm-5.2',
      undefined,
      NOOP_ROUTE_BUILDERS,
    )
    assert.equal(explicitTeamWinsOverLegacySwarm.inboundCollabMode, 'team')
    assert.equal(explicitTeamWinsOverLegacySwarm.swarmMode, false)
  })
})

describe('non-main experts can activate advisor, team, and swarm modes', () => {
  it('coding-assistant activates team mode, excludes self from members, includes main & other experts, and sets team leader submit policy', async () => {
    const host = makeHost()
    const agent = AGENTS_CFG.agents.find((a) => a.id === 'coding-assistant')!
    const sessionKey = 'agent:coding-assistant:webchat:dm:wsess-team-1'
    const session = makeSession(agent.id, sessionKey)
    const frame = makeFrame({ agentId: agent.id, collabMode: 'team' })
    const turnOpts = extractTurnOptions(
      host,
      frame,
      agent,
      sessionKey,
      'glm-5.2',
      undefined,
      NOOP_ROUTE_BUILDERS,
    )
    const swarmCtx = resolveSwarmTurnContext({
      host,
      frame,
      agent,
      session,
      sessionKey,
      safeModelForRouting: 'glm-5.2',
      turnAuthority: undefined,
      isAntigravityAuthority: false,
      inboundCollabMode: turnOpts.inboundCollabMode,
      swarmMode: turnOpts.swarmMode,
      rawUserText: '重构整个模块并审查',
    })
    assert.equal(swarmCtx.teamMode, true)
    assert.equal(swarmCtx.effectiveCollabMode, 'team')

    const withTeam = await applyTeamModePreambleIfActive({
      host,
      agent,
      sessionKey,
      safeModelForRouting: 'glm-5.2',
      teamMode: swarmCtx.teamMode,
      finalText: '重构整个模块并审查',
      requireLocalEngines: false,
      listCollaboratorAgents,
    })
    assert.match(withTeam, /【团队模式已开启】/)
    assert.match(withTeam, /- `main`（全能助手）/)
    assert.match(withTeam, /- `research-assistant`（科研专家）/)
    assert.doesNotMatch(withTeam, /- `coding-assistant`/)
    assert.doesNotMatch(withTeam, /- `advisor`/)
    assert.doesNotMatch(withTeam, /- `hidden-reviewer`/)

    stashSessionTurnState({
      host,
      session,
      sessionKey,
      agent,
      effectiveAgent: agent,
      teamMode: swarmCtx.teamMode,
      inboundCollabMode: swarmCtx.effectiveCollabMode,
      isAntigravitySwarmActive: swarmCtx.isAntigravitySwarmActive,
      advisorTurnAllowed: false,
      frozenAdvisorModel: '',
      rawUserText: '重构整个模块并审查',
      text: '重构整个模块并审查',
      finalText: withTeam,
      turnTraceId: 'a'.repeat(32),
      stripAdvisorPreambleFromInjected: (s) => s,
    })
    assert.equal(session._teamModeTurn, true)
    assert.equal(session._collabModeTurn, 'team')

    const submitOpts = buildLeaderSubmitOptions({
      host,
      frame,
      agent,
      session,
      sessionKey,
      turnOpts,
      teamMode: swarmCtx.teamMode,
      turnReadOnly: false,
      emitContextRebuilt: () => {},
      onLeaderEvent: () => {},
      getTurnOutcome: () => ({ turnErrored: false, leaderFinalCount: 0 }),
      markReplayTerminalized: () => {},
      settleInboundTurnEndPermissions: () => {},
    })
    assert.equal(submitOpts.collabAgentPolicy, 'team-mode-prefer-delegate')
  })

  it('research-assistant activates advisor mode and populates _collabModeTurn and _advisorTurn', async () => {
    const host = makeHost()
    const agent = AGENTS_CFG.agents.find((a) => a.id === 'research-assistant')!
    const sessionKey = 'agent:research-assistant:webchat:dm:wsess-adv-1'
    const session = makeSession(agent.id, sessionKey)
    const frame = makeFrame({
      agentId: agent.id,
      collabMode: 'advisor',
      advisorModel: 'gpt-6-astra',
    })

    const advisorRes = await applyAdvisorPreambleIfActive({
      host,
      frame,
      agent,
      sessionKey,
      safeModelForRouting: 'glm-5.2',
      turnAuthority: undefined,
      inboundCollabMode: 'advisor',
      isAntigravitySwarmActive: false,
      finalText: '帮我审阅实验设计',
      advisorPreamble: () => '[ADVISOR_PREAMBLE]\n',
      advisorConsultParentReason: 'unsupported',
      isAdvisorConsultParentEngine: () => true,
      deliverEarlyReject: () => {
        throw new Error('should not reject')
      },
    })
    assert.equal(advisorRes.ok, true)
    if (!advisorRes.ok) return
    assert.equal(advisorRes.advisorTurnAllowed, true)
    assert.equal(advisorRes.frozenAdvisorModel, 'gpt-6-astra')
    assert.match(advisorRes.finalText, /^\[ADVISOR_PREAMBLE\]/)

    stashSessionTurnState({
      host,
      session,
      sessionKey,
      agent,
      effectiveAgent: agent,
      teamMode: false,
      inboundCollabMode: 'advisor',
      isAntigravitySwarmActive: false,
      advisorTurnAllowed: advisorRes.advisorTurnAllowed,
      frozenAdvisorModel: advisorRes.frozenAdvisorModel,
      rawUserText: '帮我审阅实验设计',
      text: '帮我审阅实验设计',
      finalText: advisorRes.finalText,
      turnTraceId: 'b'.repeat(32),
      stripAdvisorPreambleFromInjected: (s) => s,
    })
    assert.equal(session._collabModeTurn, 'advisor')
    assert.equal(session._teamModeTurn, false)
    assert.equal(session._advisorTurn?.advisorModel, 'gpt-6-astra')
  })

  it('non-main expert activates swarm via collabMode="swarm" and /swarm overrides team on Antigravity turns', () => {
    const host = makeHost()
    const agent = AGENTS_CFG.agents.find((a) => a.id === 'research-assistant')!
    const sessionKey = 'agent:research-assistant:webchat:dm:wsess-swarm-1'
    const session = makeSession(agent.id, sessionKey)

    const swarmFrame = makeFrame({ agentId: agent.id, collabMode: 'swarm' })
    const swarmCtx = resolveSwarmTurnContext({
      host,
      frame: swarmFrame,
      agent,
      session,
      sessionKey,
      safeModelForRouting: 'agy-pro-high',
      turnAuthority: undefined,
      isAntigravityAuthority: true,
      inboundCollabMode: 'swarm',
      swarmMode: true,
      rawUserText: '并行分析三个子目录',
    })
    assert.equal(swarmCtx.effectiveSwarmMode, true)
    assert.equal(swarmCtx.isAntigravitySwarmActive, true)
    assert.equal(swarmCtx.effectiveCollabMode, 'swarm')
    assert.equal(swarmCtx.teamMode, false)

    stashSessionTurnState({
      host,
      session,
      sessionKey,
      agent,
      effectiveAgent: agent,
      teamMode: swarmCtx.teamMode,
      inboundCollabMode: swarmCtx.effectiveCollabMode,
      isAntigravitySwarmActive: swarmCtx.isAntigravitySwarmActive,
      advisorTurnAllowed: false,
      frozenAdvisorModel: '',
      rawUserText: '并行分析三个子目录',
      text: '并行分析三个子目录',
      finalText: '并行分析三个子目录',
      turnTraceId: 'c'.repeat(32),
      stripAdvisorPreambleFromInjected: (s) => s,
    })
    assert.equal(session._collabModeTurn, 'swarm')
    assert.equal(session._teamModeTurn, false)

    // Explicit /swarm slash command takes precedence over incoming team mode on Antigravity
    const slashFrame = makeFrame({ agentId: agent.id, collabMode: 'team' })
    const slashCtx = resolveSwarmTurnContext({
      host,
      frame: slashFrame,
      agent,
      session,
      sessionKey,
      safeModelForRouting: 'agy-pro-high',
      turnAuthority: undefined,
      isAntigravityAuthority: true,
      inboundCollabMode: 'team',
      swarmMode: false,
      rawUserText: '/swarm 并行调研',
    })
    assert.equal(slashCtx.isAntigravitySwarmActive, true)
    assert.equal(slashCtx.effectiveCollabMode, 'swarm')
    assert.equal(slashCtx.teamMode, false)
  })
})

describe('internal roles, nested delegate sessions, and adapters stay strictly blocked', () => {
  it('blocks advisor/team/swarm for hidden roles, delegate/cron sessions, and external adapters', async () => {
    const host = makeHost()
    const fakeAdapter = { id: 'wechat' } as never

    const cases: Array<{ label: string; agent: AgentDef; sessionKey: string; adapter?: never }> = [
      { label: 'hidden-reviewer', agent: AGENTS_CFG.agents[4]!, sessionKey: 'agent:hidden-reviewer:webchat:dm:s1' },
      { label: 'advisor role', agent: AGENTS_CFG.agents[3]!, sessionKey: 'agent:advisor:webchat:dm:s1' },
      { label: 'delegate sub-session', agent: AGENTS_CFG.agents[1]!, sessionKey: 'agent:coding-assistant:delegate:sub-1' },
      { label: 'cron session', agent: AGENTS_CFG.agents[1]!, sessionKey: 'agent:coding-assistant:cron:job-1' },
      { label: 'external adapter', agent: AGENTS_CFG.agents[1]!, sessionKey: 'agent:coding-assistant:wechat:dm:u1', adapter: fakeAdapter },
    ]

    for (const tc of cases) {
      const session = makeSession(tc.agent.id, tc.sessionKey)
      const frame = makeFrame({ agentId: tc.agent.id, collabMode: 'team' })
      const teamOut = await applyTeamModePreambleIfActive({
        host,
        adapter: tc.adapter,
        agent: tc.agent,
        sessionKey: tc.sessionKey,
        safeModelForRouting: 'glm-5.2',
        teamMode: true,
        finalText: 'task',
        requireLocalEngines: false,
        listCollaboratorAgents,
      })
      assert.equal(teamOut, 'task', `${tc.label}: team preamble must not inject`)

      const advOut = await applyAdvisorPreambleIfActive({
        host,
        adapter: tc.adapter,
        frame: makeFrame({ agentId: tc.agent.id, collabMode: 'advisor', advisorModel: 'gpt-6-astra' }),
        agent: tc.agent,
        sessionKey: tc.sessionKey,
        safeModelForRouting: 'glm-5.2',
        turnAuthority: undefined,
        inboundCollabMode: 'advisor',
        isAntigravitySwarmActive: false,
        finalText: 'task',
        advisorPreamble: () => '[ADVISOR]\n',
        advisorConsultParentReason: 'unsupported',
        isAdvisorConsultParentEngine: () => true,
        deliverEarlyReject: () => {
          throw new Error('should not reject')
        },
      })
      assert.equal(advOut.ok, true, tc.label)
      if (advOut.ok) assert.equal(advOut.advisorTurnAllowed, false, tc.label)

      stashSessionTurnState({
        host,
        session,
        sessionKey: tc.sessionKey,
        agent: tc.agent,
        effectiveAgent: tc.agent,
        adapter: tc.adapter,
        teamMode: true,
        inboundCollabMode: 'team',
        isAntigravitySwarmActive: false,
        advisorTurnAllowed: false,
        frozenAdvisorModel: '',
        rawUserText: 'task',
        text: 'task',
        finalText: 'task',
        turnTraceId: 'd'.repeat(32),
        stripAdvisorPreambleFromInjected: (s) => s,
      })
      assert.equal(session._teamModeTurn, false, `${tc.label}: _teamModeTurn must be false`)
      assert.equal(session._collabModeTurn, 'solo', `${tc.label}: _collabModeTurn must be solo`)

      const submitOpts = buildLeaderSubmitOptions({
        host,
        frame,
        adapter: tc.adapter,
        agent: tc.agent,
        session,
        sessionKey: tc.sessionKey,
        turnOpts: extractTurnOptions(host, frame, tc.agent, tc.sessionKey, 'glm-5.2', undefined, NOOP_ROUTE_BUILDERS),
        teamMode: true,
        turnReadOnly: false,
        emitContextRebuilt: () => {},
        onLeaderEvent: () => {},
        getTurnOutcome: () => ({ turnErrored: false, leaderFinalCount: 0 }),
        markReplayTerminalized: () => {},
        settleInboundTurnEndPermissions: () => {},
      })
      assert.equal(submitOpts.collabAgentPolicy, undefined, `${tc.label}: collabAgentPolicy must be unset`)
    }
  })

  it('resolveTeamReviewSetup allows non-main top-level team leader and 409-rejects nested delegates and hidden roles', async () => {
    const sessions = new Map<string, Partial<AgentSession>>([
      [
        'agent:coding-assistant:webchat:dm:s1',
        { agentId: 'coding-assistant', _teamModeTurn: true, _currentTurnUserText: 'implement feature' },
      ],
      [
        'agent:coding-assistant:delegate:sub-1',
        {
          agentId: 'coding-assistant',
          _teamModeTurn: true,
          parentSessionKey: 'agent:coding-assistant:webchat:dm:s1',
          _currentTurnUserText: 'subtask',
        },
      ],
      [
        'agent:advisor:webchat:dm:s2',
        { agentId: 'advisor', _teamModeTurn: true, _currentTurnUserText: 'bad' },
      ],
    ])
    const host = {
      sessions: { getByKey: (k: string) => sessions.get(k) },
      deps: { config: { defaults: { model: 'glm-5.2' } } },
      log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    } as never
    const deps = { isReviewRequireLocalEngines: () => false } as never

    const okExpert = await resolveTeamReviewSetup(host, deps, {
      targetAgentId: 'hidden-reviewer',
      goal: 'review draft',
      context: 'draft text',
      sourceAgent: 'coding-assistant',
      parentSessionKey: 'agent:coding-assistant:webchat:dm:s1',
      depth: 0,
    })
    assert.equal(okExpert.ok, true)

    const deniedDepth = await resolveTeamReviewSetup(host, deps, {
      targetAgentId: 'hidden-reviewer',
      goal: 'review draft',
      context: 'draft text',
      sourceAgent: 'coding-assistant',
      parentSessionKey: 'agent:coding-assistant:webchat:dm:s1',
      depth: 1,
    })
    assert.equal(deniedDepth.ok, false)
    if (!deniedDepth.ok) assert.equal(deniedDepth.result.kind, 'rejected')
    if (!deniedDepth.ok && deniedDepth.result.kind === 'rejected') {
      assert.equal(deniedDepth.result.httpStatus, 409)
    }

    const deniedNestedDelegate = await resolveTeamReviewSetup(host, deps, {
      targetAgentId: 'hidden-reviewer',
      goal: 'review draft',
      context: 'draft text',
      sourceAgent: 'coding-assistant',
      parentSessionKey: 'agent:coding-assistant:delegate:sub-1',
      depth: 0,
    })
    assert.equal(deniedNestedDelegate.ok, false)
    if (!deniedNestedDelegate.ok && deniedNestedDelegate.result.kind === 'rejected') {
      assert.equal(deniedNestedDelegate.result.httpStatus, 409)
    }

    const deniedHidden = await resolveTeamReviewSetup(host, deps, {
      targetAgentId: 'hidden-reviewer',
      goal: 'review draft',
      context: 'draft text',
      sourceAgent: 'advisor',
      parentSessionKey: 'agent:advisor:webchat:dm:s2',
      depth: 0,
    })
    assert.equal(deniedHidden.ok, false)
    if (!deniedHidden.ok && deniedHidden.result.kind === 'rejected') {
      assert.equal(deniedHidden.result.httpStatus, 409)
    }
  })
})

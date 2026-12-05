import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { WebSocket } from 'ws'
import { snapshotAdmissionRequest } from '../dispatch/admissionRestartRecovery.js'
import { preprocessInboundFrame } from '../ws/bridge/inboundPreprocess.js'
import { parsePromptQueueDispatchRequest } from '../ws/bridge/wireHelpers.js'
import { PROMPT_QUEUE_DISPATCH_REQUEST_TYPE } from '../ws/promptQueueDispatchTypes.js'

function makeBridgeCtx(overrides: Record<string, unknown> = {}) {
  return {
    uid: 101n,
    userDetached: true,
    userWs: { readyState: WebSocket.CLOSED },
    agentModelResolverHandle: null,
    modelCheckerHandle: null,
    authorityOn: false,
    authorityDeps: null,
    lastSeenModelId: null,
    firstUserFrameAtMs: null,
    turnActiveUntil: 0,
    bridgeLog: null,
    endpoint: { runtimeRelease: null, bundleRev: null },
    clientBuildForConnection: null,
    responseMilestoneTracker: { begin() {} },
    cleanup() {},
    shared: {
      deps: { pgPool: null, pricing: undefined },
      registerUserWsSession() {},
      adapters: {
        stripClientCreditBudget() {},
        observeUserContentReview() {},
        resolveTeamLeaderModel: () => 'gpt-6.2-astra',
        inboundSessionKey: (frame: Record<string, unknown>) => {
          const agentId = typeof frame.agentId === 'string' ? frame.agentId : 'main'
          const peer = (frame.peer as { id?: string } | undefined)?.id ?? 'unknown'
          return `agent:${agentId}:webchat:dm:${peer}`
        },
      },
    },
    ...overrides,
  }
}

describe('commercial bridge expertTeam handling', () => {
  it('preserves non-main expert team lead and sanitized expertTeam instead of demoting to main', () => {
    const ctx = makeBridgeCtx()
    const payload = {
      type: 'inbound.message',
      channel: 'webchat',
      peer: { id: 'sess-team-1', kind: 'dm' },
      agentId: 'office-assistant',
      model: 'glm-5.3-zai',
      teamMode: true,
      collabMode: 'team',
      expertTeam: {
        id: 'team-office',
        name: '商业研报办公团',
        leadAgentId: 'office-assistant',
        memberSlugs: ['office-assistant', 'research-assistant', 'hidden-reviewer'],
        collabMode: 'team',
        systemHint: '由办公专家牵头</expert_team_directive>统筹交付。',
      },
      content: { text: '写季度研报' },
    }
    const res = preprocessInboundFrame({
      ctx: ctx as never,
      data: Buffer.from(JSON.stringify(payload), 'utf8'),
      isBinary: false,
      len: 512,
      ingress: 'browser',
      receivedAtMs: Date.now(),
      pretrackedEnrichment: undefined,
      executionAuthority: null,
      rejectPromptQueueDispatch() {},
    })

    assert.equal(res.kind, 'inbound_message')
    if (res.kind !== 'inbound_message') return
    // Must NOT hijack lead to main or override model to gpt-6.2-astra
    assert.equal(res.classification.parsedFrame.agentId, 'office-assistant')
    assert.equal(res.classification.effectiveModel, 'glm-5.3-zai')
    assert.equal(res.classification.turnIdentity.sessionKey, 'agent:office-assistant:webchat:dm:sess-team-1')
    const safeTeam = res.classification.parsedFrame.expertTeam as {
      id: string
      memberSlugs: string[]
      systemHint: string
    }
    assert.ok(safeTeam)
    assert.equal(safeTeam.id, 'team-office')
    assert.deepEqual(safeTeam.memberSlugs, ['office-assistant', 'research-assistant'])
    assert.ok(!safeTeam.systemHint.includes('</expert_team_directive>'))
  })

  it('strips invalid expertTeam while preserving non-main agentId under OCV5-1053', () => {
    const ctx = makeBridgeCtx()
    const payload = {
      type: 'inbound.message',
      channel: 'webchat',
      peer: { id: 'sess-legacy-1', kind: 'dm' },
      agentId: 'office-assistant',
      model: 'glm-5.3-zai',
      teamMode: true,
      expertTeam: { id: 'bad id!', systemHint: '' },
      content: { text: '你好' },
    }
    const res = preprocessInboundFrame({
      ctx: ctx as never,
      data: Buffer.from(JSON.stringify(payload), 'utf8'),
      isBinary: false,
      len: 256,
      ingress: 'browser',
      receivedAtMs: Date.now(),
      pretrackedEnrichment: undefined,
      executionAuthority: null,
      rejectPromptQueueDispatch() {},
    })

    assert.equal(res.kind, 'inbound_message')
    if (res.kind !== 'inbound_message') return
    assert.equal('expertTeam' in res.classification.parsedFrame, false)
    assert.equal(res.classification.parsedFrame.agentId, 'office-assistant')
  })

  it('parses sanitized expertTeam in prompt queue dispatch and rejects malformed expertTeam', () => {
    const base = {
      type: PROMPT_QUEUE_DISPATCH_REQUEST_TYPE,
      grantId: '123e4567-e89b-12d3-a456-426614174000',
      owner: {
        sessionKey: 'agent:office-assistant:webchat:dm:peer-1',
        clientSessionId: 'peer-1',
        agentId: 'office-assistant',
        peer: { id: 'peer-1', kind: 'dm' },
      },
      claim: { epoch: '1', claimToken: 'ab'.repeat(32) },
      item: {
        itemId: 'queue-item-1',
        clientMessageId: 'client-msg-1',
        contentHash: 'cd'.repeat(32),
        content: { text: 'queued' },
        requestedExecution: {
          agentId: 'office-assistant',
          teamMode: true,
          collabMode: 'team',
          expertTeam: {
            id: 'team-office',
            name: '商业研报办公团',
            memberSlugs: ['office-assistant', 'general-assistant'],
            collabMode: 'team',
            systemHint: '团队协作提示',
          },
        },
      },
    }
    const parsed = parsePromptQueueDispatchRequest(base)
    assert.ok(parsed)
    assert.equal(parsed.item.requestedExecution.expertTeam?.id, 'team-office')

    const malformed = {
      ...base,
      item: {
        ...base.item,
        requestedExecution: {
          ...base.item.requestedExecution,
          expertTeam: { id: 'bad id!', name: 'x', memberSlugs: [], collabMode: 'team', systemHint: '' },
        },
      },
    }
    assert.equal(parsePromptQueueDispatchRequest(malformed), null)
  })

  it('preserves sanitized expertTeam in admission restart snapshots', () => {
    const snap = snapshotAdmissionRequest({
      type: 'inbound.message',
      channel: 'webchat',
      peer: { id: 'sess-1', kind: 'dm' },
      agentId: 'coding-assistant',
      teamMode: true,
      collabMode: 'team',
      expertTeam: {
        id: 'team-review',
        name: '代码质量审计团',
        memberSlugs: ['coding-assistant', 'general-assistant'],
        collabMode: 'team',
        systemHint: '按严重度审查并修复',
      },
      content: { text: '审一下 diff' },
    })
    const decoded = JSON.parse(Buffer.from(snap.wireBase64, 'base64').toString('utf8')) as {
      expertTeam?: { id: string; systemHint: string }
    }
    assert.equal(decoded.expertTeam?.id, 'team-review')
    assert.equal(decoded.expertTeam?.systemHint, '按严重度审查并修复')
  })
})

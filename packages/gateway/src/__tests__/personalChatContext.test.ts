import assert from 'node:assert/strict'
import test from 'node:test'
import type { PersonalChatContext } from '@openclaude/protocol'
import { buildLeaderSubmitOptions } from '../inbound/finalizeInbound.js'
import type { ExtendedInboundMessage } from '../inbound/types.js'
import { personalChatSuffix } from '../session/personalChatContext.js'
import {
  type SubmitContextPrepDeps,
  prepareSubmitRunnerPayload,
} from '../session/submitContextPrep.js'
import type { TurnUserInput } from '../session/types.js'
import type { AgentSession } from '../sessionTypes.js'

const context: PersonalChatContext = {
  group: false,
  platform: 'qq',
  states: {
    wechat: 'online',
    qq: 'online',
    wecom: 'retrying',
    feishu: 'paused',
    dingtalk: 'failed',
  },
}

test('only enumerated per-turn facts reach the model; a group cannot include a private roster', () => {
  const suffix = personalChatSuffix(context)
  assert.match(
    suffix,
    /QQ私聊.*微信（在线）.*企业微信（重连中）.*飞书（已暂停）.*钉钉（连接失败）.*不代表可主动推送/,
  )
  const observed = personalChatSuffix({
    ...context,
    health: { wechat: { text: 'ok', send: 'limited' }, qq: { push: 'failed' } },
  })
  assert.match(observed, /微信:文字成功、发件受限；QQ:主动推送失败/)
  const flags = {
    notify: false,
    quiet: true,
    agent: 'expert',
    sync: false,
    route: 'backup',
    observedAt: 1789000000000,
  }
  assert.match(
    personalChatSuffix({ ...context, health: { qq: flags } }),
    /完成提醒关.*备用通知.*免打扰中.*私聊助手=expert.*最近能力记录/,
  )
  assert.equal(personalChatSuffix({ ...context, health: { qq: { ...flags, agent: '<bad>' } } }), '')
  assert.equal(personalChatSuffix({ group: true, platform: 'qq', health: { qq: flags } }), '')
  assert.equal(personalChatSuffix({ ...context, health: { qq: { other: 'secret' } } }), '')
  assert.equal(
    personalChatSuffix({ group: true, platform: 'qq', health: { qq: { text: 'ok' } } }),
    '',
  )
  assert.match(suffix, /最多原生回传 1 件.*勿声称已送达/)
  assert.match(personalChatSuffix({ group: true, platform: 'wecom' }), /禁止分享私有链接.*AMR 2MB/)
  assert.doesNotMatch(personalChatSuffix({ group: false, states: { qq: 'online' } }), /generated/)
  assert.match(personalChatSuffix({ group: false, states: {} }), /个人配对渠道.*无/)
  assert.match(personalChatSuffix({ group: true, platform: 'feishu' }), /飞书群聊/)
  assert.equal(personalChatSuffix({ ...context, group: true }), '')
  assert.equal(personalChatSuffix({ ...context, token: 'invalid' }), '')
  assert.equal(personalChatSuffix({ group: false, states: { wechat: 'invalid' } }), '')
})

const sessionKey = 'agent:main:webchat:dm:fixture'
const history = [
  { role: 'user', text: 'old' },
  { role: 'assistant', text: 'prior result' },
]
const request = '我接入了哪些渠道？'

async function prepare(
  trusted: boolean, input: TurnUserInput, extra: Partial<AgentSession> = {},
  overrides: Partial<SubmitContextPrepDeps> = {},
) {
  const frame: ExtendedInboundMessage = {
    type: 'inbound.message',
    channel: 'webchat',
    peer: { id: 'fixture', kind: 'dm' },
    clientMessageId: 'm-snapshot',
    idempotencyKey: 'web:m-snapshot:0',
    ts: 1,
    content: { text: request },
    _chatAppsContext: context,
  }
  const session = {
    sessionKey,
    channel: 'webchat',
    peerId: 'fixture',
    agentId: 'main',
    runner: { capabilities: { historyMode: 'native-resume' } },
    turns: 0,
    currentUserText: request,
    providerTag: 'codex',
    ...extra,
  } as AgentSession
  const opts = buildLeaderSubmitOptions({
    host: { trustedGoalFrames: new WeakSet(trusted ? [frame] : []) } as never,
    sessionKey,
    session,
    frame,
    agent: { id: 'main' } as never,
    turnOpts: { safeClientMessageId: frame.clientMessageId } as never,
    turnReadOnly: false,
    teamMode: false,
    masterHistoricalMessages: history,
    emitContextRebuilt() {},
    onLeaderEvent() {},
    getTurnOutcome: () => ({ turnErrored: false, leaderFinalCount: 0 }),
    markReplayTerminalized() {},
    settleInboundTurnEndPermissions() {},
  })
  const deps: SubmitContextPrepDeps = {
    buildModeTitle: () => '',
    withBuildModeWorkflow: async (v) => v,
    attachHistoricalContextImages: ({ payload }) => payload,
    isRemoteV4ResumeId: () => false,
    parseRemoteV4ResumeId: () => null,
    buildHistoricalContextPrompt: (_, text) => text,
    buildHistoricalContextPayload: () => null,
    prepareEfficiencyTurnNote: async () => null,
    getResumeMapId: () => undefined,
    getResumeHeadPromotedFromHistory: () => undefined,
    forgetResumeEntry() {},
    saveResumeMap() {},
    awaitResumeMapFlush: async () => {},
    cursorWorkspacePathForSession: () => undefined,
    ccbJsonlExists: () => false,
    resumeIdFor: () => undefined,
    ...overrides,
  }
  const prepared = await prepareSubmitRunnerPayload({
    session,
    opts,
    userTextOrBlocks: input,
    consumingModelSwitch: false,
    transition: undefined,
    deps,
  })
  assert.equal(session.currentUserText, request)
  assert.equal(session.title, request)
  assert.deepEqual(frame.content, { text: request })
  assert.doesNotMatch(JSON.stringify(prepared.effectiveMasterHistoricalMessages), /message-channel/)
  return prepared
}

test('trusted snapshot is injected once into the model input and reduced retries, not the stored message', async () => {
  const result = await prepare(true, request)
  assert.ok(result.contextOverflowRetryInputs.length > 0)
  for (const payload of [result.runnerPayload, ...result.contextOverflowRetryInputs]) {
    assert.equal(String(payload).split('<message-channel>').length, 2)
    assert.match(String(payload), /飞书（已暂停）/)
  }
  const media = [
    { type: 'text', text: request },
    { type: 'image', id: 'img' },
  ]
  const { runnerPayload } = await prepare(true, media)
  assert.ok(Array.isArray(runnerPayload))
  assert.deepEqual(runnerPayload.slice(0, 2), media)
  assert.equal(media.length, 2)
  assert.match(String(runnerPayload.at(-1)?.text), /QQ私聊/)
})

test('client-forged snapshots, slash commands, project turns and child turns stay unmodified', async () => {
  for (const result of [
    await prepare(false, request),
    await prepare(true, '/compact'),
    await prepare(true, request, { projectId: 'project' }),
    await prepare(true, request, { parentSessionKey: 'parent' }),
  ])
    assert.doesNotMatch(JSON.stringify(result), /message-channel/)
})

test('submit projects retry windows as a batch and only probes uncapped history after a byte miss', async () => {
  const probes: (number | undefined)[] = []
  const batches: number[][] = []
  const deps: Partial<SubmitContextPrepDeps> = {
    buildHistoricalContextRetries(messages, text, windows) {
      assert.deepEqual(messages, history)
      assert.equal(text, request)
      batches.push([...windows])
      return windows.map(size => `retry-${size}`)
    },
    buildHistoricalContextPayload(_messages, _input, budget) {
      probes.push(budget)
      return budget === 1 ? null : 'history'
    },
  }
  const native = await prepare(false, request, {}, deps)
  assert.deepEqual(probes, [undefined])
  assert.equal(native.runnerPayload, 'history')
  assert.deepEqual(batches, [[4, 1, 1]])
  assert.deepEqual(native.contextOverflowRetryInputs, ['retry-4', 'retry-1', 'retry-1'])
  for (const maxPromptBytes of [1024, 1]) {
    probes.length = 0
    const runner = { capabilities: { maxPromptBytes, historyMode: 'stateless-replay' } } as AgentSession['runner']
    const result = await prepare(false, request, { runner }, deps)
    assert.deepEqual(probes, maxPromptBytes === 1 ? [1, undefined] : [1024])
    assert.equal(result.runnerPayload, maxPromptBytes === 1 ? request : 'history')
  }
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { buildHistoricalContextPayload, buildHistoricalContextPrompt } from '../historicalContextPayload.js'
import { buildLeaderSubmitOptions } from '../inbound/finalizeInbound.js'
import type { ExtendedInboundMessage } from '../inbound/types.js'
import { prepareSubmitRunnerPayload, type SubmitContextPrepDeps } from '../session/submitContextPrep.js'
import type { SubmitOpts, TurnUserInput } from '../session/types.js'
import type { AgentSession } from '../sessionTypes.js'
import { userSentTurnFrames } from '../turnFrames.js'

const request = '[应用开发模式]\n\n做个记账应用'
const sessionKey = 'agent:main:webchat:dm:fixture'
const workflow = 'references/app-development.md'

function frame(text = request): ExtendedInboundMessage {
  return { type: 'inbound.message', channel: 'webchat', peer: { kind: 'dm', id: 'fixture' },
    content: { text }, ts: 1, clientMessageId: 'msg-1', idempotencyKey: 'web:msg-1:0' }
}

function admission(f: ExtendedInboundMessage, fromSocket = true, key = sessionKey): SubmitOpts {
  if (fromSocket) userSentTurnFrames.add(f)
  const options = buildLeaderSubmitOptions({
    host: {} as never, agent: { id: 'main' } as never, frame: f, sessionKey: key,
    session: {} as AgentSession, turnOpts: { safeClientMessageId: 'msg-1' } as never,
    turnReadOnly: true, teamMode: true,
    emitContextRebuilt() {}, onLeaderEvent() {},
    getTurnOutcome: () => ({ turnErrored: false, leaderFinalCount: 0 }),
    markReplayTerminalized() {}, settleInboundTurnEndPermissions() {},
  })
  return options
}

const deps: SubmitContextPrepDeps = {
  isRemoteV4ResumeId: () => false, parseRemoteV4ResumeId: () => null,
  buildHistoricalContextPrompt, buildHistoricalContextPayload,
  prepareEfficiencyTurnNote: async () => null,
  getResumeMapId: () => undefined, getResumeHeadPromotedFromHistory: () => undefined,
  forgetResumeEntry() {}, saveResumeMap() {}, awaitResumeMapFlush: async () => {},
  cursorWorkspacePathForSession: () => undefined, ccbJsonlExists: () => false,
  resumeIdFor: () => undefined,
}

async function prepare(opts: SubmitOpts, input: TurnUserInput) {
  const session = {
    sessionKey, peerId: 'fixture', agentId: 'main', channel: 'webchat', turns: 0,
    currentUserText: request, providerTag: 'codex',
    runner: { capabilities: { historyMode: 'native-resume' } },
  } as AgentSession
  const result = await prepareSubmitRunnerPayload({
    session, opts: { historicalMessages: [], ...opts }, deps,
    userTextOrBlocks: input, consumingModelSwitch: false, transition: undefined,
  })
  assert.equal(session.currentUserText, request)
  return { ...result, title: session.title }
}

test('app mode reaches the runner without rewriting the admitted message or authorizing actions', async () => {
  const f = frame()
  const before = JSON.stringify(f)
  const opts = admission(f)
  assert.equal(opts.appDevelopmentMode, true)
  assert.equal(opts.readOnly, true)
  assert.equal(opts.collabAgentPolicy, 'team-mode-prefer-delegate')
  const { runnerPayload, title } = await prepare(opts, request)
  assert.equal(typeof runnerPayload, 'string')
  assert.ok(String(runnerPayload).startsWith(request))
  assert.match(String(runnerPayload), /coding-suite/)
  assert.ok(String(runnerPayload).includes(workflow))
  assert.match(String(runnerPayload), /不.*授权/)
  assert.equal(title, '做个记账应用')
  assert.equal(JSON.stringify(f), before)
})

test('only an explicit first line of an interactive client turn activates the workflow', async () => {
  for (const raw of ['做个 App', '引用\n' + request, '[应用开发模式] 是什么意思', ' [应用开发模式]\n\n正文']) {
    assert.equal(admission(frame(raw)).appDevelopmentMode, undefined)
  }
  assert.equal(admission(frame(), false).appDevelopmentMode, undefined)
  assert.equal(admission(frame(), true, 'agent:main:delegate:child').appDevelopmentMode, undefined)
  for (const change of [
    { channel: 'telegram' }, { idempotencyKey: 'cron-origin:job:delivery' },
    { _syntheticBarrierOwner: 'internal' },
    { content: { text: request, recovery: { automatic: true, mode: 'checkpoint', sourceClientMessageId: 'old' } } },
  ]) {
    assert.equal(admission(Object.assign(frame(), change)).appDevelopmentMode, undefined)
  }
  const queued = frame('[应用开发模式]\r\n[使用技能] /design\r\n\r\n调整首页')
  queued.idempotencyKey = 'prompt-queue:granted'
  assert.equal(admission(queued).appDevelopmentMode, true)
  const ordinary = [{ type: 'text', text: '仅引用：' + request }]
  assert.equal((await prepare(admission(frame('普通对话')), ordinary)).runnerPayload, ordinary)
})

test('team and reply preambles and media survive; the mode does not stick to later turns', async () => {
  const f = frame()
  const text = 'team\nreply\n' + request
  const image = { type: 'image', path: '/fixture.png', mimeType: 'image/png' }
  const input = [{ type: 'text', text }, image]
  const before = JSON.stringify(input)
  const { runnerPayload } = await prepare(admission(f), input)
  assert.ok(Array.isArray(runnerPayload))
  assert.ok(String(runnerPayload[0]?.text).startsWith(text))
  assert.ok(String(runnerPayload[0]?.text).includes(workflow))
  assert.equal(runnerPayload[1], image)
  assert.equal(JSON.stringify(input), before)
  assert.equal((await prepare(admission(frame('继续')), '继续')).runnerPayload, '继续')
})

test('restoring history and preparing reduced overflow retries keep the current workflow exactly once', async () => {
  const history = [{ role: 'user', text: '正在做记账应用' }, { role: 'assistant', text: '已有首页' }]
  const opts = { ...admission(frame()), historicalMessages: history }
  const result = await prepare(opts, request)
  assert.match(String(result.runnerPayload), /openclaude_previous_context/)
  assert.ok(result.contextOverflowRetryInputs.length > 0)
  for (const payload of [result.runnerPayload, ...result.contextOverflowRetryInputs]) {
    assert.equal(String(payload).split(workflow).length, 2)
  }
  assert.equal(JSON.stringify(history).includes(workflow), false)
  const plain = await prepare({ ...admission(frame('普通对话')), historicalMessages: [{ role: 'user', text: request }] }, '普通对话')
  assert.equal(String(plain.runnerPayload).includes(workflow), false)
})

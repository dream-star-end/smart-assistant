import assert from 'node:assert/strict'
import test from 'node:test'
import { buildModeTitle, withBuildModeWorkflow } from '../inbound/appDevelopmentMode.js'
import { attachHistoricalContextImages, buildHistoricalContextPayload, buildHistoricalContextPrompt } from '../historicalContextPayload.js'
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
  buildModeTitle, withBuildModeWorkflow, attachHistoricalContextImages,
  isRemoteV4ResumeId: () => false, parseRemoteV4ResumeId: () => null,
  buildHistoricalContextPrompt, buildHistoricalContextPayload,
  prepareEfficiencyTurnNote: async () => null,
  getResumeMapId: () => undefined, getResumeHeadPromotedFromHistory: () => undefined,
  forgetResumeEntry() {}, saveResumeMap() {}, awaitResumeMapFlush: async () => {},
  cursorWorkspacePathForSession: () => undefined, ccbJsonlExists: () => false,
  resumeIdFor: () => undefined,
}

async function prepare(
  opts: SubmitOpts, input: TurnUserInput, currentUserText = request, override: Record<string, unknown> = {},
  buildWorkspaceForSession?: SubmitContextPrepDeps['buildWorkspaceForSession'],
) {
  const session = {
    sessionKey, peerId: 'fixture', agentId: 'main', channel: 'webchat', turns: 0,
    currentUserText, providerTag: 'codex', executionTarget: { kind: 'local' },
    runner: { capabilities: { historyMode: 'native-resume' } }, ...override,
  } as AgentSession
  const result = await prepareSubmitRunnerPayload({
    session, opts: { historicalMessages: [], ...opts }, deps: { ...deps, buildWorkspaceForSession },
    userTextOrBlocks: input, consumingModelSwitch: false, transition: undefined,
  })
  assert.equal(session.currentUserText, currentUserText)
  return { ...result, title: session.title }
}

test('app mode reaches the runner without rewriting the admitted message or authorizing actions', async () => {
  const f = frame()
  const before = JSON.stringify(f)
  const opts = admission(f)
  assert.equal(opts.buildMode, 'app')
  assert.equal(opts.readOnly, true)
  assert.equal(opts.collabAgentPolicy, 'team-mode-prefer-delegate')
  const { runnerPayload, title } = await prepare(opts, request)
  assert.equal(typeof runnerPayload, 'string')
  assert.ok(String(runnerPayload).startsWith(request))
  assert.match(String(runnerPayload), /coding-suite/)
  assert.match(String(runnerPayload), /本轮只读/)
  assert.doesNotMatch(String(runnerPayload), /site-design-craft|oc-site publish/)
  assert.ok(String(runnerPayload).includes(workflow))
  assert.match(String(runnerPayload), /不.*授权/)
  assert.equal(title, '做个记账应用')
  assert.equal(JSON.stringify(f), before)
})

test('only writable personal app leaders request current builds, including swarm and reduced retries', async t => {
  for (const [key, value] of Object.entries({ OC_USER_ID: '3', OC_SELFHOST_ENGINE_LOCAL_TURNS: '1' })) {
    const before = process.env[key]
    t.after(() => {
      if (before === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = before
    })
    process.env[key] = value
  }
  const opts = { ...admission(frame()), readOnly: false }
  for (const [providerTag, userId] of [['antigravity', 'c:3'], ['codex', '3'], ['ccb', 'default']]) {
    const result = await prepare({
      ...opts, historicalMessages: [{ role: 'user', text: '旧版' }, { role: 'assistant', text: '已收到' }],
    }, `蜂群模式\n${request}`, request, { providerTag, userId, _collabModeTurn: 'swarm' })
    for (const text of [result.runnerPayload, ...result.contextOverflowRetryInputs]) {
      assert.equal(String(text).split('蜂群队长').length, 2)
      assert.match(String(text), /每次修改.*本次工程.*右栏/)
      assert.match(String(text), /核对包名及摘要后确认安装，操作另行启用/)
      assert.doesNotMatch(String(text), /打开预览|可给明确标注的原型|【设备预览：鸿蒙】/)
    }
  }
  for (const override of [
    { userId: 'c:33' }, { userId: undefined }, { _turnReadOnly: true }, { _advisorTurn: {} },
    { parentSessionKey: 'parent' }, { executionTarget: { kind: 'remote' } },
  ]) {
    const result = await prepare(opts, request, request, { userId: '3', ...override })
    assert.doesNotMatch(String(result.runnerPayload), /蜂群队长|native_preview\.py/)
  }
  const readonly = await prepare(admission(frame()), request, request, { userId: '3' })
  assert.doesNotMatch(String(readonly.runnerPayload), /蜂群队长|native_preview\.py/)
  process.env.OC_USER_ID = '33'
  const differentOwner = await prepare(opts, request, request, { userId: '3' })
  assert.doesNotMatch(String(differentOwner.runnerPayload), /蜂群队长|native_preview\.py/)
  process.env.OC_USER_ID = '3'
  process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '0'
  const commercial = await prepare(opts, request, request, { userId: '3' })
  assert.doesNotMatch(String(commercial.runnerPayload), /蜂群队长|native_preview\.py/)
})

test('only an explicit first line of an interactive client turn activates the workflow', async () => {
  for (const raw of ['做个 App', '引用\n' + request, '[应用开发模式] 是什么意思', ' [应用开发模式]\n\n正文']) {
    assert.equal(admission(frame(raw)).buildMode, undefined)
  }
  assert.equal(admission(frame(), false).buildMode, undefined)
  assert.equal(admission(frame(), true, 'agent:main:delegate:child').buildMode, undefined)
  for (const change of [
    { channel: 'telegram' }, { idempotencyKey: 'cron-origin:job:delivery' },
    { _syntheticBarrierOwner: 'internal' },
  ]) {
    assert.equal(admission(Object.assign(frame(), change)).buildMode, undefined)
  }
  const autoRecovered = Object.assign(frame(), {
    content: { text: request, recovery: { automatic: true, mode: 'checkpoint', sourceClientMessageId: 'old' } },
  })
  assert.equal(admission(autoRecovered).buildMode, 'app')
  const autoRecoveredPlain = Object.assign(frame('继续'), {
    content: { text: '继续', recovery: { automatic: true, mode: 'checkpoint', sourceClientMessageId: 'old' } },
  })
  assert.equal(admission(autoRecoveredPlain).buildMode, undefined)
  const queued = frame('[应用开发模式]\r\n[使用技能] /design\r\n\r\n调整首页')
  queued.idempotencyKey = 'prompt-queue:granted'
  assert.equal(admission(queued).buildMode, 'app')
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

const website = '[网站构建模式]\n\n做一个可以搜索的作品集'
const oldWebsite = '[网站构建模式] 请以可预览、可发布的现代 Web 站点方式设计与实现以下需求。\r\n\r\n做一个可以搜索的作品集'

test('modern and legacy website messages both load the website pack exactly once per retry, without authorizing writes', async () => {
  for (const text of [website, oldWebsite]) {
    const f = frame(text)
    const before = JSON.stringify(f)
    const opts = admission(f)
    assert.equal(opts.buildMode, 'website')
    const history = [{ role: 'user', text: request }, { role: 'assistant', text: '已检查' }]
    const result = await prepare({ ...opts, historicalMessages: history }, text, text)
    assert.equal(result.title, '做一个可以搜索的作品集')
    assert.equal(opts.readOnly, true)
    assert.equal(JSON.stringify(f), before)
    assert.ok(result.contextOverflowRetryInputs.length)
    for (const payload of [result.runnerPayload, ...result.contextOverflowRetryInputs]) {
      const prompt = String(payload)
      assert.equal(prompt.split('<build-workflow mode="website"').length, 2)
      assert.match(prompt, /site-design-craft/)
      assert.match(prompt, /site-publishing/)
      assert.match(prompt, /testing/)
      assert.match(prompt, /本轮只读/)
      assert.doesNotMatch(prompt, /references\/app-development|oc-site publish/)
    }
    assert.doesNotMatch(JSON.stringify(history), /build-workflow/)
  }
})

test('website modes do not turn quotes, synthetic messages, replays or model commands into a tool request', async () => {
  for (const raw of [' [网站构建模式]\n正文', '引用\n' + website, '[网站构建模式] 怎么使用', '普通建站请求']) {
    assert.equal(admission(frame(raw)).buildMode, undefined)
  }
  for (const change of [
    { _syntheticBarrierOwner: 'task' }, { _onSyntheticQueued() {} },
    { idempotencyKey: 'cron-origin:job:delivery' }, { channel: 'telegram' },
    { content: { text: website, imageEdit: {} } },
  ]) assert.equal(admission(Object.assign(frame(website), change)).buildMode, undefined)
  assert.equal(
    admission(
      Object.assign(frame(website), {
        content: { text: website, recovery: { automatic: true, mode: 'checkpoint', sourceClientMessageId: 'old' } },
      }),
    ).buildMode,
    'website',
  )
  assert.equal(admission(frame(website), false).buildMode, undefined)
  assert.equal(admission(frame(website), true, 'agent:main:delegate:worker').buildMode, undefined)
  const opts = admission(frame(website))
  for (const override of [{ _turnInternalCompact: true }, { parentSessionKey: 'parent' }, { _advisorTurn: {} }]) {
    const result = await prepare(opts, website, website, override)
    assert.doesNotMatch(String(result.runnerPayload), /build-workflow/)
  }
  const next = await prepare(admission(frame('继续')), '继续', '继续')
  assert.equal(next.runnerPayload, '继续')
})

test('turn-specific tools preserve media, use the effective local cwd and never probe a remote target', async () => {
  const image = { type: 'image', path: '/fixture.png', mimeType: 'image/png' }
  const message = [{ type: 'text', text: website }, image]
  const opts = { ...admission(frame(website)), readOnly: false }
  let calls = 0
  const cwd = () => { calls++; return undefined }
  const local = await prepare(opts, message, website, {}, cwd)
  assert.ok(Array.isArray(local.runnerPayload))
  assert.equal(local.runnerPayload[1], image)
  assert.match(String(local.runnerPayload[0]?.text), /打开预览/)
  assert.match(String(local.runnerPayload[0]?.text), /系统工具候选|本轮环境未探测/)
  assert.deepEqual(message, [{ type: 'text', text: website }, image])
  assert.equal(calls, 1)
  const remote = await prepare(opts, website, website, { executionTarget: { kind: 'remote' } }, cwd)
  assert.equal(calls, 1)
  assert.doesNotMatch(String(remote.runnerPayload), /系统工具候选|platform\/bundles/)
  assert.match(String(remote.runnerPayload), /远程执行目标/)
  const broken = await prepare(opts, website, website, {}, () => { throw new Error('repo gone') })
  assert.match(String(broken.runnerPayload), /项目未探测|本轮环境未探测/)
})

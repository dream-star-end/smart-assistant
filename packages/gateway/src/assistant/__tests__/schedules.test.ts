import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'

import {
  buildCronContinuationEnvelope,
  buildCronOriginResumeText,
  resolveCronOriginInjectPayload,
} from '../../cronOriginSession.js'
import { deriveDefaultCronLabel } from '../../cronTypes.js'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import {
  disableAssistantOrchestratorSession,
  enableAssistantOrchestratorSession,
} from '../orchestratorGuard.js'
import { createAssistantSchedulesPort, deliverAssistantCronOrigin } from '../schedules.js'

const sessionKey = 'agent:main:webchat:dm:web-assistant-schedules'
const uid = '2506'
const job = {
  id: 'remind-morning',
  agent: 'main',
  sourceSessionKey: sessionKey,
  sourceUserId: uid,
  label: '早间简报',
  prompt: '查阅内部日历，整理今日待办并生成简报',
}
const due = { dueMinuteKey: 29912345, deliveryId: 'cron.abc' }
const broadcast = '请直接输出以下提醒内容,不要添加任何额外文字:\n\n⏰ 提醒: 早会开始'
const night = Date.UTC(2026, 11, 13, 15)
const day = Date.UTC(2026, 11, 13, 2)

function fixture(t: TestContext, now = night) {
  const inbox = new AssistantCallbackInbox(':memory:')
  enableAssistantOrchestratorSession(sessionKey)
  t.after(() => {
    disableAssistantOrchestratorSession(sessionKey)
    inbox.close()
  })
  inbox.updatePreferences(uid, {
    quietHoursEnabled: true, quietHoursStart: '22:00', quietHoursEnd: '08:00',
    timezoneOffsetMinutes: 480, chatAppsSyncEnabled: true,
  })
  const pushes: string[] = []
  const pushKinds: string[] = []
  const opts = {
    inbox, now: () => now,
    pushChatAppsNotification: (_uid: string, input: { kind: string; text: string }) => {
      pushes.push(input.text)
      pushKinds.push(input.kind)
    },
  }
  return { opts, inbox, pushes, pushKinds }
}

function fromTerminal(jobId: string, original: typeof job, resumeText = buildCronOriginResumeText(original)) {
  const payload = resolveCronOriginInjectPayload({
    jobId, state: 'completed', parentSessionKey: sessionKey, parentEngine: 'codex',
    callback: 'cron-origin-inject', callbackEpoch: 1, parallelPolicy: 'all',
    agentId: original.agent, cronContinuation: { ...buildCronContinuationEnvelope(original), resumeText },
  })
  assert.ok(payload)
  return payload
}

test('quiet hours: task preserves original-session busy/retry and injection, never a result receipt', async t => {
  const { opts, inbox, pushes } = fixture(t)
  const retry = { kind: 'retryable_failure', code: 'ORIGIN_SESSION_BUSY' } as const
  assert.deepEqual(await deliverAssistantCronOrigin(opts, job, due, async () => retry), retry)
  const payload = fromTerminal('dlgjob-task', job)
  const turns: string[] = []
  const result = await deliverAssistantCronOrigin(opts, payload.job, payload.delivery, async () => {
    turns.push(payload.override.text)
    return { kind: 'injected' }
  })
  assert.equal(result.kind, 'injected')
  assert.deepEqual(turns, [buildCronOriginResumeText(job)])
  assert.ok(turns[0]!.includes(job.prompt))
  assert.deepEqual(inbox.listRecentItems(uid), [])
  assert.deepEqual(pushes, [])
})

test('quiet hours: direct and replayed broadcasts save only the content once per occurrence', async t => {
  const { opts, inbox, pushes } = fixture(t)
  const unexpected = async (): Promise<never> => assert.fail('broadcast woke the session')
  const reminder = { ...job, prompt: broadcast }
  await deliverAssistantCronOrigin(opts, reminder, due, unexpected)
  const legacy = `⏰ 定时续跑「早间简报」\n\n${broadcast}\n\n请带着本对话已有上下文继续执行上述任务。不要只播报，要真的做完。`
  for (const id of ['dlgjob-a', 'dlgjob-a', 'dlgjob-b']) {
    const payload = fromTerminal(id, reminder, legacy)
    assert.equal(payload.override.text, broadcast)
    await deliverAssistantCronOrigin(opts, payload.job, payload.delivery, unexpected)
  }
  const old = fromTerminal('dlgjob-c', { ...reminder, label: '' }, legacy)
  assert.equal(old.override.text, broadcast)
  await deliverAssistantCronOrigin(opts, old.job, old.delivery, unexpected)
  const items = inbox.listRecentItems(uid)
  assert.equal(items.length, 4)
  for (const item of items) {
    assert.equal(item.notifyPolicy, 'quiet_pill')
    assert.equal(item.payload.output, '早会开始')
  }
  assert.deepEqual(pushes, [])
  assert.equal(buildCronOriginResumeText(reminder), broadcast)
})

test('daytime task sync is a dispatch receipt, never the prompt or a prompt-derived title', async t => {
  const { opts, pushes, pushKinds, inbox } = fixture(t, day)
  const prompt = '读取仅供内部使用的项目文档并整理下一步行动。'.repeat(5)
  for (const item of [
    job,
    { ...job, prompt, label: deriveDefaultCronLabel(prompt) },
    { ...job, label: `简报：${job.prompt}` },
  ]) {
    const payload = fromTerminal(`dlgjob-${pushes.length}`, item)
    await deliverAssistantCronOrigin(opts, payload.job, payload.delivery, async () => ({ kind: 'injected' }))
  }
  assert.equal(pushes.length, 3)
  assert.deepEqual(pushKinds, ['callback', 'callback', 'callback'])
  assert.match(pushes[0]!, /早间简报/)
  for (const text of pushes) {
    assert.match(text, /已投递/)
    assert.doesNotMatch(text, /内部|定时续跑|已完成/)
  }
  assert.deepEqual(inbox.listRecentItems(uid), [])
})

test('daytime reminder sync only follows successful injection and tags kind=reminder', async t => {
  const { opts, pushes, pushKinds } = fixture(t, day)
  const reminder = { ...job, prompt: broadcast }
  await deliverAssistantCronOrigin(opts, reminder, due, async () => ({ kind: 'fallback' }))
  await deliverAssistantCronOrigin(opts, reminder, due, async () => ({ kind: 'injected' }))
  assert.deepEqual(pushes, ['⏰ 早间简报\n早会开始'])
  assert.deepEqual(pushKinds, ['reminder'])
})

test('missing scheduler is unavailable, not a successful empty list', async () => {
  await assert.rejects(createAssistantSchedulesPort(() => null).list(uid),
    { status: 503, code: 'SCHEDULES_UNAVAILABLE' })
})

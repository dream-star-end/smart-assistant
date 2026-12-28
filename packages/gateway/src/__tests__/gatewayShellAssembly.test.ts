import * as oldQuestions from '../askUserSanitize.js'
import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as sdk from '../index.js'
import * as client from '../promptQueueClient.js'
import * as local from '../engine/builtins.js'
import { delegationPolicy } from '../delegateGatewayWork.js'
import { resolveGatewayPort } from '../gatewayTypes.js'
import type { LocalExecutionPort, SessionPreheatPort } from '../contracts/gatewayPorts.js'
import { buildSessionCrashNotice } from '../contracts/sessionCrashNotice.js'
import { buildSessionCrashNotice as legacyCrashNotice } from '../turnFrames.js'
import { assistantOfficeScheduling } from '../gatewayAssistantHost.js'
import { attachOffice, type OfficeBinding } from '../assistant/officeControl.js'
import { bindGatewayTools } from '../gatewayToolHost.js'
import { SystemHelpRelay, setSystemHelpRelay } from '../systemHelpRelay.js'

test('prompt queue SDK preserves every runtime binding of the coordinator client', () => {
  for (const [key, binding] of Object.entries(client)) {
    assert.equal(Reflect.get(sdk, key), binding, key)
  }
  assert.equal(sdk.readPromptQueueClientConfig({ OC_PROMPT_QUEUE_V1: '1' }), null)
  assert.ok(new client.PromptQueueClientError(409, 'VERSION', 'changed') instanceof sdk.PromptQueueClientError)
})

test('crash notice keeps the exact routing fields and the stable legacy entry', () => {
  assert.equal(legacyCrashNotice, buildSessionCrashNotice)
  const event = { sessionKey: 'agent:main:webchat:dm:test', peerId: 'test', agentId: 'main' }
  const notice = legacyCrashNotice(event)
  assert.equal(notice.systemNotice, 'session_crashed')
  assert.equal(notice.sessionKey, event.sessionKey)
  assert.equal(notice.agentId, event.agentId)
  assert.deepEqual(notice.peer, { id: event.peerId, kind: 'dm' })
  assert.equal(notice.isFinal, true)
})

test('patrol tracks pause/resume on its own cron office without rebuilding it', () => {
  const host = {}
  let active = false
  const binding: OfficeBinding = {
    uid: '1',
    control: Object.create(null),
    watching: () => active,
    react: () => {},
  }
  attachOffice(host, binding)
  const scheduler = assistantOfficeScheduling(host)
  assert.equal(scheduler.office, binding)
  let reads = 0
  const db = {
    prepare: () => ({ all: () => { reads++; return [] } }),
  } as unknown as Parameters<typeof scheduler.rankReady>[0]
  const rank = () => scheduler.rankReady(db, [{ identifier: 'one', dueDate: 1, createdAt: 0 }], 100)
  assert.equal(rank(), undefined)
  active = true
  assert.equal(rank()?.get('one'), 200)
  active = false
  assert.equal(rank(), undefined)
  assert.equal(reads, 1)
  assert.equal(assistantOfficeScheduling({}).office, undefined)
})

test('system help uses the current gateway session owner, not a cached or global relay', () => {
  let current = {}
  const tools = bindGatewayTools(Object.create(null), () => current, () => ({ warn: () => {} }))
  const first = current
  setSystemHelpRelay(first, new SystemHelpRelay(async () => ({})))
  assert.equal(tools.hasSystemHelpRelay(), true)
  current = {}
  assert.equal(tools.hasSystemHelpRelay(), false)
  current = first
  assert.equal(tools.hasSystemHelpRelay(), true)
})

test('background work and trace cancellation belong to one gateway and follow replaced stores', () => {
  const first: sdk.Gateway = Object.create(sdk.Gateway.prototype)
  const second: sdk.Gateway = Object.create(sdk.Gateway.prototype)
  const a = first._delegateCancelHost()
  const b = second._delegateCancelHost()
  assert.equal(a.traceHost, first)
  assert.equal(b.traceHost, second)
  assert.equal(first.clientBackgroundWork, first.clientBackgroundWork)
  const disabled = first.clientBackgroundWork.clientSources({
    delegateJobs: a.delegateJobs,
    ensureDelegateInflightSurface: () => assert.fail('disabled view cannot start the inflight store'),
  }, false)
  assert.equal(disabled.store, null)
  const current = Object.assign(Object.create(null), { listNonTerminal: () => [{ jobId: 'first' }] })
  first._delegateJobs = current
  assert.deepEqual(disabled.overlayJobs(), [{ jobId: 'first' }])
  assert.equal(b.delegateJobs(), undefined)
  first._delegateJobs = undefined
  assert.deepEqual(disabled.overlayJobs(), [])
})

test('ask_user pending and engine contracts keep the original SDK references', () => {
  assert.equal(sdk.sanitizeAskUserQuestionUpdatedInput, oldQuestions.sanitizeAskUserQuestionUpdatedInput)
  assert.equal(sdk.sanitizeEngineAskUserQuestions, oldQuestions.sanitizeEngineAskUserQuestions)
  assert.equal(sdk.ASK_USER_QUESTION_STRING_MAX_LEN, oldQuestions.ASK_USER_QUESTION_STRING_MAX_LEN)
})

test('session boot and SDK share the same engines and registered admission functions', () => {
  for (const [name, binding] of Object.entries(local)) {
    if (name === 'bindPiSessionServices') continue
    assert.equal(Reflect.get(sdk, name), binding, name)
  }
  const admission = resolveGatewayPort<LocalExecutionPort>('localExecution')
  const preheat = resolveGatewayPort<SessionPreheatPort>('preheat')
  assert.equal(admission.resolveExecutionModel, sdk.resolveExecutionModel)
  assert.equal(preheat.runSessionPreheat, sdk.runSessionPreheat)
  assert.equal(resolveGatewayPort('preheatCodexRoute'), sdk._buildSafeCodexRouteOverride)
})

test('pending answers and advisor receipts follow their owner, even after its stores are replaced', () => {
  const a = Object.create(sdk.Gateway.prototype)
  const b = Object.create(sdk.Gateway.prototype)
  const seen: string[] = []
  a._sendStampedSessionFrame = () => { seen.push('first') }
  b._sendStampedSessionFrame = () => { seen.push('second') }
  a._broadcastPermissionSettled('peer', { sessionKey: 's' })
  b._broadcastPermissionSettled('peer', { sessionKey: 's' })
  a._sendStampedSessionFrame = () => { seen.push('rotated') }
  a._broadcastPermissionSettled('peer', { sessionKey: 's' })
  a._advisorConsults = { projectOneReceipt: (id: string) => seen.push(id) }
  b._projectAdvisorConsultSettled({ requestId: 'other' })
  a._projectAdvisorConsultSettled({ requestId: 'current' })
  assert.deepEqual(seen, ['first', 'second', 'rotated', 'current'])
})

test('delegation caps are read at call time and the reserved slots still leave one regular slot', () => {
  const before = process.env.OPENCLAUDE_DELEGATE_MAX_CONCURRENT
  const reserved = process.env.OPENCLAUDE_DELEGATE_REVIEW_RESERVED_SLOTS
  try {
    process.env.OPENCLAUDE_DELEGATE_MAX_CONCURRENT = '4'
    process.env.OPENCLAUDE_DELEGATE_REVIEW_RESERVED_SLOTS = '9'
    assert.equal(delegationPolicy.concurrency, 4)
    assert.equal(delegationPolicy.reviewSlots, 3)
    process.env.OPENCLAUDE_DELEGATE_MAX_CONCURRENT = '1'
    assert.equal(delegationPolicy.reviewSlots, 0)
  } finally {
    if (before === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_DELEGATE_MAX_CONCURRENT')
    else process.env.OPENCLAUDE_DELEGATE_MAX_CONCURRENT = before
    if (reserved === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_DELEGATE_REVIEW_RESERVED_SLOTS')
    else process.env.OPENCLAUDE_DELEGATE_REVIEW_RESERVED_SLOTS = reserved
  }
})

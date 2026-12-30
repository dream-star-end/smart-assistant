import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { DELEGATE_CONTEXT_HEADER, issueDelegateContextToken, verifyDelegateContextToken } from '../delegateContext.js'
import { handleDelegateWaitOp } from '../delegate/httpHandlers.js'
import { resolveDelegateWaitMs } from '../delegate/jobsTypes.js'
import { claimAndStartLeaseHeartbeat, type RouteAcquireInput } from '../delegate/leaseAndTrace.js'
import type { DelegateRuntimeDeps, DelegateRuntimeHost } from '../delegate/runtimeTypes.js'
import { isEngineWaitProtected, pickIdleTimeoutMs } from '../engine/engineIdleTimeouts.js'
import { createTurnLivenessWatchdog, TurnIdleTimeoutError } from '../session/submitLifecycle.js'
import { bindDelegateWait, readTurnWait } from '../session/turnWait.js'
import type { AgentSession } from '../sessionTypes.js'

const START = Date.UTC(2026, 11, 27)
const parentTraceId = 'a'.repeat(32)
const traceId = 'b'.repeat(32)
const input = { parentTraceId, traceId, backgroundJobId: 'job' }
function session(key: string, trace: string) {
  return {
    sessionKey: key, providerTag: 'ccb', _currentTurnTraceId: trace,
    _persistActiveTurn: async () => {},
    runner: { pendingToolCalls: 1, lastActivityAt: START },
  } as unknown as AgentSession
}

async function poll(parent: AgentSession, trace = parentTraceId, jobId = 'job') {
  const host = {
    sessions: { getByKey: (key: string) => key === parent.sessionKey ? parent : undefined },
    readBody: async () => JSON.stringify({ jobId, waitMs: 30_000 }),
    _ensureDelegateJobStore: () => ({ wait: async () => ({ status: 'running' }) }),
    sendJson() {},
  } as unknown as DelegateRuntimeHost
  const token = issueDelegateContextToken({ sessionKey: parent.sessionKey, agentId: 'main', depth: 0, traceId: trace })
  const deps = { DELEGATE_CONTEXT_HEADER, verifyDelegateContextToken, resolveDelegateWaitMs } as DelegateRuntimeDeps
  await handleDelegateWaitOp(host, deps, {
    method: 'POST', headers: { [DELEGATE_CONTEXT_HEADER]: token },
  } as unknown as IncomingMessage, {} as ServerResponse)
}

test('OCV5-1648: a parent only shares the bounded sleep of the child it is actually awaiting', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: START })
  const parent = session('parent', parentTraceId)
  const child = session('child', traceId)
  const unbind = bindDelegateWait(parent, child, input)
  const protectedNow = () => isEngineWaitProtected(readTurnWait(parent))
  const abort = new AbortController()
  const watchdog = createTurnLivenessWatchdog({ session: parent, logicalTurnAbort: abort, pickIdleTimeoutMs })
  t.after(watchdog.stop)
  const timeout = assert.rejects(watchdog.promise, TurnIdleTimeoutError)
  t.mock.timers.tick(30 * 60_000)
  await poll(parent)
  assert.equal(protectedNow(), false, 'polling alone is not progress')
  unbind?.()
  Object.assign(child.runner, { restingUntil: START + 2_315_000 })
  const detach = bindDelegateWait(parent, child, input)
  await poll(parent, traceId)
  await poll(parent, parentTraceId, 'other')
  assert.equal(protectedNow(), false, 'stale trace, wrong job or detached caller')
  await poll(parent)
  t.mock.timers.tick(15_000)
  assert.equal(abort.signal.aborted, false)
  assert.equal(parent.runner.lastActivityAt, START)
  assert.equal(protectedNow(), true)
  Object.assign(parent.runner, { idleWatchdogActivityAt: START })
  assert.equal(protectedNow(), false, 'engine-owned stall clock is authoritative')
  Object.assign(parent.runner, { idleWatchdogActivityAt: undefined })
  child._currentTurnTraceId = 'other'
  assert.equal(protectedNow(), false)
  child._currentTurnTraceId = traceId
  assert.equal(protectedNow(), true)
  t.mock.timers.tick(30_000)
  assert.equal(protectedNow(), false, 'abandoned poll expires without extending activity')
  await timeout
  detach?.()
})

test('a parent retry, completion or delegation teardown drops its child wait immediately', async () => {
  const parent = session('parent', parentTraceId)
  const child = session('child', traceId)
  Object.assign(child.runner, { toolWaitUntil: Date.now() + 3_600_000 })
  const detach = bindDelegateWait(parent, child, input)
  await poll(parent)
  assert.ok(readTurnWait(parent).toolWaitUntil)
  const attempt = parent._persistActiveTurn
  parent._persistActiveTurn = session('other', parentTraceId)._persistActiveTurn
  assert.equal(readTurnWait(parent).toolWaitUntil, undefined)
  parent._persistActiveTurn = attempt
  Object.assign(child.runner, { toolWaitUntil: undefined })
  assert.equal(readTurnWait(parent).toolWaitUntil, undefined)
  Object.assign(child.runner, { toolWaitUntil: Date.now() + 3_600_000 })
  assert.ok(readTurnWait(parent).toolWaitUntil)
  detach?.()
  assert.equal(readTurnWait(parent).toolWaitUntil, undefined)
})

test('an owned sleep passes the idle beat cap, never a failed ownership CAS', t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: START })
  const child = session('child', traceId)
  Object.assign(child.runner, { restingUntil: START + 10_800_000 })
  let interrupted = 0
  let beats = 0
  const host = {
    sessions: { getByKey: () => child, interrupt: () => { interrupted++; return true } },
    _delegateJobs: {
      claimQueued: () => ({ ok: true, claimToken: 'test', fencingEpoch: 1 }),
      casHeartbeat: () => ++beats <= 481,
    },
  } as unknown as DelegateRuntimeHost
  const deps = {
    isDelegateSmEnabled: () => true,
    DELEGATE_LEASE_HEARTBEAT_MS: 15_000, DELEGATE_LEASE_HEARTBEAT_MAX_BEATS: 480,
  } as unknown as DelegateRuntimeDeps
  const ctx = { input: { ...input }, sessionKey: 'child' } as unknown as RouteAcquireInput
  const claim = claimAndStartLeaseHeartbeat(host, deps, ctx, {} as never)
  assert.ok(claim.ok)
  t.after(() => clearInterval(ctx.input._leaseTimer))
  for (let tick = 0; tick < 481; tick++) t.mock.timers.tick(15_000)
  assert.equal(interrupted, 0)
  assert.equal(beats, 481)
  t.mock.timers.tick(15_000)
  assert.equal(interrupted, 1)
})

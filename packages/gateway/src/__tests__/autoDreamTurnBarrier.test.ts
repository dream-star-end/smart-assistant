import { sessionManagerMethodBody } from './helpers/sessionManagerSource.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'

// The class forwards to sessionSubmit.ts. Only the pre-cancelled zero-submit
// path may settle while the previous compactor still owns the turn lock.
function assertForegroundBarrier(submit: string) {
  assert.ok(submit.length > 0, 'submit method must be extractable')
  const serialized = submit.indexOf('await prev')
  const acquired = submit.indexOf(
    'memoryTurnBarrier = await new MemoryDir(session.agentId).acquireSharedBarrier({',
  )
  const cancelled = submit.indexOf('if (stoppedClient) {')
  const modelRun = submit.indexOf('logicalTurnRun = this.runOneTurnWithRetry(')
  assert.ok(cancelled >= 0 && cancelled < serialized, 'pre-cancelled turn must not deadlock on the compactor')
  assert.match(
    submit.slice(cancelled, serialized),
    /return this\.runOneTurnWithRetry\(\s*cancelled, '',[^)]*AbortSignal\.abort\(new LogicalTurnInterruptError\('user'\)\),?\s*\)/,
    'only an already-aborted empty turn can settle before serialization',
  )
  assert.equal(submit.match(/this\.runOneTurnWithRetry\(/g)?.length, 2, 'each runner call must be accounted for')
  const joined = submit.search(/await Promise\.all\(\[\s*acquireBarrierPromise,/)
  const completion = submit.indexOf('await Promise.race([logicalTurnRun, watchdog.promise])')
  const released = submit.indexOf('await memoryTurnBarrier?.release().catch(() => {})')
  const sessionReleased = submit.lastIndexOf('release()')

  assert.ok(
    serialized >= 0 && acquired > serialized,
    'barrier is acquired only after turn serialization',
  )
  assert.ok(joined > acquired && modelRun > joined, 'barrier must cover the native model/tool turn')
  assert.match(
    submit,
    /acquireSharedBarrier\(\{\s*totalBudgetMs: 60_000,\s*perAttemptMs: 5_000,\s*retryDelayMs: 100,?\s*\}/,
    'foreground turns retry lock contention within a bounded one-minute budget',
  )
  assert.ok(completion > modelRun && released > completion, 'barrier must remain held through model/tool completion')
  assert.ok(
    sessionReleased > released,
    'barrier must release before the next serialized turn starts',
  )
  assert.match(
    submit,
    /isCommercialManagedRuntime\(\) && session\.channel !== 'auto-dream'/,
    'only managed foreground turns hold the barrier; the hermetic Auto-Dream turn is excluded',
  )
}

test('commercial foreground turns hold the shared memory barrier until submit finally', () => {
  assertForegroundBarrier(sessionManagerMethodBody('submit'))
})

test('barrier guard rejects live pre-lock calls and an unawaited lock', () => {
  const submit = sessionManagerMethodBody('submit')
  const liveSignal = submit.replace("AbortSignal.abort(new LogicalTurnInterruptError('user'))", 'new AbortController().signal')
  assert.throws(() => assertForegroundBarrier(liveSignal), /already-aborted empty turn/)
  const unjoined = submit.replace(/(await Promise\.all\(\[\s*)acquireBarrierPromise,/, '$1undefined,')
  assert.throws(() => assertForegroundBarrier(unjoined), /barrier must cover/)
})

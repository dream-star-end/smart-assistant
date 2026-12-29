import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { test } from 'node:test'

// Follow the exact local handoff; neither a dead helper nor another module's
// lock is evidence that this submit is serialized.
function submitFlow() {
  const src = readFileSync(new URL('../sessionSubmit.ts', import.meta.url), 'utf8')
  const entry = src.indexOf('export async function submit(')
  const transaction = src.indexOf('async function runSerializedSubmit(', entry)
  const end = src.indexOf('\n}', transaction)
  assert.ok(entry >= 0 && transaction > entry && end > transaction)
  return src.slice(entry, end)
}

// The class forwards to sessionSubmit.ts. Only the pre-cancelled zero-submit
// path may settle while the previous compactor still owns the turn lock.
function assertForegroundBarrier(submit: string) {
  assert.ok(submit.length > 0, 'submit method must be extractable')
  const serialized = submit.indexOf('await prev')
  const acquired = submit.indexOf(
    'memoryTurnBarrier = await new MemoryDir(session.agentId).acquireSharedBarrier({',
  )
  const cancelled = submit.indexOf('if (stoppedClient) {')
  const handoff = submit.indexOf('return runSerializedSubmit({')
  const transaction = submit.indexOf('async function runSerializedSubmit(')
  const modelRun = submit.indexOf('logicalTurnRun = host.runOneTurnWithRetry(')
  assert.ok(cancelled < handoff && handoff < transaction && transaction < serialized, 'submit must enter the lock owner')
  assert.ok(cancelled >= 0 && cancelled < serialized, 'pre-cancelled turn must not deadlock on the compactor')
  assert.match(
    submit.slice(cancelled, handoff),
    /return this\.runOneTurnWithRetry\(\s*cancelled, '',[^)]*AbortSignal\.abort\(new LogicalTurnInterruptError\('user'\)\),?\s*\)/,
    'only an already-aborted empty turn can settle before serialization',
  )
  assert.equal(submit.match(/\.runOneTurnWithRetry\(/g)?.length, 2, 'each runner call must be accounted for')
  const joined = submit.search(/await Promise\.all\(\[\s*acquireBarrierPromise,/)
  const completion = submit.indexOf('await Promise.race([logicalTurnRun, watchdog.promise])')
  const released = submit.indexOf('await memoryTurnBarrier?.release().catch(')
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
  assertForegroundBarrier(submitFlow())
})

test('barrier guard rejects live pre-lock calls and an unawaited lock', () => {
  const submit = submitFlow()
  const bypassed = submit.replace('return runSerializedSubmit({', 'return other({')
  assert.throws(() => assertForegroundBarrier(bypassed), /enter the lock owner/)
  const liveSignal = submit.replace("AbortSignal.abort(new LogicalTurnInterruptError('user'))", 'new AbortController().signal')
  assert.throws(() => assertForegroundBarrier(liveSignal), /already-aborted empty turn/)
  const unjoined = submit.replace(/(await Promise\.all\(\[\s*)acquireBarrierPromise,/, '$1undefined,')
  assert.throws(() => assertForegroundBarrier(unjoined), /barrier must cover/)
})

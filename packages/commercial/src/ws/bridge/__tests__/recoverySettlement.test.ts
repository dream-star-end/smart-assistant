import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ClaimedRecoveryJob } from '../../../dispatch/turnRecoveryStore.js'
import { admitOrPersistUserMessage, sendRecoverySkippedAck } from '../masterTurnAdmission.js'
import { drainDurableRecoveryForUser } from '../recoveryScheduler.js'
import type { BridgeConnectionCtx, BridgeSharedState } from '../types.js'

const job: ClaimedRecoveryJob = {
  jobId: 'job-a', userId: 42n, sessionId: 'session', rootClientMessageId: 'cm-original',
  sourceClientMessageId: 'cm-original', sourceTurnKey: 'turn-a', errorCode: 'transient',
  recoveryMode: 'checkpoint', semanticRecoveryAttempt: 1, transportWaitAttempt: 0,
  request: { clientMessageId: 'cm-recovery', content: { text: 'continue' } },
  leaseOwner: 'owner', leaseEpoch: 9,
}

function admission(update: () => Promise<number>, current = true) {
  const frames: unknown[] = []
  const writes: unknown[][] = []
  const releases: unknown[][] = []
  const warnings: unknown[] = []
  const skippedRecoveryIds = new Set<string>()
  const shared = {
    deps: {
      pgPool: {
        query: async (sql: string, values: unknown[]) => {
          if (sql.includes("SET status='queued'")) {
            releases.push(values.slice(0, 3))
            return { rowCount: 1 }
          }
          assert.match(sql, /SET status='paused'/)
          writes.push(values)
          return { rowCount: await update() }
        },
      },
      admitUserTurn: async () => ({ kind: 'recovery_conflict', reason: 'source_not_latest' }),
    },
    log: { warn: (_msg: string, meta: unknown) => warnings.push(meta), info: () => {} },
    isRecoveryJobCurrent: () => current,
    broadcastToUser: (_uid: bigint, frame: unknown) => frames.push(frame),
  }
  const ctx = {
    uid: job.userId, shared, skippedRecoveryIds, endpoint: {},
    userWs: { send: (raw: string) => frames.push(JSON.parse(raw)) },
  } as unknown as BridgeConnectionCtx
  const run = (scheduled = true) => admitOrPersistUserMessage({
    ctx, frameObj: job.request, frameContent: null, replyTo: undefined, turnLog: null,
    recovery: { sourceClientMessageId: job.sourceClientMessageId },
    peerId: job.sessionId, clientMessageId: 'cm-recovery', traceId: null,
    useDispatchAdmission: true, validatedRecovery: undefined, recoveryJob: scheduled ? job : undefined,
  })
  return { ctx, run, frames, writes, releases, warnings, skippedRecoveryIds }
}

test('scheduled conflict: skip ACK is published only after the guarded pause commits', async () => {
  let complete!: (n: number) => void
  const gate = new Promise<number>((resolve) => { complete = resolve })
  const rig = admission(() => gate)
  const pending = rig.run()
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(rig.writes, [['job-a', 'owner', 9, 'refused:recovery_conflict:source_not_latest']])
  assert.deepEqual(rig.frames, [])
  assert.equal(rig.skippedRecoveryIds.size, 0)
  complete(1)
  assert.equal((await pending).ok, false)
  assert.deepEqual(rig.frames, [{
    type: 'outbound.ack', recoverySkipped: true, recoverySkippedReason: 'source_not_latest',
    sourceClientMessageId: 'cm-original', peer: { id: 'session', kind: 'dm' }, clientMessageId: 'cm-recovery',
  }])
})

test('conflict: neither lost ownership nor a failed pause may terminalize the UI', async () => {
  for (const dbFailure of [false, true]) {
    const rig = admission(async () => {
      if (dbFailure) throw new Error('write unavailable')
      return 0
    })
    assert.equal((await rig.run()).ok, false)
    assert.equal(rig.writes.length, 1)
    assert.deepEqual(rig.releases, [])
    assert.deepEqual(rig.frames, [])
    assert.equal(rig.skippedRecoveryIds.size, 0)
    assert.equal(rig.warnings.length, dbFailure ? 1 : 0)
  }
})

test('a stale master or unavailable capability hands back its claim without a terminal ACK', async () => {
  for (const current of [false, true]) {
    const rig = admission(async () => 1, current)
    if (current) {
      await sendRecoverySkippedAck(rig.ctx, job.request, null, job.sessionId, 'cm-recovery',
        job, null, 'capability_unavailable')
    } else {
      await rig.run()
    }
    assert.deepEqual(rig.writes, [])
    assert.deepEqual(rig.releases, [['job-a', 'owner', 9]])
    assert.deepEqual(rig.frames, [])
    assert.equal(rig.skippedRecoveryIds.size, 0)
  }
})

test('re-observing the same paused lease cannot send a second terminal ACK', async () => {
  let claimed = true
  const rig = admission(async () => {
    if (!claimed) return 0
    claimed = false
    return 1
  })
  await Promise.all([rig.run(), rig.run()])
  assert.equal(rig.writes.length, 2)
  assert.equal(rig.frames.length, 1)
})

test('legacy client conflict remains scoped and needs no scheduler write', async () => {
  const rig = admission(async () => 0)
  await rig.run(false)
  assert.equal(rig.frames.length, 1)
  assert.deepEqual(rig.writes, [])
})

function drainRig() {
  const calls: string[] = []
  const released: unknown[][] = []
  const warnings: Array<{ jobId: string }> = []
  let active = true
  const executors = new Set([(item: ClaimedRecoveryJob) => {
    calls.push(item.jobId)
    if (item.jobId === 'a') throw new Error('executor disconnected')
  }])
  const shared = {
    deps: { pgPool: {
      query: async (sql: string, values: unknown[]) => {
        if (sql.includes('WITH due AS')) {
          return { rows: ['a', 'b', 'c'].map(job_id => ({
            job_id, user_id: '42', session_id: job_id, source_turn_key: job_id,
            transport_wait_attempt: 0, lease_epoch: '10', request_json: {},
          })) }
        }
        assert.match(sql, /SET status='queued'/)
        released.push(values.slice(0, 3))
        if (values[0] === 'a') throw new Error('release unavailable')
        return { rowCount: 1 }
      },
    } },
    log: { warn: (_msg: string, meta: { jobId: string }) => warnings.push(meta) },
    uidToRecoveryExecutors: new Map([['42', executors]]),
    backgroundActive: true, backgroundEpoch: 7, isBackgroundCurrent: () => active,
    recoveryLeaseOwner: 'owner', recoveryDrainInFlight: new Map(), recoveryDrainNeedsRerun: new Set(),
    recoveryLastScanAt: new Map(), recoveryJobEpochs: new WeakMap(),
  } as unknown as BridgeSharedState
  return { shared, calls, released, warnings, executors, demote: () => { active = false } }
}

test('a throwing executor and failed release do not strand later claims in the same batch', async () => {
  const rig = drainRig()
  await drainDurableRecoveryForUser(rig.shared, 42n)
  assert.deepEqual(rig.calls, ['a', 'b', 'c'])
  assert.deepEqual(rig.released, [['a', 'owner', 10]])
  assert.deepEqual(rig.warnings.map(x => x.jobId), ['a', 'a'])
  assert.equal(rig.shared.recoveryDrainInFlight.size, 0)
})

test('epoch change or transport loss while claiming releases every claim despite a failed release', async () => {
  for (const demote of [false, true]) {
    const rig = drainRig()
    const work = drainDurableRecoveryForUser(rig.shared, 42n)
    if (demote) rig.demote()
    else rig.executors.clear()
    await work
    assert.deepEqual(rig.calls, [])
    assert.deepEqual(rig.released, ['a', 'b', 'c'].map(id => [id, 'owner', 10]))
    assert.deepEqual(rig.warnings.map(x => x.jobId), ['a'])
  }
})

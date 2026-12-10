/**
 * OCV5-1192: CronScheduler per-jobId concurrent execution & durability isolation tests.
 *
 * Verifies that a long-running cron job never blocks other due jobs across ticks or
 * within the same minute, same-jobId re-entry is prevented, active occurrences and
 * heartbeats are never corrupted by concurrent ticks, and concurrent writes to
 * cron.yaml / last-run.json / retry-state.json / run-history.json never lost-update.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, describe, it } from 'node:test'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'

const ORIGINAL_HOME = process.env.OPENCLAUDE_HOME
const ORIGINAL_SEED = process.env.OC_SEED_DEFAULT_CRON
const ORIGINAL_SM = process.env.OC_DELEGATE_SM
const TEST_HOME = mkdtempSync(join(tmpdir(), 'oc-cron-concurrency-'))
process.env.OPENCLAUDE_HOME = TEST_HOME
process.env.OC_SEED_DEFAULT_CRON = '0'
process.env.OC_DELEGATE_SM = '1'

const { CronScheduler } = await import('../cron.js')
const { getLocalDate, getMaxConcurrentJobs } = await import('../cronExpr.js')
const { writeOccurrence, OCCURRENCE_SETTLED_DIR } = await import('../cronStore.js')
const { cronDeliveryId } = await import('../cronTypes.js')
const { paths } = await import('@openclaude/storage')
const { DelegateJobStore, DELEGATE_LEASE_HEARTBEAT_MS } = await import('../delegateJobs.js')
const { DelegateDurableDb } = await import('../delegateDurable.js')

function currentMinuteOneshotSchedule(): string {
  const local = getLocalDate()
  return `${local.getMinutes()} ${local.getHours()} ${local.getDate()} ${local.getMonth() + 1} *`
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function resetCronHome() {
  for (const p of [
    paths.cronYaml,
    join(TEST_HOME, 'cron', 'last-run.json'),
    join(TEST_HOME, 'cron', 'retry-state.json'),
    join(TEST_HOME, 'cron', 'run-history.json'),
    paths.agentsYaml,
  ]) {
    if (existsSync(p)) unlinkSync(p)
  }
  for (const dir of [
    join(TEST_HOME, 'cron', 'occurrences'),
    join(TEST_HOME, 'cron', 'occurrences-settled'),
    join(TEST_HOME, 'cron', 'occurrence-tapes'),
    join(TEST_HOME, 'cron', 'pending-notices'),
  ]) {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  }
  mkdirSync(join(TEST_HOME, 'cron'), { recursive: true })
  mkdirSync(paths.cronOutputsDir, { recursive: true })
  writeFileSync(
    paths.agentsYaml,
    stringifyYaml({
      agents: [{ id: 'main', model: 'glm-5.2' }],
      routes: [],
      default: 'main',
    }),
  )
}

function writeCronJobs(jobs: Array<Record<string, unknown>>) {
  writeFileSync(paths.cronYaml, stringifyYaml({ jobs }))
}

function createManualClock(getNow: () => number, setNow: (value: number) => void) {
  let nextId = 1
  const timers = new Map<number, () => void>()
  return {
    setInterval(fn: () => void) {
      const id = nextId++
      timers.set(id, fn)
      return Object.assign(id, { unref() {} }) as unknown as ReturnType<typeof setInterval>
    },
    clearInterval(handle: ReturnType<typeof setInterval>) {
      timers.delete(handle as unknown as number)
    },
    beats(n: number, intervalMs: number = DELEGATE_LEASE_HEARTBEAT_MS) {
      for (let i = 0; i < n; i++) {
        setNow(getNow() + intervalMs)
        for (const fn of [...timers.values()]) fn()
      }
    },
  }
}

beforeEach(() => {
  resetCronHome()
})

after(() => {
  if (ORIGINAL_HOME === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_HOME')
  else process.env.OPENCLAUDE_HOME = ORIGINAL_HOME
  if (ORIGINAL_SEED === undefined) Reflect.deleteProperty(process.env, 'OC_SEED_DEFAULT_CRON')
  else process.env.OC_SEED_DEFAULT_CRON = ORIGINAL_SEED
  if (ORIGINAL_SM === undefined) Reflect.deleteProperty(process.env, 'OC_DELEGATE_SM')
  else process.env.OC_DELEGATE_SM = ORIGINAL_SM
  rmSync(TEST_HOME, { recursive: true, force: true })
})

describe('CronScheduler concurrent per-jobId scheduling (OCV5-1192)', () => {
  it('runs a newly due oneshot job immediately on subsequent tick while a long job is still executing, without corrupting active occurrence or losing state', async () => {
    writeCronJobs([
      {
        id: 'long-patrol',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'long running patrol',
        deliver: 'webchat',
        enabled: true,
        oneshot: false,
      },
    ])

    const longStarted = deferred()
    const longGate = deferred()
    const submitsByJob: Record<string, number> = {}
    const delivered: Array<{ jobId: string; text: string }> = []

    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: { sessionKey: string; peerId: string }) => ({
          sessionKey: opts.sessionKey,
          peerId: opts.peerId,
        }),
        submit: async (session: { peerId: string }, _prompt: string, cb: (e: any) => void) => {
          submitsByJob[session.peerId] = (submitsByJob[session.peerId] ?? 0) + 1
          if (session.peerId === 'long-patrol') {
            longStarted.resolve()
            await longGate.promise
            cb({ kind: 'block', block: { kind: 'text', text: 'long patrol done' } })
            return
          }
          cb({ kind: 'block', block: { kind: 'text', text: 'oneshot callback done' } })
        },
        destroySession: async () => {},
      } as any,
      async (text, job) => {
        delivered.push({ jobId: job.id, text })
      },
    )

    let tick1: Promise<void> | undefined
    try {
      // Tick 1 launches long-patrol (simulates timer dispatchDueTick while job stays in-flight)
      tick1 = (sched as any).tick() as Promise<void>
      await longStarted.promise
      assert.equal(sched.hasActiveScheduledJob('long-patrol'), true)
      assert.equal(sched.activeScheduledJobCount, 1)

      // Add a due oneshot reminder while long-patrol is still running
      await sched.addJob({
        id: 'oneshot-followup',
        schedule: currentMinuteOneshotSchedule(),
        agent: 'main',
        prompt: 'check PR and register ride',
        deliver: 'webchat',
        enabled: true,
        oneshot: true,
      })

      // Tick 2 must NOT be blocked by long-patrol, must NOT re-enter long-patrol,
      // and must NOT misclassify long-patrol's executing occurrence as a crash!
      await (sched as any).tick()

      assert.equal(submitsByJob['long-patrol'], 1, 'long-patrol must not re-enter while active')
      assert.equal(submitsByJob['oneshot-followup'], 1, 'oneshot-followup must execute immediately')
      assert.deepEqual(delivered, [{ jobId: 'oneshot-followup', text: 'oneshot callback done' }])
      assert.equal(sched.hasActiveScheduledJob('long-patrol'), true)
      assert.equal(sched.hasActiveScheduledJob('oneshot-followup'), false)

      // long-patrol must stay enabled (not auto-disabled by false crash recovery)
      const midYaml = parseYaml(readFileSync(paths.cronYaml, 'utf8')) as {
        jobs: Array<{ id: string; enabled: boolean }>
      }
      const midLong = midYaml.jobs.find((j) => j.id === 'long-patrol')
      const midOneshot = midYaml.jobs.find((j) => j.id === 'oneshot-followup')
      assert.equal(midLong?.enabled, true, 'active long-patrol must remain enabled')
      assert.equal(midOneshot?.enabled, false, 'completed oneshot must be disabled')

      // Repeat another tick while long-patrol is still running to verify idempotent no-reentry
      await (sched as any).tick()
      assert.equal(submitsByJob['long-patrol'], 1)
      assert.equal(submitsByJob['oneshot-followup'], 1)

      // Release long-patrol and wait for tick 1 to settle
      longGate.resolve()
      await tick1

      assert.equal(sched.activeScheduledJobCount, 0)
      assert.equal(delivered.length, 2)
      assert.equal(delivered[1]?.jobId, 'long-patrol')

      // Both jobs' last-run and run-history entries must be durably preserved (zero lost updates)
      const lastRun = JSON.parse(readFileSync(join(TEST_HOME, 'cron', 'last-run.json'), 'utf8')) as Record<
        string,
        number
      >
      assert.ok(Number.isInteger(lastRun['long-patrol']), 'long-patrol last-run preserved')
      assert.ok(Number.isInteger(lastRun['oneshot-followup']), 'oneshot-followup last-run preserved')

      const history = JSON.parse(
        readFileSync(join(TEST_HOME, 'cron', 'run-history.json'), 'utf8'),
      ) as Record<string, Array<{ status: string }>>
      assert.equal(history['long-patrol']?.[0]?.status, 'succeeded')
      assert.equal(history['oneshot-followup']?.[0]?.status, 'succeeded')

      const retryState = JSON.parse(
        readFileSync(join(TEST_HOME, 'cron', 'retry-state.json'), 'utf8'),
      ) as Record<string, unknown>
      assert.deepEqual(retryState, {}, 'retry-state must be cleanly settled for both jobs')
    } finally {
      longGate.resolve()
      sched.stop()
      await tick1
    }
  })

  it('runs multiple distinct jobs due in the same minute concurrently without blocking fast job behind slow job', async () => {
    writeCronJobs([
      {
        id: 'slow-same-minute',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'slow job',
        deliver: 'webchat',
        enabled: true,
      },
      {
        id: 'fast-same-minute',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'fast job',
        deliver: 'webchat',
        enabled: true,
      },
    ])

    const slowStarted = deferred()
    const slowGate = deferred()
    const fastDelivered = deferred()
    const order: string[] = []

    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: { sessionKey: string; peerId: string }) => ({
          sessionKey: opts.sessionKey,
          peerId: opts.peerId,
        }),
        submit: async (session: { peerId: string }, _prompt: string, cb: (e: any) => void) => {
          if (session.peerId === 'slow-same-minute') {
            slowStarted.resolve()
            await slowGate.promise
            cb({ kind: 'block', block: { kind: 'text', text: 'slow ok' } })
            return
          }
          cb({ kind: 'block', block: { kind: 'text', text: 'fast ok' } })
        },
        destroySession: async () => {},
      } as any,
      async (_text, job) => {
        order.push(job.id)
        if (job.id === 'fast-same-minute') fastDelivered.resolve()
      },
    )

    try {
      const tickP = (sched as any).tick() as Promise<void>
      await Promise.all([slowStarted.promise, fastDelivered.promise])
      // fast-same-minute completed while slow-same-minute is still blocked on slowGate!
      assert.deepEqual(order, ['fast-same-minute'])
      assert.equal(sched.hasActiveScheduledJob('slow-same-minute'), true)
      slowGate.resolve()
      await tickP
      assert.deepEqual(order, ['fast-same-minute', 'slow-same-minute'])
    } finally {
      slowGate.resolve()
      sched.stop()
    }
  })

  it('completing a concurrent short job does not stop the execution heartbeat of an in-flight long job', async () => {
    const storeDir = mkdtempSync(join(tmpdir(), 'oc-cron-hb-conc-'))
    let now = 2_000_000
    const clock = createManualClock(
      () => now,
      (v) => {
        now = v
      },
    )
    const store = new DelegateJobStore({
      sm: true,
      ttlMs: 60_000,
      leaseMs: 1_000,
      durable: new DelegateDurableDb(join(storeDir, 'delegate-jobs.db')),
      bootId: 'gw:cron-conc',
      now: () => now,
    })

    writeCronJobs([
      {
        id: 'hb-long',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'long with heartbeat',
        deliver: 'local',
        enabled: true,
      },
    ])

    const longStarted = deferred()
    const longGate = deferred()
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: { sessionKey: string; peerId: string }) => ({
          sessionKey: opts.sessionKey,
          peerId: opts.peerId,
        }),
        submit: async (session: { peerId: string }, _prompt: string, cb: (e: any) => void) => {
          if (session.peerId === 'hb-long') {
            longStarted.resolve()
            await longGate.promise
          }
          cb({ kind: 'block', block: { kind: 'text', text: `done:${session.peerId}` } })
        },
        destroySession: async () => {},
        interrupt: () => true,
      } as any,
      async () => {},
    )
    sched.delegateJobs = store
    sched.delegateHeartbeatMs = DELEGATE_LEASE_HEARTBEAT_MS
    sched.heartbeatSetInterval = clock.setInterval as typeof setInterval
    sched.heartbeatClearInterval = clock.clearInterval as typeof clearInterval

    let tick1: Promise<void> | undefined
    try {
      tick1 = (sched as any).tick() as Promise<void>
      await longStarted.promise
      assert.equal(sched.activeExecutionHeartbeatCount, 1)
      const longDelegateId = store.listRunning()[0]!.id

      // Add and execute a concurrent short job on a second tick
      await sched.addJob({
        id: 'hb-short',
        schedule: currentMinuteOneshotSchedule(),
        agent: 'main',
        prompt: 'short job',
        deliver: 'local',
        enabled: true,
        oneshot: true,
      })
      await (sched as any).tick()

      // Short job finished, but long job's heartbeat MUST still be armed and renewing!
      assert.equal(
        sched.activeExecutionHeartbeatCount,
        1,
        'finishing a concurrent tick must NOT stop other active jobs heartbeats',
      )
      const beforeBeats = store.snapshotOf(longDelegateId)!.lastActivityAt!
      clock.beats(3)
      const afterBeats = store.snapshotOf(longDelegateId)!.lastActivityAt!
      assert.ok(afterBeats > beforeBeats, 'long job heartbeat must continue renewing after short job ends')

      longGate.resolve()
      await tick1
      assert.equal(sched.activeExecutionHeartbeatCount, 0)
    } finally {
      longGate.resolve()
      sched.stop()
      await tick1
      store.close()
      rmSync(storeDir, { recursive: true, force: true })
    }
  })

  it('serializes concurrent cron.yaml updates (two oneshots disabling + concurrent addJob) with zero lost updates', async () => {
    writeCronJobs([
      {
        id: 'oneshot-a',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'a',
        deliver: 'webchat',
        enabled: true,
        oneshot: true,
      },
      {
        id: 'oneshot-b',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'b',
        deliver: 'webchat',
        enabled: true,
        oneshot: true,
      },
    ])

    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: { sessionKey: string; peerId: string }) => ({
          sessionKey: opts.sessionKey,
          peerId: opts.peerId,
        }),
        submit: async (session: { peerId: string }, _prompt: string, cb: (e: any) => void) => {
          cb({ kind: 'block', block: { kind: 'text', text: `ok-${session.peerId}` } })
        },
        destroySession: async () => {},
      } as any,
      async () => {},
    )

    try {
      await Promise.all([
        (sched as any).tick(),
        sched.addJob({
          id: 'added-concurrently',
          schedule: '0 9 * * *',
          agent: 'main',
          prompt: 'stay intact',
          deliver: 'webchat',
          enabled: true,
        }),
      ])

      const finalYaml = parseYaml(readFileSync(paths.cronYaml, 'utf8')) as {
        jobs: Array<{ id: string; enabled: boolean }>
      }
      const byId = new Map(finalYaml.jobs.map((j) => [j.id, j]))
      assert.equal(byId.get('oneshot-a')?.enabled, false)
      assert.equal(byId.get('oneshot-b')?.enabled, false)
      assert.equal(byId.get('added-concurrently')?.enabled, true)
    } finally {
      sched.stop()
    }
  })

  it('enforces maxConcurrentJobs cap and dispatches deferred due job on subsequent tick once a slot frees', async () => {
    writeCronJobs([
      {
        id: 'cap-1',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'first',
        deliver: 'webchat',
        enabled: true,
        oneshot: true,
      },
      {
        id: 'cap-2',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'second',
        deliver: 'webchat',
        enabled: true,
        oneshot: true,
      },
    ])

    const firstStarted = deferred()
    const firstGate = deferred()
    const started: string[] = []
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: { sessionKey: string; peerId: string }) => ({
          sessionKey: opts.sessionKey,
          peerId: opts.peerId,
        }),
        submit: async (session: { peerId: string }, _prompt: string, cb: (e: any) => void) => {
          started.push(session.peerId)
          if (session.peerId === 'cap-1') {
            firstStarted.resolve()
            await firstGate.promise
          }
          cb({ kind: 'block', block: { kind: 'text', text: `ok-${session.peerId}` } })
        },
        destroySession: async () => {},
      } as any,
      async () => {},
    )
    sched.maxConcurrentJobs = 1

    try {
      const tick1 = (sched as any).tick() as Promise<void>
      await firstStarted.promise
      assert.deepEqual(started, ['cap-1'], 'only 1 job may start under maxConcurrentJobs=1')

      // While cap-1 is still active, another tick respects the cap
      await (sched as any).tick()
      assert.deepEqual(started, ['cap-1'])

      // Once cap-1 finishes, the next tick launches deferred cap-2
      firstGate.resolve()
      await tick1
      await (sched as any).tick()
      assert.deepEqual(started, ['cap-1', 'cap-2'])
    } finally {
      firstGate.resolve()
      sched.stop()
    }
  })

  it('delivers unknown-occurrence recovery notice outside scan lock so hanging onDeliver never blocks start() interval ticks', async () => {
    const dueMinuteKey = Math.floor(Date.now() / 60_000) - 2
    const recoveryDeliveryId = cronDeliveryId('broken-job', dueMinuteKey)
    writeCronJobs([
      {
        id: 'broken-job',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'crashed mid-submit',
        deliver: 'webchat',
        enabled: true,
      },
      {
        id: 'healthy-job',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'healthy reminder',
        deliver: 'webchat',
        enabled: true,
        oneshot: true,
      },
    ])
    writeOccurrence({
      version: 1,
      deliveryId: recoveryDeliveryId,
      jobId: 'broken-job',
      dueMinuteKey,
      schedule: '* * * * *',
      state: 'executing',
      sessionKey: `agent:main:cron:dm:broken-job:${recoveryDeliveryId}`,
      tapeEvents: 0,
      updatedAt: Date.now() - 120_000,
    })

    const hangingRecoveryStarted = deferred()
    const hangingRecoveryRelease = deferred()
    const healthyDelivered = deferred()
    let recoveryDeliveries = 0
    const healthyRuns: string[] = []

    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: { sessionKey: string; peerId: string }) => ({
          sessionKey: opts.sessionKey,
          peerId: opts.peerId,
        }),
        submit: async (session: { peerId: string }, _prompt: string, cb: (e: any) => void) => {
          healthyRuns.push(session.peerId)
          cb({ kind: 'block', block: { kind: 'text', text: 'healthy ok' } })
        },
        destroySession: async () => {},
      } as any,
      async (_text, job) => {
        if (job.id === 'broken-job') {
          recoveryDeliveries += 1
          hangingRecoveryStarted.resolve()
          // Simulate an external delivery channel that hangs indefinitely
          await hangingRecoveryRelease.promise
          return
        }
        if (job.id === 'healthy-job') healthyDelivered.resolve()
      },
    )

    const origSetInterval = globalThis.setInterval
    const origSetTimeout = globalThis.setTimeout
    const registeredIntervals: Array<() => void> = []
    ;(globalThis as any).setInterval = (fn: () => void) => {
      registeredIntervals.push(fn)
      return { unref() {} } as any
    }
    ;(globalThis as any).setTimeout = () => ({ unref() {} }) as any

    try {
      await sched.start()
      const intervalCb = registeredIntervals[0]
      assert.ok(intervalCb, 'start() must register interval callback')
      // Trigger first interval tick: settles broken-job, starts hanging recovery notice outside lock,
      // and launches healthy-job concurrently without blocking on the recovery notice.
      intervalCb()
      await Promise.all([hangingRecoveryStarted.promise, healthyDelivered.promise])
      assert.equal(recoveryDeliveries, 1)
      assert.deepEqual(healthyRuns, ['healthy-job'])

      // Add another due oneshot while the recovery notice is STILL hanging, and fire 2 more interval ticks
      await sched.addJob({
        id: 'healthy-job-2',
        schedule: currentMinuteOneshotSchedule(),
        agent: 'main',
        prompt: 'second healthy job',
        deliver: 'webchat',
        enabled: true,
        oneshot: true,
      })
      const secondDelivered = deferred()
      const origOnDeliver = (sched as any).onDeliver
      ;(sched as any).onDeliver = async (text: string, job: any, ctx: any) => {
        if (job.id === 'healthy-job-2') {
          secondDelivered.resolve()
          return
        }
        return origOnDeliver(text, job, ctx)
      }
      intervalCb()
      await secondDelivered.promise
      intervalCb()
      assert.deepEqual(healthyRuns, ['healthy-job', 'healthy-job-2'])
      assert.equal(recoveryDeliveries, 1, 'recovery notice must not duplicate across subsequent ticks')
    } finally {
      globalThis.setInterval = origSetInterval
      globalThis.setTimeout = origSetTimeout
      hangingRecoveryRelease.resolve()
      sched.stop()
    }
  })

  it('prevents tail starvation under concurrency cap and rejects fractional concurrency caps like 0.5', async (t) => {
    assert.equal(getMaxConcurrentJobs({ OC_CRON_MAX_CONCURRENT_JOBS: '0.5' }), 16)
    assert.equal(getMaxConcurrentJobs({ OC_CRON_MAX_CONCURRENT_JOBS: '0' }), 16)
    assert.equal(getMaxConcurrentJobs({ OC_CRON_MAX_CONCURRENT_JOBS: '-2' }), 16)
    assert.equal(getMaxConcurrentJobs({ OC_CRON_MAX_CONCURRENT_JOBS: '4' }), 4)

    writeCronJobs([
      {
        id: 'fair-a',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'a',
        deliver: 'local',
        enabled: true,
      },
      {
        id: 'fair-b',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'b',
        deliver: 'local',
        enabled: true,
      },
    ])

    const runs: string[] = []
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: { sessionKey: string; peerId: string }) => ({
          sessionKey: opts.sessionKey,
          peerId: opts.peerId,
        }),
        submit: async (session: { peerId: string }, _prompt: string, cb: (e: any) => void) => {
          runs.push(session.peerId)
          cb({ kind: 'block', block: { kind: 'text', text: '[SILENT]' } })
        },
        destroySession: async () => {},
      } as any,
      async () => {},
    )
    // Verify fractional override falls back safely instead of truncating to 0
    sched.maxConcurrentJobs = 0.5
    assert.equal((sched as any).resolveMaxConcurrentJobs(), 16)
    sched.maxConcurrentJobs = 1

    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 10, 4, 0, 0) })
    try {
      // Simulate 10 consecutive distinct minutes where both jobs match every minute
      for (let i = 0; i < 10; i++) {
        await (sched as any).tick()
        t.mock.timers.tick(60_000)
      }
      const aCount = runs.filter((id) => id === 'fair-a').length
      const bCount = runs.filter((id) => id === 'fair-b').length
      assert.equal(aCount, 5, 'fair-a must get half the slots across 10 minutes')
      assert.equal(bCount, 5, 'fair-b must not starve behind fair-a across 10 minutes')
    } finally {
      t.mock.timers.reset()
      sched.stop()
    }
  })

  it('does not disable a redefined recurring job when an older oneshot execution finishes', async () => {
    const oldSched = currentMinuteOneshotSchedule()
    writeCronJobs([
      {
        id: 'evolving-job',
        schedule: oldSched,
        agent: 'main',
        prompt: 'old oneshot',
        deliver: 'webchat',
        enabled: true,
        oneshot: true,
        createdAt: 1_700_000_000_000,
      },
    ])

    const started = deferred()
    const gate = deferred()
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: { sessionKey: string; peerId: string }) => ({
          sessionKey: opts.sessionKey,
          peerId: opts.peerId,
        }),
        submit: async (_s: any, _p: string, cb: (e: any) => void) => {
          started.resolve()
          await gate.promise
          cb({ kind: 'block', block: { kind: 'text', text: 'old run done' } })
        },
        destroySession: async () => {},
      } as any,
      async () => {},
    )

    let tickP: Promise<void> | undefined
    try {
      tickP = (sched as any).tick() as Promise<void>
      await started.promise

      // User re-enables and converts the job to a recurring schedule while the old oneshot is in flight
      await sched.updateJob('evolving-job', {
        enabled: true,
        oneshot: false,
        schedule: '*/15 * * * *',
      })

      gate.resolve()
      await tickP

      const finalYaml = parseYaml(readFileSync(paths.cronYaml, 'utf8')) as {
        jobs: Array<{ id: string; enabled: boolean; oneshot?: boolean; schedule: string }>
      }
      const current = finalYaml.jobs.find((j) => j.id === 'evolving-job')
      assert.equal(current?.enabled, true, 'old oneshot completion must not disable redefined recurring job')
      assert.equal(current?.oneshot, false)
      assert.equal(current?.schedule, '*/15 * * * *')
    } finally {
      gate.resolve()
      sched.stop()
      await tickP
    }
  })

  it('does not re-deliver an already settled occurrence when retry-state cleanup fails once', async () => {
    const dueMinuteKey = Math.floor(Date.now() / 60_000) - 1
    const deliveryId = cronDeliveryId('settled-once', dueMinuteKey)
    const outFile = 'settled-once-archived.md'
    writeFileSync(join(paths.cronOutputsDir, outFile), 'archived message body')
    writeCronJobs([
      {
        id: 'settled-once',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'deliver once',
        deliver: 'webchat',
        enabled: true,
        oneshot: true,
      },
    ])
    writeOccurrence({
      version: 1,
      deliveryId,
      jobId: 'settled-once',
      dueMinuteKey,
      schedule: '* * * * *',
      state: 'delivery_pending',
      outputFile: outFile,
      sessionKey: `agent:main:cron:dm:settled-once:${deliveryId}`,
      tapeEvents: 0,
      updatedAt: Date.now() - 60_000,
    })
    writeFileSync(
      join(TEST_HOME, 'cron', 'retry-state.json'),
      JSON.stringify({
        'settled-once': {
          dueMinuteKey,
          schedule: '* * * * *',
          failures: 0,
          nextAttemptAt: 0,
          code: 'DELIVERY_PENDING',
          phase: 'delivery',
          outputFile: outFile,
          deliveryId,
        },
      }),
    )

    let deliveries = 0
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async () => {
          throw new Error('must not execute agent for delivery retry')
        },
        submit: async () => {},
        destroySession: async () => {},
      } as any,
      async () => {
        deliveries += 1
      },
    )

    // Inject a single failure when deleting the retry entry AFTER delivery & occurrence settlement succeeded
    const origPersistRetry = (sched as any).persistRetryState.bind(sched)
    let failCleanupOnce = true
    ;(sched as any).persistRetryState = async () => {
      if (failCleanupOnce && !(sched as any).retryState.has('settled-once')) {
        failCleanupOnce = false
        throw new Error('simulated retry-state cleanup failure')
      }
      await origPersistRetry()
    }

    try {
      await (sched as any).tick()
      assert.equal(deliveries, 1)
      assert.equal(
        existsSync(join(OCCURRENCE_SETTLED_DIR, `${deliveryId}.json`)),
        true,
        'occurrence must be durably settled',
      )

      // Next tick sees stale retry-state.json alongside durable settled receipt:
      // must repair retry-state without calling onDeliver a second time!
      await (sched as any).tick()
      assert.equal(deliveries, 1, 'settled receipt must prevent duplicate delivery')
      const finalRetry = JSON.parse(
        readFileSync(join(TEST_HOME, 'cron', 'retry-state.json'), 'utf8'),
      ) as Record<string, unknown>
      assert.equal(finalRetry['settled-once'], undefined)
    } finally {
      sched.stop()
    }
  })

  it('serializes first-time cron.yaml bootstrap in listJobs() with concurrent addJob() without losing the added job', async () => {
    if (existsSync(paths.cronYaml)) unlinkSync(paths.cronYaml)
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      { getOrCreate: async () => ({}), submit: async () => {}, destroySession: async () => {} } as any,
      async () => {},
    )
    try {
      await Promise.all([
        sched.listJobs(),
        sched.addJob({
          id: 'boot-race-job',
          schedule: '0 9 * * *',
          agent: 'main',
          prompt: 'must survive bootstrap',
          deliver: 'webchat',
          enabled: true,
        }),
        sched.listJobs(),
      ])
      const jobs = await sched.listJobs()
      assert.ok(
        jobs.some((j) => j.id === 'boot-race-job'),
        'concurrent bootstrap read must never overwrite a succeeded addJob',
      )
    } finally {
      sched.stop()
    }
  })

  it('aborts last-run update instead of wiping other jobs when last-run.json cannot be parsed', async () => {
    const lastRunPath = join(TEST_HOME, 'cron', 'last-run.json')
    writeFileSync(lastRunPath, '{"job-a":500') // corrupt / unreadable JSON simulates read failure
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      { getOrCreate: async () => ({}), submit: async () => {}, destroySession: async () => {} } as any,
      async () => {},
    )
    try {
      await assert.rejects(() => (sched as any).recordJobLastRun('job-b', 501))
      assert.equal(
        readFileSync(lastRunPath, 'utf8'),
        '{"job-a":500',
        'failed strict read must never overwrite existing last-run ledger with a partial map',
      )
    } finally {
      sched.stop()
    }
  })

  it('never delivers old archived output to a newly changed delivery channel after reschedule/re-route', async () => {
    const dueMinuteKey = Math.floor(Date.now() / 60_000) - 2
    const deliveryId = cronDeliveryId('rerouted-job', dueMinuteKey)
    const outFile = 'rerouted-old-body.md'
    writeFileSync(join(paths.cronOutputsDir, outFile), 'OLD SECRET BODY FOR WEBCHAT')
    writeCronJobs([
      {
        id: 'rerouted-job',
        schedule: '*/5 * * * *',
        agent: 'main',
        prompt: 'new prompt',
        deliver: 'telegram',
        enabled: true,
      },
    ])
    // Stale delivery retry from the previous schedule & webchat channel
    writeFileSync(
      join(TEST_HOME, 'cron', 'retry-state.json'),
      JSON.stringify({
        'rerouted-job': {
          dueMinuteKey,
          schedule: '0 9 * * *',
          failures: 1,
          nextAttemptAt: 0,
          code: 'DELIVERY_FAILED',
          phase: 'delivery',
          outputFile: outFile,
          deliver: 'webchat',
          deliveryId,
        },
      }),
    )

    const deliveries: Array<{ text: string; deliver?: string }> = []
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: { sessionKey: string }) => ({ sessionKey: opts.sessionKey }),
        submit: async (_s: any, _p: string, cb: (e: any) => void) => {
          cb({ kind: 'block', block: { kind: 'text', text: '[SILENT]' } })
        },
        destroySession: async () => {},
      } as any,
      async (text, job) => {
        deliveries.push({ text, deliver: job.deliver })
      },
    )
    sched.getRegisteredDeliverChannels = () => ['telegram']

    try {
      await (sched as any).tick()
      assert.equal(
        deliveries.some((d) => d.text.includes('OLD SECRET BODY')),
        false,
        'old archived output must NEVER be delivered to the newly changed channel',
      )
      const finalRetry = JSON.parse(
        readFileSync(join(TEST_HOME, 'cron', 'retry-state.json'), 'utf8'),
      ) as Record<string, unknown>
      assert.equal(finalRetry['rerouted-job'], undefined, 'incompatible retry must be pruned')
    } finally {
      sched.stop()
    }
  })

  it('fails closed on unreadable settled receipt instead of re-delivering duplicate output, without blocking other jobs', async () => {
    const dueMinuteKey = Math.floor(Date.now() / 60_000) - 1
    const deliveryId = cronDeliveryId('unreadable-receipt-job', dueMinuteKey)
    const outFile = 'unreadable-receipt-out.md'
    writeFileSync(join(paths.cronOutputsDir, outFile), 'already delivered body')
    mkdirSync(OCCURRENCE_SETTLED_DIR, { recursive: true })
    // Corrupt JSON in occurrences-settled/ simulates non-ENOENT read/parse failure
    writeFileSync(join(OCCURRENCE_SETTLED_DIR, `${deliveryId}.json`), '{corrupt-receipt')
    writeCronJobs([
      {
        id: 'unreadable-receipt-job',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'do not duplicate',
        deliver: 'webchat',
        enabled: true,
        oneshot: true,
      },
      {
        id: 'other-healthy-job',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'still runs',
        deliver: 'webchat',
        enabled: true,
        oneshot: true,
      },
    ])
    writeFileSync(
      join(TEST_HOME, 'cron', 'retry-state.json'),
      JSON.stringify({
        'unreadable-receipt-job': {
          dueMinuteKey,
          schedule: '* * * * *',
          failures: 0,
          nextAttemptAt: 0,
          code: 'DELIVERY_PENDING',
          phase: 'delivery',
          outputFile: outFile,
          deliver: 'webchat',
          deliveryId,
        },
      }),
    )

    const deliveredIds: string[] = []
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: { sessionKey: string; peerId: string }) => ({
          sessionKey: opts.sessionKey,
          peerId: opts.peerId,
        }),
        submit: async (session: { peerId: string }, _p: string, cb: (e: any) => void) => {
          cb({ kind: 'block', block: { kind: 'text', text: `ok:${session.peerId}` } })
        },
        destroySession: async () => {},
      } as any,
      async (_text, job) => {
        deliveredIds.push(job.id)
      },
    )

    try {
      await (sched as any).tick()
      assert.deepEqual(
        deliveredIds,
        ['other-healthy-job'],
        'unreadable settled receipt must fail-closed for that job while other jobs still run',
      )
      const persistedRetry = JSON.parse(
        readFileSync(join(TEST_HOME, 'cron', 'retry-state.json'), 'utf8'),
      ) as Record<string, unknown>
      assert.ok(
        persistedRetry['unreadable-receipt-job'],
        'retry entry must be preserved while settled receipt is unreadable',
      )
    } finally {
      sched.stop()
    }
  })

  it('persists needs_confirmation recovery notice across last-run write failure and restart until delivered', async () => {
    const dueMinuteKey = Math.floor(Date.now() / 60_000) - 2
    const recoveryDeliveryId = cronDeliveryId('crash-notice-job', dueMinuteKey)
    writeCronJobs([
      {
        id: 'crash-notice-job',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'crashed mid-execution',
        deliver: 'webchat',
        enabled: true,
      },
    ])
    writeOccurrence({
      version: 1,
      deliveryId: recoveryDeliveryId,
      jobId: 'crash-notice-job',
      dueMinuteKey,
      schedule: '* * * * *',
      state: 'executing',
      sessionKey: `agent:main:cron:dm:crash-notice-job:${recoveryDeliveryId}`,
      tapeEvents: 0,
      updatedAt: Date.now() - 120_000,
    })

    // First scheduler instance crashes mid-scan on persistLastRun AFTER settling the occurrence
    const sched1 = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      { getOrCreate: async () => ({}), submit: async () => {}, destroySession: async () => {} } as any,
      async () => {},
    )
    ;(sched1 as any).persistLastRun = async () => {
      throw new Error('simulated EIO on last-run')
    }
    await assert.rejects(() => (sched1 as any).tick())
    sched1.stop()

    // Second scheduler instance after restart must still deliver the persisted confirmation notice exactly once
    const deliveredNotices: string[] = []
    const sched2 = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      { getOrCreate: async () => ({}), submit: async () => {}, destroySession: async () => {} } as any,
      async (text, job) => {
        deliveredNotices.push(`${job.id}:${text}`)
      },
    )
    try {
      await (sched2 as any).tick()
      assert.equal(deliveredNotices.length, 1, 'restarted scheduler must deliver persisted recovery notice')
      await (sched2 as any).tick()
      assert.equal(deliveredNotices.length, 1, 'delivered recovery notice must be deleted and not repeated')
    } finally {
      sched2.stop()
    }
  })

  it('recovers a deferred oneshot reminder after restart even when past the 15-minute catchup window', async (t) => {
    const startEpoch = Date.UTC(2026, 11, 10, 4, 0, 0)
    t.mock.timers.enable({ apis: ['Date'], now: startEpoch })
    const oneshotSched = currentMinuteOneshotSchedule()
    writeCronJobs([
      {
        id: 'blocker-long',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'blocks slot',
        deliver: 'local',
        enabled: true,
      },
      {
        id: 'deferred-oneshot',
        schedule: oneshotSched,
        agent: 'main',
        prompt: 'must survive restart past 15m',
        deliver: 'webchat',
        enabled: true,
        oneshot: true,
      },
    ])

    const blockerStarted = deferred()
    const blockerGate = deferred()
    const sched1 = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: { sessionKey: string; peerId: string }) => ({
          sessionKey: opts.sessionKey,
          peerId: opts.peerId,
        }),
        submit: async (session: { peerId: string }, _p: string, cb: (e: any) => void) => {
          if (session.peerId === 'blocker-long') {
            blockerStarted.resolve()
            await blockerGate.promise
          }
          cb({ kind: 'block', block: { kind: 'text', text: '[SILENT]' } })
        },
        destroySession: async () => {},
      } as any,
      async () => {},
    )
    sched1.maxConcurrentJobs = 1

    let tick1: Promise<void> | undefined
    try {
      tick1 = (sched1 as any).tick() as Promise<void>
      await blockerStarted.promise
      // deferred-oneshot was discovered and persisted as a prepared occurrence while cap=1 was full.
      // Simulate process crash/restart 20 minutes later (> 15m catchupMin) with a free slot.
      sched1.stop()
      blockerGate.resolve()
      await tick1

      t.mock.timers.tick(20 * 60_000)

      const deliveredAfterRestart: string[] = []
      const sched2 = new CronScheduler(
        { defaults: { model: 'glm-5.2' } } as any,
        {
          getOrCreate: async (opts: { sessionKey: string; peerId: string }) => ({
            sessionKey: opts.sessionKey,
            peerId: opts.peerId,
          }),
          submit: async (session: { peerId: string }, _p: string, cb: (e: any) => void) => {
            if (session.peerId === 'deferred-oneshot') {
              cb({ kind: 'block', block: { kind: 'text', text: 'oneshot recovered after restart' } })
              return
            }
            cb({ kind: 'block', block: { kind: 'text', text: '[SILENT]' } })
          },
          destroySession: async () => {},
        } as any,
        async (_text, job) => {
          deliveredAfterRestart.push(job.id)
        },
      )
      try {
        await (sched2 as any).tick()
        assert.deepEqual(
          deliveredAfterRestart,
          ['deferred-oneshot'],
          'persisted deferred oneshot must still execute after restart past 15-minute catchup window',
        )
      } finally {
        sched2.stop()
      }
    } finally {
      t.mock.timers.reset()
      blockerGate.resolve()
      sched1.stop()
    }
  })
})

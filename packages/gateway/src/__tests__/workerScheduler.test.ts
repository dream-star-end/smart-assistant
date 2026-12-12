import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import {
  type RemoteSwarmOpsHost,
  type RemoteSwarmWorkerExecutor,
  type RemoteSwarmWorkerTurnInput,
  type SwarmSessionState,
  remoteSwarmLocationForSession,
} from '../remoteSwarm/types.js'
import {
  acquireWorkerSlotOp,
  drainWorkerPendingReleases,
  releaseWorkerSlotOp,
  scheduleWorkerRunOp,
} from '../remoteSwarm/workerScheduler.js'
import { RemoteSwarmBoardCache, RemoteSwarmRosterCache } from '../remoteSwarmCache.js'
import {
  type RosterFile,
  appendBoardLineNoSymlink,
  ensurePrivateDir,
  formatBoardTimestamp,
} from '../remoteSwarmLocks.js'

function scheduler(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'worker-scheduler-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sessionKey = 'agent:main:webchat:dm:worker_test'
  const model = 'antigravity-gemini-4-neon-remote'
  const location = remoteSwarmLocationForSession(sessionKey, root)
  ensurePrivateDir(location.swarmDir)
  const state: SwarmSessionState = {
    sessionKey,
    model,
    location,
    workspaceCwd: root,
    parentAgentId: 'main',
    workers: new Map(),
    waiters: new Set(),
    recentWakeReceipts: new Map(),
    shuttingDown: false,
    interruptGeneration: 3,
    boardSeqKnown: 0,
    coordinatorStepCounter: 0,
  }
  const roster: RosterFile = { title: 'unit', channels: { main: {} }, members: {} }
  for (const name of ['alpha', 'beta']) {
    roster.members[name] = {
      conversation_id: `conv-${name}`,
      role: 'worker',
      model,
      phase: 'WAITING',
      wake_mode: 'mentions',
      wait_since: 0,
      last_read_seq: 0,
      killed: false,
      channels: ['main'],
    }
  }
  function post(text: string, agent = 'coordinator', channel = 'main') {
    const record = {
      seq: ++state.boardSeqKnown,
      text,
      agent,
      channel,
      time: formatBoardTimestamp(),
    }
    appendBoardLineNoSymlink(location.swarmDir, `${JSON.stringify(record)}\n`)
    return record
  }
  const turns: RemoteSwarmWorkerTurnInput[] = []
  const executor: RemoteSwarmWorkerExecutor = {
    async runWorkerTurn(input) {
      turns.push(input)
      return { text: 'done' }
    },
    async releaseWorkerSession() {
      return { released: true, state: 'released' }
    },
  }
  let active = 0
  const contexts = new Set<string>()
  const errors: string[] = []
  const host: RemoteSwarmOpsHost = {
    sessions: new Map([[sessionKey, state]]),
    maxParallelWorkers: 1,
    slotQueue: [],
    memoryGateOpts: { readMemoryUsage: () => null, maxWaitMs: 0 },
    getActiveWorkerSlots: () => active,
    setActiveWorkerSlots: (n) => {
      active = n
    },
    getExecutor: () => executor,
    boardCache: new RemoteSwarmBoardCache(),
    rosterCache: new RemoteSwarmRosterCache(),
    readRoster: async () => roster,
    mutateRoster: async (_, fn) => fn(roster),
    appendBoardPost: async (_, input) => post(input.text, input.agent, input.channel),
    appendTranscriptStep: (_, _conv, _step, ev) => {
      if (ev.error) errors.push(ev.error)
    },
    setMcpContext: (key) => {
      contexts.add(key)
    },
    deleteMcpContext: (key) => {
      contexts.delete(key)
    },
    mintCallerToken: (_, name) => `test-${name}`,
    scheduleWorkerRun: (...args) => scheduleWorkerRunOp(host, ...args),
    pathExists: () => true,
    checkIdleWaiters() {},
    logWarn() {},
    deleteRuntimeIfOwner() {},
    recordCoordinatorTelemetry() {},
    notifyAfterBoardPost: () => [],
    killMemberInternal: async () => assert.fail('unexpected kill'),
  }
  function schedule(name = 'alpha', seq = state.boardSeqKnown) {
    assert.ok(scheduleWorkerRunOp(host, state, name, state.interruptGeneration, seq))
    const run = state.workers.get(name)?.runPromise
    assert.ok(run)
    return run
  }
  const posts = () => host.boardCache.querySinceSeq(location.swarmDir, 0, { maxPosts: 32 }).posts
  return { host, state, roster, executor, turns, errors, contexts, post, posts, schedule }
}

describe('RemoteSwarm workerScheduler — admission and board delivery', () => {
  it('advances irrelevant cursors, dispatches only mentions and settles to the active channel', async (t) => {
    const { roster, schedule, turns, post, posts, contexts, host } = scheduler(t)
    roster.channels.archived = { archived: true }
    roster.channels.work = {}
    roster.members.alpha.channels.push('archived', 'work')
    post('@alpha inspect parser')
    await schedule('beta')
    assert.equal(roster.members.beta.last_completed_seq, 1)
    assert.equal(turns.length, 0)
    await schedule()
    assert.deepEqual(
      turns.map((turn) => turn.workerName),
      ['alpha'],
    )
    assert.match(turns[0].prompt, /inspect parser/)
    assert.equal(turns[0].workerConversationId, 'conv-alpha')
    assert.deepEqual(
      posts()
        .slice(1)
        .map((p) => [p.agent, p.channel, p.text]),
      [['alpha', 'work', '@coordinator done']],
    )
    assert.equal(roster.members.alpha.phase, 'WAITING')
    assert.equal(roster.members.alpha.wait_since, 2)
    assert.equal(contexts.size, 0)
    assert.equal(host.getActiveWorkerSlots(), 0)
  })

  it('coalesces repeated wakes during execution and reuses a healthy warm session for new work', async (t) => {
    const { executor, turns, schedule, post, host, state } = scheduler(t)
    const run = executor.runWorkerTurn
    let secondRun: Promise<void> | undefined
    executor.runWorkerTurn = async (input) => {
      if (input.workerTurnSeq === 1) {
        const next = post('@alpha second item')
        secondRun = schedule('alpha', next.seq)
        schedule('alpha', next.seq)
      }
      return run(input)
    }
    post('@alpha first item')
    const firstRun = schedule()
    await firstRun
    assert.equal(secondRun, firstRun)
    assert.deepEqual(
      turns.map((turn) => turn.workerTurnSeq),
      [1, 2],
    )
    assert.match(turns[1].prompt, /second item/)
    assert.equal(turns[1].expectedWarmSession?.sessionKey, turns[0].workerSessionKey)
    assert.equal(state.workers.get('alpha')?.runPromise, null)
    assert.equal(host.getActiveWorkerSlots(), 0)
  })

  it('rejects stale generations, missing executors and shutdown; never runs a killed member', async (t) => {
    const { host, state, roster, post, turns, schedule } = scheduler(t)
    post('@alpha pending')
    assert.equal(scheduleWorkerRunOp(host, state, 'alpha', 2), false)
    assert.equal(
      scheduleWorkerRunOp({ ...host, getExecutor: () => undefined }, state, 'alpha'),
      false,
    )
    state.shuttingDown = true
    assert.equal(scheduleWorkerRunOp(host, state, 'alpha'), false)
    assert.equal(state.workers.size, 0)
    state.shuttingDown = false
    roster.members.alpha.killed = true
    await schedule()
    assert.equal(turns.length, 0)
    assert.equal(state.workers.get('alpha')?.running, false)
    assert.equal(roster.members.alpha.last_read_seq, 0)
  })

  it('removes aborted waiters and transfers one occupied slot to the next live worker', async (t) => {
    const { host, state } = scheduler(t)
    const acquire = (ac = new AbortController()) => acquireWorkerSlotOp(host, state, ac.signal)
    assert.equal(await acquire(), true)
    const abort = new AbortController()
    const cancelled = acquire(abort)
    const next = acquire()
    assert.equal(host.slotQueue.length, 2)
    abort.abort()
    assert.equal(await cancelled, false)
    assert.equal(host.slotQueue.length, 1)
    assert.equal(host.getActiveWorkerSlots(), 1)
    releaseWorkerSlotOp(host)
    assert.equal(await next, true)
    assert.equal(host.getActiveWorkerSlots(), 1)
    assert.equal(host.slotQueue.length, 0)
    releaseWorkerSlotOp(host)
    assert.equal(host.getActiveWorkerSlots(), 0)
  })

  it('hands the slot to a queued worker when the first memory sample exceeds the hard limit', async (t) => {
    const { host, state } = scheduler(t)
    let currentBytes = 98
    const guarded = {
      ...host,
      memoryGateOpts: {
        maxWaitMs: 0,
        softRatio: 0.7,
        hardRatio: 0.9,
        readMemoryUsage() {
          const reading = {
            currentBytes,
            maxBytes: 100,
            ratio: currentBytes / 100,
            version: 'v2' as const,
          }
          currentBytes = 25
          return reading
        },
      },
    }
    const acquire = () => acquireWorkerSlotOp(guarded, state, new AbortController().signal)
    const blocked = acquire()
    const next = acquire()
    assert.equal(host.slotQueue.length, 1)
    await assert.rejects(blocked, /REMOTE_SWARM_MEMORY_PRESSURE/)
    assert.equal(await next, true)
    assert.equal(host.getActiveWorkerSlots(), 1)
    releaseWorkerSlotOp(host)
    assert.equal(host.getActiveWorkerSlots(), 0)
  })

  it('reports executor failure once, frees the slot and dispatches an explicit retry cold', async (t) => {
    const { host, state, roster, executor, turns, post, posts, errors, schedule, contexts } =
      scheduler(t)
    const run = executor.runWorkerTurn
    executor.runWorkerTurn = async (input) => {
      turns.push(input)
      throw new Error('driver disconnected')
    }
    post('@alpha first attempt')
    await schedule()
    assert.deepEqual(errors, ['driver disconnected'])
    assert.deepEqual(
      posts()
        .slice(1)
        .map((p) => p.text),
      ['@coordinator [worker-error] driver disconnected'],
    )
    assert.equal(roster.members.alpha.last_completed_seq, 1)
    assert.equal(roster.members.alpha.phase, 'WAITING')
    assert.equal(host.getActiveWorkerSlots(), 0)
    assert.equal(contexts.size, 0)
    executor.runWorkerTurn = run
    await schedule()
    assert.equal(turns.length, 1)
    post('@alpha retry explicitly')
    await schedule()
    assert.equal(turns.length, 2)
    assert.notEqual(turns[1].workerSessionKey, turns[0].workerSessionKey)
    assert.equal(turns[1].expectedWarmSession, null)
    assert.equal(posts().at(-1)?.text, '@coordinator done')
    assert.equal(state.workers.get('alpha')?.inExecutorTurn, false)
  })

  it('retries only unconfirmed releases and leaves the retained warm lease untouched', async (t) => {
    const { state, host, schedule, executor, post } = scheduler(t)
    post('@alpha keep warm')
    await schedule()
    const worker = state.workers.get('alpha')!
    const keepSessionKey = worker.warmSessionKey
    assert.ok(keepSessionKey)
    for (const key of ['lost', 'busy', 'gone']) worker.pendingReleaseSessionKeys.add(key)
    const attempted: string[] = []
    executor.releaseWorkerSession = async (key) => {
      attempted.push(key)
      if (key === 'lost') throw new Error('offline')
      return { released: false, state: key === 'gone' ? 'not_found' : 'busy' }
    }
    assert.equal(await drainWorkerPendingReleases(host, worker, { keepSessionKey }), false)
    assert.deepEqual(worker.pendingReleaseSessionKeys, new Set([keepSessionKey, 'lost', 'busy']))
    executor.releaseWorkerSession = async (key) => {
      attempted.push(key)
      return { released: true, state: 'released' }
    }
    assert.equal(await drainWorkerPendingReleases(host, worker, { keepSessionKey }), true)
    assert.deepEqual(worker.pendingReleaseSessionKeys, new Set([keepSessionKey]))
    assert.deepEqual(attempted, ['lost', 'busy', 'gone', 'lost', 'busy'])
  })
})

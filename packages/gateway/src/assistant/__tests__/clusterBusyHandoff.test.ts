import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import { type AssistantClusterPorts, AssistantClusterRuntime } from '../clusterRuntime.js'

const uid = 'cluster-owner'
const evidence = '缺陷证据 Q-135：回调丢失'
const silent = { state: 'completed', summary: 'HEARTBEAT_OK' }

interface Options {
  now?: () => number
  file?: string
  firstDispatch?: Promise<void>
  checkWakeRisk?: AssistantClusterPorts['checkWakeRisk']
}

function setup(t: TestContext, opts: Options = {}) {
  const inbox = new AssistantCallbackInbox(opts.file ?? ':memory:')
  const store = inbox.cluster
  inbox.setPrimarySession({ userId: uid, sessionId: 'primary', agentId: 'main', title: '助理' })
  const calls: Parameters<AssistantClusterPorts['dispatchDelegate']>[0][] = []
  const errors: unknown[] = []
  const jobIds = new Map<string, string>()
  const runtime = new AssistantClusterRuntime({
    store,
    inbox,
    now: opts.now,
    warn: (e) => errors.push(e),
    checkWakeRisk: opts.checkWakeRisk,
    dispatchDelegate: async (input) => {
      const seq = calls.push(input)
      if (seq === 1 && opts.firstDispatch) await opts.firstDispatch
      const jobId = jobIds.get(input.operationId) ?? `job-${seq}`
      jobIds.set(input.operationId, jobId)
      return { jobId }
    },
  })
  t.after(() => {
    runtime.stop()
    inbox.close()
    assert.deepEqual(errors, [])
  })
  const source = store.createNode(uid, { name: '质量总监', reportMode: 'direct' }).node
  const target = store.createNode(uid, { name: '研发主管', reportMode: 'escalate' }).node
  const edge = store.createEdge(uid, {
    fromNodeId: source.id,
    toNodeId: target.id,
    label: '验收标准',
    cooldownMinutes: 5,
    maxHops: 2,
  }).edge
  const send = async () => {
    const from = await runtime.wakeNode(uid, source.id, { hopDepth: 1 })
    await runtime.onJobTerminal(from.jobId!, { state: 'completed', summary: evidence })
    return from
  }
  return { store, runtime, source, target, edge, calls, send }
}

test('busy downstream receives the original handoff once on release, independently of the direct report', async (t) => {
  const { store, runtime, source, target, edge, calls, send } = setup(t)
  const busy = await runtime.wakeNode(uid, target.id)
  const from = await send()
  await runtime.tick()
  assert.equal(calls.length, 2)
  assert.equal(store.getNode(uid, target.id)?.activeJobId, busy.jobId)
  assert.equal(store.getEdge(uid, edge.id)?.lastFiredAt, null)
  assert.equal(runtime.getSnapshot(uid).receipts?.[0]?.directRunId, from.runId)

  await runtime.onJobTerminal(busy.jobId!, silent)
  assert.equal(calls.length, 3)
  assert.equal(calls[2]!.userId, uid)
  assert.match(calls[2]!.goal, /研发主管.*质量总监.*验收标准/)
  assert.ok(calls[2]!.context?.includes(evidence))
  const relay = store.getNode(uid, target.id)!.activeJobId!
  assert.ok(relay && relay !== busy.jobId)
  assert.equal(store.findNodeByJobId(relay)?.activeHopDepth, 2)
  assert.ok(store.getEdge(uid, edge.id)?.lastFiredAt)
  assert.ok(
    store
      .getNodeRunDetail(uid, source.id, from.runId!)
      .steps.some((s) => s.kind === 'edge_out' && s.status === 'done'),
  )
  await runtime.onJobTerminal(relay, silent)
  await runtime.onJobTerminal(busy.jobId!, silent)
  await runtime.onJobTerminal(from.jobId!, { state: 'completed', summary: evidence })
  await Promise.all([runtime.tick(), runtime.tick()])
  assert.equal(calls.length, 3)
  assert.equal(runtime.getSnapshot(uid).receipts?.length, 1)
  assert.deepEqual(
    store
      .listNodeRuns(uid, target.id)
      .filter((r) => r.triggerKind === 'edge')
      .map((r) => r.status),
    ['silent'],
  )
})

test('a handoff racing the downstream dispatch lock is not lost before activeJobId is written', async (t) => {
  let release!: () => void
  const firstDispatch = new Promise<void>((resolve) => {
    release = resolve
  })
  const { store, runtime, target, calls, send } = setup(t, { firstDispatch })
  const waking = runtime.wakeNode(uid, target.id)
  await send()
  assert.equal(store.getNode(uid, target.id)?.activeJobId, null)
  release()
  const busy = await waking
  await runtime.onJobTerminal(busy.jobId!, silent)
  assert.equal(calls.length, 3)
  assert.ok(calls[2]!.context?.includes(evidence))
  assert.equal(store.getNode(uid, target.id)?.activeJobId, 'job-3')
})

test('two sources hand off to one busy target in order without mixing their evidence', async (t) => {
  const { store, runtime, target, calls, send } = setup(t)
  const other = store.createNode(uid, { name: '产品体验官' }).node
  store.createEdge(uid, { fromNodeId: other.id, toNodeId: target.id, label: '交互问题' })
  const busy = await runtime.wakeNode(uid, target.id)
  await send()
  const second = await runtime.wakeNode(uid, other.id)
  const secondEvidence = '复现 P-238：输入法遮挡'
  await runtime.onJobTerminal(second.jobId!, { state: 'completed', summary: secondEvidence })
  assert.equal(calls.length, 3)
  await runtime.onJobTerminal(busy.jobId!, silent)
  await runtime.tick()
  assert.equal(calls.length, 4)
  assert.match(calls[3]!.goal, /质量总监.*验收标准/)
  assert.ok(calls[3]!.context?.includes(evidence))
  assert.ok(!calls[3]!.context?.includes(secondEvidence))
  const firstJob = store.getNode(uid, target.id)!.activeJobId!
  await runtime.onJobTerminal(firstJob, silent)
  assert.equal(calls.length, 5)
  assert.match(calls[4]!.goal, /产品体验官.*交互问题/)
  assert.ok(calls[4]!.context?.includes(secondEvidence))
  assert.ok(!calls[4]!.context?.includes(evidence))
  const secondJob = store.getNode(uid, target.id)!.activeJobId!
  assert.notEqual(firstJob, secondJob)
  await runtime.onJobTerminal(secondJob, silent)
  await runtime.tick()
  assert.equal(calls.length, 5)
  assert.equal(
    store
      .listNodeRuns(uid, target.id)
      .filter((r) => r.triggerKind === 'edge' && r.status === 'silent').length,
    2,
  )
})

test('draining a handoff still requires approval and never issues the same request twice', async (t) => {
  let approvals = 0
  let requireApproval = false
  const { store, runtime, target, edge, calls, send } = setup(t, {
    checkWakeRisk: () => {
      if (!requireApproval) return
      approvals++
      return {
        confirmationId: 'confirm-relay',
        title: '确认操作',
        reason: '需要审批',
        kind: 'risk',
        expiresAt: Date.now() + 60_000,
      }
    },
  })
  const busy = await runtime.wakeNode(uid, target.id)
  await send()
  requireApproval = true
  await runtime.onJobTerminal(busy.jobId!, silent)
  await runtime.tick()
  await runtime.tick()
  assert.equal(approvals, 1)
  assert.equal(
    runtime
      .getSnapshot(uid)
      .recentEvents.filter((e) => e.kind === 'approval_pending' && e.nodeId === target.id).length,
    1,
  )
  assert.equal(store.getNode(uid, target.id)?.activeJobId, null)
  assert.equal(store.getEdge(uid, edge.id)?.lastFiredAt, null)
  assert.equal(calls.length, 2)
})

test('a fresh gateway recovers a pending handoff from SQLite after the prior job finishes offline', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cluster-handoff-'))
  const file = join(dir, 'inbox.db')
  const { store, runtime, target, send } = setup(t, { file })
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const busy = await runtime.wakeNode(uid, target.id)
  await send()
  runtime.stop()
  // Persist terminal state without a drain to exercise the periodic recovery path.
  store.recordNodeTerminal(uid, target.id, { jobId: busy.jobId, status: 'sleep', summary: '结束' })
  const loader = process.execArgv.find((arg) => arg.endsWith('/v5-local-test.mjs')) ?? 'tsx'
  const child = spawnSync(
    process.execPath,
    [
      '--import',
      loader,
      '--input-type=module',
      '-e',
      `
    import { AssistantCallbackInbox } from './packages/gateway/src/assistant/callbackInbox.ts'
    import { AssistantClusterRuntime } from './packages/gateway/src/assistant/clusterRuntime.ts'
    const inbox = new AssistantCallbackInbox(process.argv[1])
    const runtime = new AssistantClusterRuntime({
      inbox, store: inbox.cluster,
      dispatchDelegate: async ({ context }) => {
        console.log(context)
        return { jobId: 'recovered' }
      },
    })
    await runtime.tick()
    await runtime.onJobTerminal('recovered', { state: 'completed', summary: 'HEARTBEAT_OK' })
    await runtime.tick()
    runtime.stop()
    inbox.close()
  `,
      file,
    ],
    { cwd: new URL('../../../../../', import.meta.url), encoding: 'utf8', timeout: 30_000 },
  )
  assert.equal(child.status, 0, child.stderr)
  assert.ok(child.stdout.includes(evidence))
  const recovered = store.listNodeRuns(uid, target.id).filter((r) => r.triggerKind === 'edge')
  assert.deepEqual(
    recovered.map((r) => r.status),
    ['silent'],
  )
})

for (const change of ['paused', 'disconnected', 'edited', 'quota'] as const) {
  test(`queued handoff rechecks the current routing and limits: ${change}`, async (t) => {
    const { store, runtime, target, edge, calls, send } = setup(t)
    const busy = await runtime.wakeNode(uid, target.id)
    await send()
    if (change === 'paused') store.patchNode(uid, target.id, { paused: true })
    if (change === 'disconnected') store.deleteEdge(uid, edge.id)
    if (change === 'edited') store.patchEdge(uid, edge.id, { label: '其他职责' })
    if (change === 'quota') store.patchNode(uid, target.id, { maxWakesPerDay: 1 })
    await runtime.onJobTerminal(busy.jobId!, silent)
    await runtime.tick()
    assert.equal(calls.length, 2)
    assert.equal(store.getNode(uid, target.id)?.activeJobId, null)
    assert.equal(store.getNode(uid, target.id)?.wakesToday, 1)
    assert.equal(store.getEdge(uid, edge.id)?.lastFiredAt ?? null, null)
  })
}

test('transient receipt contention reuses the dispatch key and commits one target run', async (t) => {
  const { store, runtime, target, edge, calls, send } = setup(t)
  const busy = await runtime.wakeNode(uid, target.id)
  await send()
  const write = store.recordEdgeFired.bind(store)
  let locked = true
  store.recordEdgeFired = (...args) => {
    if (locked) throw Object.assign(new Error('busy writer'), { code: 'SQLITE_BUSY' })
    return write(...args)
  }
  await runtime.onJobTerminal(busy.jobId!, silent)
  assert.equal(store.getNode(uid, target.id)?.activeJobId, null)
  assert.equal(store.listNodeRuns(uid, target.id).length, 1)
  assert.equal(store.getEdge(uid, edge.id)?.lastFiredAt, null)
  locked = false
  await runtime.tick()
  assert.equal(calls.length, 4)
  assert.equal(calls[2]!.operationId, calls[3]!.operationId)
  assert.equal(store.getNode(uid, target.id)?.activeJobId, 'job-3')
  assert.equal(store.listNodeRuns(uid, target.id).length, 2)
  assert.equal(store.getNode(uid, target.id)?.wakesToday, 2)
  assert.equal(store.getEdge(uid, edge.id)?.history.length, 1)
  await runtime.onJobTerminal(store.getNode(uid, target.id)!.activeJobId!, silent)
  await runtime.tick()
  assert.equal(calls.length, 4)
})

test('a disconnect during async risk checking cancels the queued operation before dispatch', async (t) => {
  const hooks: { unlink?: () => void } = {}
  const { store, runtime, target, edge, calls, send } = setup(t, {
    checkWakeRisk: async () => {
      hooks.unlink?.()
      return undefined
    },
  })
  const busy = await runtime.wakeNode(uid, target.id)
  await send()
  hooks.unlink = () => store.deleteEdge(uid, edge.id)
  await runtime.onJobTerminal(busy.jobId!, silent)
  await runtime.tick()
  assert.equal(calls.length, 2)
  assert.equal(store.getNode(uid, target.id)?.activeJobId, null)
})

test('two queued runs on one edge respect the cooldown from actual delivery, not enqueue', async (t) => {
  let now = Date.now()
  const { store, runtime, target, edge, calls, send } = setup(t, { now: () => now })
  const busy = await runtime.wakeNode(uid, target.id)
  await send()
  await send()
  assert.equal(calls.length, 3)
  now += 60_000
  await runtime.onJobTerminal(busy.jobId!, silent)
  assert.equal(calls.length, 4)
  assert.equal(store.getEdge(uid, edge.id)?.lastFiredAt, now)
  await runtime.onJobTerminal(store.getNode(uid, target.id)!.activeJobId!, silent)
  now += 5 * 60_000 - 1
  await runtime.tick()
  assert.equal(calls.length, 4)
  now += 1
  await runtime.tick()
  assert.equal(calls.length, 5)
  assert.notEqual(calls[3]!.operationId, calls[4]!.operationId)
  assert.equal(store.getEdge(uid, edge.id)?.history.length, 2)
})

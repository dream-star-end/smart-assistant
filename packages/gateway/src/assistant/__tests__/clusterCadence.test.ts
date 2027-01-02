import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import Database from 'better-sqlite3'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import { type AssistantClusterPorts, AssistantClusterRuntime } from '../clusterRuntime.js'
import { AssistantClusterStore } from '../clusterStore.js'

const uid = 'resident'
const at = (hm: string, day = 2) => Date.parse(`2027-01-0${day}T${hm}+08:00`)
const silent = { state: 'completed', summary: 'HEARTBEAT_OK' }

function setup(t: TestContext, cap = 10, cooldownMinutes = 0) {
  let clock = at('00:00')
  const now = () => clock
  const dir = mkdtempSync(join(tmpdir(), 'resident-duty-'))
  const file = join(dir, 'cluster.db')
  const inbox = new AssistantCallbackInbox(':memory:')
  const calls: Parameters<AssistantClusterPorts['dispatchDelegate']>[0][] = []
  const errors: unknown[] = []
  const checks: { duringRisk?: (() => void) | undefined } = {}
  function open() {
    const db = new Database(file)
    const store = new AssistantClusterStore(db, { now })
    store.enableExperienceReview(uid)
    const runtime = new AssistantClusterRuntime({
      store,
      inbox,
      now,
      warn: (err) => errors.push(err),
      checkWakeRisk: async ({ node }) => {
        if (node.name === '质量总监') checks.duringRisk?.()
        return undefined
      },
      dispatchDelegate: async (input) => ({ jobId: `job-${calls.push(input)}` }),
    })
    return { db, store, runtime }
  }
  let h = open()
  const close = () => {
    h.runtime.stop()
    h.db.close()
  }
  t.after(() => {
    close()
    inbox.close()
    rmSync(dir, { recursive: true, force: true })
    assert.deepEqual(errors, [])
  })
  const src = h.store.createNode(uid, { name: '发布管家', reportMode: 'copy' }).node.id
  const dst = h.store.createNode(uid, {
    name: '质量总监',
    scheduleMode: 'interval',
    intervalHours: 12,
    maxWakesPerDay: cap,
  }).node.id
  h.store.patchNode(uid, dst, { scheduleAnchor: at('09:41') })
  const edge = h.store.createEdge(uid, {
    fromNodeId: src,
    toNodeId: dst,
    label: '复验',
    cooldownMinutes,
  }).edge.id
  return {
    checks,
    calls,
    src,
    dst,
    edge,
    get store() {
      return h.store
    },
    get runtime() {
      return h.runtime
    },
    get db() {
      return h.db
    },
    reopen: () => {
      close()
      h = open()
    },
    time: (hm: string, day = 2) => {
      clock = at(hm, day)
    },
    node: () => h.store.getNode(uid, dst)!,
    runs: () => h.store.listNodeRuns(uid, dst),
    pending: () =>
      h.db
        .prepare('SELECT operation FROM assistant_cluster_handoffs WHERE user_id=? ORDER BY seq')
        .pluck()
        .all(uid),
    send: async (summary: string) => {
      const job = await h.runtime.wakeNode(uid, src)
      await h.runtime.onJobTerminal(job.jobId!, { state: 'completed', summary })
      return job
    },
    finish: () => h.runtime.onJobTerminal(h.store.getNode(uid, dst)!.activeJobId!, silent),
  }
}

test('cap 10 protects both inspections; surplus handoffs survive midnight and restart in order', async (t) => {
  // Replay the first day's traffic pattern with synthetic evidence, not live tasks.
  const h = setup(t, 10, 5)
  for (const hm of [
    '03:46',
    '07:49',
    '09:41',
    '10:50',
    '11:48',
    '12:51',
    '13:50',
    '14:50',
    '15:45',
  ]) {
    h.time(hm)
    if (hm === '09:41') await h.runtime.tick()
    else await h.send(`已发布版本 ${hm}`)
    assert.ok(await h.finish())
  }
  h.time('16:46')
  const held = await h.send('待复验 9')
  assert.equal(h.node().wakesToday, 9)
  assert.equal(h.node().activeJobId, null)
  assert.equal(h.pending().length, 1)
  assert.ok(
    h.store.getNodeRunDetail(uid, h.src, held.runId!).steps.some((s) => /预留/.test(s.label)),
  )
  h.time('20:46')
  await h.send('待复验 10')
  h.time('21:41')
  await h.runtime.tick()
  assert.ok(await h.finish())
  assert.equal(h.node().wakesToday, 10)
  assert.equal(
    h.runs().filter((r) => r.triggerKind === 'interval' && r.status === 'silent').length,
    2,
  )
  h.time('21:43')
  await h.send('待复验 11')
  const pending = h.pending()
  assert.equal(pending.length, 3)
  h.reopen()
  h.time('23:59')
  await h.runtime.tick()
  assert.deepEqual(h.pending(), pending)
  assert.equal(h.node().activeJobId, null)
  for (const [i, hm] of ['00:00', '00:05', '00:10'].entries()) {
    h.time(hm, 3)
    await Promise.all([h.runtime.tick(), h.runtime.tick()])
    assert.equal(h.node().wakesToday, i + 1)
    assert.ok(h.calls.at(-1)?.context?.includes(`待复验 ${9 + i}`))
    assert.equal(h.calls.at(-1)?.operationId, `cluster:${h.dst}:${pending[i]}`)
    assert.ok(await h.finish())
    assert.equal(h.node().activeJobId, null)
  }
  await h.runtime.tick()
  assert.equal(h.node().wakesToday, 3)
  assert.deepEqual(h.pending(), [])
  assert.equal(h.node().nextRunAt, at('09:41', 3))
  assert.equal(h.store.getEdge(uid, h.edge)?.history.length, 11)
})

test('new evidence inside cooldown waits for actual delivery, duplicate terminal cannot replay', async (t) => {
  const h = setup(t, 10, 10)
  for (const due of ['09:41', '21:41']) {
    h.time(due)
    await h.runtime.tick()
    assert.ok(await h.finish())
  }
  h.time('21:44')
  await h.send('第一条')
  await h.finish()
  h.time('21:45')
  const job = await h.send('第二条')
  await h.runtime.onJobTerminal(job.jobId!, { state: 'completed', summary: '第二条' })
  assert.equal(h.pending().length, 1)
  assert.equal(h.store.getEdge(uid, h.edge)?.history.length, 1)
  assert.ok(
    h.store.getNodeRunDetail(uid, h.src, job.runId!).steps.some((s) => /冷却/.test(s.label)),
  )
  h.reopen()
  h.time('21:53:59.999')
  await h.runtime.tick()
  assert.equal(h.node().activeJobId, null)
  h.time('21:54')
  await h.runtime.tick()
  assert.ok(h.calls.at(-1)?.context?.includes('第二条'))
  assert.ok(await h.finish())
  await h.runtime.tick()
  assert.deepEqual(
    h.runs().map((r) => r.triggerKind),
    ['edge', 'edge', 'interval', 'interval'],
  )
  assert.equal(h.store.getEdge(uid, h.edge)?.lastFiredAt, at('21:54'))
  assert.deepEqual(h.pending(), [])
})

test('a running handoff never silently consumes a due slot; next handoff yields to inspection', async (t) => {
  const h = setup(t)
  h.time('09:40')
  await h.send('正在复验')
  await h.send('第二批')
  h.time('09:41')
  await h.runtime.tick()
  assert.equal(h.node().nextRunAt, at('09:41'))
  h.reopen()
  h.time('09:42')
  assert.ok(await h.finish())
  assert.equal(h.node().activeJobId, null)
  await h.runtime.tick()
  assert.equal(h.runs()[0]?.triggerKind, 'interval')
  assert.equal(h.node().nextRunAt, at('21:41'))
  assert.ok(await h.finish())
  assert.ok(h.calls.at(-1)?.context?.includes('第二批'))
  assert.ok(await h.finish())
  assert.deepEqual(h.pending(), [])
})

test('quota and cooldown are rechecked after async risk evaluation without losing the handoff', async (t) => {
  const h = setup(t, 10, 10)
  h.time('01:00')
  await h.send('第一批')
  await h.finish()
  h.time('01:11')
  h.checks.duringRisk = () => h.store.patchNode(uid, h.dst, { maxWakesPerDay: 3 })
  await h.send('第二批')
  assert.equal(h.node().activeJobId, null)
  assert.equal(h.pending().length, 1)
  h.store.patchNode(uid, h.dst, { maxWakesPerDay: 4 })
  h.checks.duringRisk = () => h.store.patchEdge(uid, h.edge, { cooldownMinutes: 15 })
  await h.runtime.tick()
  assert.equal(h.node().activeJobId, null)
  h.checks.duringRisk = undefined
  h.time('01:15')
  await h.runtime.tick()
  assert.ok(await h.finish())
  assert.equal(h.node().wakesToday, 2)
  assert.deepEqual(h.pending(), [])
})

test('expiry records one non-delivery even if the target never had spare capacity', async (t) => {
  const h = setup(t, 2)
  const job = await h.send('过期线索')
  assert.equal(h.pending().length, 1)
  h.time('00:00', 3)
  await h.runtime.tick()
  assert.equal(h.pending().length, 1)
  h.time('00:00', 4)
  await h.runtime.tick()
  await h.runtime.tick()
  assert.deepEqual(h.pending(), [])
  assert.equal(h.store.getEdge(uid, h.edge)?.lastFiredAt, null)
  assert.equal(
    h.store.getEdge(uid, h.edge)?.history.filter((x) => x.blockedReason?.includes('过期')).length,
    1,
  )
  assert.equal(
    h.store
      .getNodeRunDetail(uid, h.src, job.runId!)
      .steps.filter((s) => s.kind === 'edge_out' && s.status === 'error').length,
    1,
  )
  assert.ok(h.runs().every((r) => r.triggerKind === 'interval'))
})

test('legacy rows acquire one fixed deadline, without losing operation identity or extending on restart', async (t) => {
  const h = setup(t, 2)
  h.time('08:41')
  await h.send('升级前已排队')
  const originalKey = h.pending()
  assert.equal(originalKey.length, 1)
  // Restore the previous shape in the isolated fixture, not the live store.
  h.db.exec('ALTER TABLE assistant_cluster_handoffs DROP COLUMN expires_at')
  h.time('00:01', 3)
  h.reopen()
  h.reopen()
  assert.deepEqual(h.pending(), originalKey)
  assert.equal(
    h.db
      .prepare('SELECT expires_at FROM assistant_cluster_handoffs WHERE user_id=?')
      .pluck()
      .get(uid),
    at('00:00', 4),
  )
  h.store.patchNode(uid, h.dst, { maxWakesPerDay: 5 })
  await h.runtime.tick()
  assert.equal(h.runs()[0]?.triggerKind, 'interval')
  await h.finish()
  assert.equal(h.calls.at(-1)?.operationId, `cluster:${h.dst}:${originalKey[0]}`)
  await h.finish()
  assert.deepEqual(h.pending(), [])
})

test('non-default timezone governs both the quota window and the next available day', async (t) => {
  const h = setup(t, 3)
  h.db.exec(
    'CREATE TABLE assistant_preferences(user_id TEXT PRIMARY KEY, timezone_offset_minutes INTEGER)',
  )
  h.db.prepare('INSERT INTO assistant_preferences VALUES(?,?)').run(uid, -210)
  // UTC-03:30 changes days at 11:30 Taipei. Before then only 09:41 needs a seat.
  await h.send('版本 A')
  await h.finish()
  await h.send('版本 B')
  await h.finish()
  await h.send('版本 C')
  assert.equal(h.pending().length, 1)
  h.time('09:41')
  await h.runtime.tick()
  await h.finish()
  assert.equal(h.node().wakesToday, 3)
  h.time('11:29')
  await h.runtime.tick()
  assert.equal(h.node().activeJobId, null)
  h.time('11:30')
  await h.runtime.tick()
  assert.ok(h.calls.at(-1)?.context?.includes('版本 C'))
  assert.ok(await h.finish())
  assert.equal(h.node().wakesToday, 1)
  assert.deepEqual(h.pending(), [])
})

test('a handoff in flight at risk evaluation yields to a newly due inspection', async (t) => {
  const h = setup(t)
  h.time('09:40')
  h.checks.duringRisk = () => h.time('09:41')
  await h.send('等待复验')
  assert.equal(h.node().activeJobId, null)
  assert.equal(h.pending().length, 1)
  h.checks.duringRisk = undefined
  await h.runtime.tick()
  assert.equal(h.runs()[0]?.triggerKind, 'interval')
  assert.ok(await h.finish())
  assert.equal(h.runs()[0]?.triggerKind, 'edge')
  assert.ok(await h.finish())
  assert.deepEqual(h.pending(), [])
})

test('pause cancels a deferred transfer permanently; increasing capacity must not revive it', async (t) => {
  const h = setup(t, 2)
  await h.send('不再需要的线索')
  assert.equal(h.pending().length, 1)
  h.store.patchNode(uid, h.src, { paused: true })
  h.store.patchNode(uid, h.src, { paused: false })
  h.store.patchNode(uid, h.dst, { maxWakesPerDay: 5 })
  h.reopen()
  await h.runtime.tick()
  assert.deepEqual(h.pending(), [])
  assert.equal(h.runs().length, 0)
})

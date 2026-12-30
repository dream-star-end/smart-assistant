import assert from 'node:assert/strict'
import { test } from 'node:test'
import { carrierRetryDelayMs, ContainerLinkRecovery, type ContainerLinkRecoveryOptions } from '../ws/containerLinkRecovery.js'
import type { Queryable } from '../dispatch/turnDispatchStore.js'
import { containerLinkReconnect, resetMetricsForTest } from '../admin/metrics.js'

const carrier = { uid: '42', containerId: 7 }
const row = { session_id: 's', client_message_id: 'm', agent_id: 'main', dispatch_id: 'd', attempt_no: 1, lease_epoch: '2' }
const pool = { query: async (sql: string) => ({ rows: sql.includes('SELECT DISTINCT') ? [{ user_id: '42', container_id: 7 }] : [row] }) } as unknown as Queryable
const options = (attach: ContainerLinkRecoveryOptions['attach']): ContainerLinkRecoveryOptions => ({ pool, channel: 'v5', attach, drain: async () => {}, retryMs: 1, spacingMs: 1, maxAttempts: 3 })
async function until(predicate: () => boolean): Promise<void> {
  const end = Date.now() + 3000
  while (!predicate()) { if (Date.now() > end) throw new Error('condition timed out'); await new Promise(resolve => setTimeout(resolve, 5)) }
}

test('startup scans open carriers and restores exact dispatch identity after draining', async () => {
  const calls: string[] = []
  const recovery = new ContainerLinkRecovery({ ...options(async (got, rows) => {
    assert.deepEqual(got, carrier)
    assert.deepEqual(rows, [{ sessionId: 's', clientMessageId: 'm', agentId: 'main', dispatchId: 'd', attemptNo: 1, leaseEpoch: 2 }])
    calls.push('attach'); return 'rebuilt'
  }), drain: async () => { calls.push('drain') } })
  try { await Promise.all([recovery.start(), recovery.start()]); assert.deepEqual(calls, ['drain', 'attach']) }
  finally { recovery.stop(); await recovery.drain() }
})

test('transient activation failure retries only the failed page, without revisiting restored carriers', async () => {
  const cursors: unknown[][] = []
  const attached: number[] = []
  const first = Array.from({ length: 100 }, (_, i) => ({ user_id: '42', container_id: i + 1 }))
  const recovery = new ContainerLinkRecovery({ ...options(async (got) => {
    attached.push(got.containerId)
    return 'rebuilt'
  }), paused: true, pool: { query: async (sql: string, params: unknown[]) => {
    if (!sql.includes('SELECT DISTINCT')) return { rows: [row] }
    cursors.push(params)
    if (cursors.length === 2) throw Object.assign(new Error('read conflict'), { code: '40001' })
    return { rows: cursors.length === 1 ? first : [{ user_id: '42', container_id: 101 }] }
  } } as unknown as Queryable })
  try {
    await recovery.setActive(true)
    await Promise.all([recovery.start(), recovery.start()])
    assert.deepEqual(cursors, [['v5', null, null], ['v5', '42', 100], ['v5', '42', 100]])
    assert.deepEqual(attached, Array.from({ length: 101 }, (_, i) => i + 1))
  } finally { recovery.stop(); await recovery.drain() }
})

test('bounded scan retries do not poison a later start or reset a carrier dial budget', async () => {
  let scans = 0
  let dials = 0
  let failed = true
  const recovery = new ContainerLinkRecovery({ ...options(async () => { dials++; throw new Error('offline') }),
    maxAttempts: 1, pool: { query: async (sql: string) => {
      if (!sql.includes('SELECT DISTINCT')) return { rows: [row] }
      scans++
      if (failed) throw Object.assign(new Error('not ready'), { code: '57P03' })
      return { rows: [{ user_id: '42', container_id: 7 }] }
    } } as unknown as Queryable })
  try {
    recovery.lost(42n, 7)
    await recovery.drain()
    await recovery.start()
    assert.equal(scans, 4)
    failed = false
    await Promise.all([recovery.start(), recovery.start()])
    await recovery.start()
    assert.equal(scans, 5)
    assert.equal(dials, 1)
  } finally { recovery.stop(); await recovery.drain() }
})

test('non-transient scan errors are not retried based on text or masked by later starts', async () => {
  for (const fields of [{ code: '42501' }, { code: 'ECONNRESET', retryable: false }, {}]) {
    let scans = 0
    const recovery = new ContainerLinkRecovery({ ...options(async () => 'rebuilt'),
      pool: { query: async () => { scans++; throw Object.assign(new Error('ECONNRESET'), fields) } } as unknown as Queryable })
    try {
      await recovery.start()
      assert.equal(scans, 1)
      await recovery.start()
      assert.equal(scans, 2)
    } finally { recovery.stop(); await recovery.drain() }
  }
})

test('step-down cancels scan backoff; the next activation owns exactly one fresh scan', async () => {
  let scans = 0
  let retries = 0
  let dials = 0
  const recovery = new ContainerLinkRecovery({ ...options(async () => { dials++; return 'rebuilt' }),
    paused: true, retryMs: 60_000, log: { warn: message => {
      if (message === 'container-link: retrying startup scan') retries++
    } },
    pool: { query: async (sql: string) => {
      if (!sql.includes('SELECT DISTINCT')) return { rows: [row] }
      if (++scans === 1) throw Object.assign(new Error('unavailable'), { retryable: true })
      return { rows: [{ user_id: '42', container_id: 7 }] }
    } } as unknown as Queryable })
  try {
    await recovery.setActive(true)
    await until(() => retries === 1)
    await recovery.setActive(false)
    assert.equal(scans, 1)
    assert.equal(dials, 0)
    await recovery.setActive(true)
    await recovery.setActive(true)
    await recovery.drain()
    assert.equal(scans, 2)
    assert.equal(dials, 1)
  } finally { recovery.stop(); await recovery.drain() }
})

test('a late old scan cannot clear the next leader scan or restore a stale carrier', async () => {
  const replies: Array<(rows: unknown[]) => void> = []
  const dials: number[] = []
  const recovery = new ContainerLinkRecovery({ ...options(async got => { dials.push(got.containerId); return 'rebuilt' }),
    paused: true, pool: { query: async (sql: string) => {
      if (!sql.includes('SELECT DISTINCT')) return { rows: [row] }
      return { rows: await new Promise<unknown[]>(resolve => replies.push(resolve)) }
    } } as unknown as Queryable })
  try {
    await recovery.setActive(true)
    const draining = recovery.setActive(false)
    await recovery.setActive(true)
    replies[0]!([{ user_id: '42', container_id: 7 }])
    await draining
    const joining = recovery.rescan()
    assert.equal(replies.length, 2)
    replies[1]!([{ user_id: '42', container_id: 8 }])
    await joining
    assert.deepEqual(dials, [8])
  } finally { recovery.stop(); for (const reply of replies) reply([]); await recovery.drain() }
})

test('control-only wake from a previous leader cannot keep an ended dispatch alive', async () => {
  let dials = 0
  const recovery = new ContainerLinkRecovery({ ...options(async () => { dials++; return 'rebuilt' }),
    pool: { query: async (sql: string) => ({ rows: sql.includes('SELECT DISTINCT')
      ? [{ user_id: '42', container_id: 7 }] : [] }) } as unknown as Queryable })
  try {
    await recovery.wake(carrier)
    assert.equal(dials, 1)
    await recovery.setActive(false)
    await recovery.setActive(true)
    await recovery.drain()
    assert.equal(dials, 1)
  } finally { recovery.stop(); await recovery.drain() }
})

test('a full minute of stability replenishes the per-carrier retry budget, not a short reconnect', async () => {
  let now = 0
  let calls = 0
  const recovery = new ContainerLinkRecovery({
    ...options(async () => { calls++; return 'rebuilt' }), maxAttempts: 1, now: () => now,
  })
  try {
    for (let i = 0; i < 10; i++) {
      recovery.lost(42n, 7)
      await recovery.drain()
      assert.equal(calls, i + 1)
      now += 60_000
    }
    now--
    recovery.lost(42n, 7)
    await recovery.drain()
    assert.equal(calls, 10)
    now += 60_000
    recovery.lost(42n, 7)
    await recovery.drain()
    assert.equal(calls, 10, 'being disconnected is not proof of stability')
  } finally { recovery.stop(); await recovery.drain() }
})

test('one carrier in backoff does not block other wakes; backoff has a hard ceiling', async () => {
  const seen: number[] = []
  const recovery = new ContainerLinkRecovery({
    ...options(async got => { seen.push(got.containerId); return 'rebuilt' }), retryMs: 10_000,
  })
  try {
    recovery.lost(42n, 7)
    await recovery.wake({ uid: '43', containerId: 8 })
    assert.deepEqual(seen, [8])
    assert.equal(carrierRetryDelayMs(1000, 7, 1), 16_000)
    assert.equal(carrierRetryDelayMs(1000, 2, 0), 3_400)
  } finally { recovery.stop(); await recovery.drain() }
})

test('transport flapping has a retry cap, including successful TCP reconnects', async () => {
  resetMetricsForTest()
  let attempts = 0
  const recovery = new ContainerLinkRecovery(options(async () => {
    attempts++; recovery.lost(42n, 7); return 'rebuilt'
  }))
  try {
    recovery.lost(42n, 7)
    await until(() => {
      const lines: string[] = []; containerLinkReconnect.render(lines)
      return lines.some(line => line.includes('outcome="exhausted"') && line.endsWith(' 1'))
    })
    recovery.lost(42n, 7)
    await recovery.drain()
    assert.equal(attempts, 3)
  } finally { recovery.stop(); await recovery.drain() }
})

test('vanished carrier never retries; closed dispatch never dials', async () => {
  let attempts = 0
  const recovery = new ContainerLinkRecovery(options(async () => { attempts++; return 'vanished' }))
  await recovery.start(); await recovery.drain()
  assert.equal(attempts, 1)
  recovery.stop()
  const closed = new ContainerLinkRecovery({ ...options(async () => { throw new Error('must not dial') }), pool: { query: async () => ({ rows: [] }) } as unknown as Queryable })
  closed.lost(42n, 7); await closed.drain(); closed.stop()
})

test('shutdown fences late startup scan and reconnect dispatch lookup', async () => {
  for (const startup of [true, false]) {
    let release!: () => void
    let queried = false
    const barrier = new Promise<void>(resolve => { release = resolve })
    let attached = false
    const recovery = new ContainerLinkRecovery({ ...options(async () => { attached = true; return 'rebuilt' }),
      pool: { query: async () => { queried = true; await barrier; return { rows: startup ? [{ user_id: '42', container_id: 7 }] : [row] } } } as unknown as Queryable })
    if (startup) void recovery.start(); else recovery.lost(42n, 7)
    await until(() => queried)
    recovery.stop(); release(); await recovery.drain()
    assert.equal(attached, false)
  }
})

test('recovery failures retry serially and stop cancels the pending backoff', async () => {
  let attempts = 0
  const recovery = new ContainerLinkRecovery({ ...options(async () => { attempts++; throw new Error('dial failed') }), retryMs: 1000 })
  await recovery.start()
  recovery.stop(); await recovery.drain()
  assert.equal(attempts, 1)
})

test('desktop pending checks preserve the full lifetime reconnect budget', async () => {
  resetMetricsForTest()
  let ready = false
  let checks = 0
  let dials = 0
  const outcomes: string[] = []
  const recovery = new ContainerLinkRecovery({ ...options(async () => {
    checks++
    if (!ready) return 'pending'
    dials++
    recovery.lost(42n, 7)
    return 'rebuilt'
  }), maxAttempts: 5, log: { info: (_message, fields) => {
    if (typeof fields?.outcome === 'string') outcomes.push(fields.outcome)
  } } })
  try {
    await recovery.start()
    await until(() => checks >= 8)
    assert.equal(dials, 0)
    assert.equal(outcomes.length, 0)
    const lines: string[] = []; containerLinkReconnect.render(lines)
    assert.equal(lines.some(line => line.startsWith('container_link_reconnect_total{')), false)
    ready = true
    await until(() => outcomes.includes('exhausted'))
    assert.equal(dials, 5)
    assert.equal(outcomes.filter(outcome => outcome === 'attempt').length, 5)
    assert.equal(outcomes.filter(outcome => outcome === 'success').length, 5)
    assert.equal(outcomes.filter(outcome => outcome === 'exhausted').length, 1)
  } finally { recovery.stop(); await recovery.drain() }
})

test('pending desktop leaves the startup queue available and shutdown cancels polling', async () => {
  let checks = 0
  let restoredOther = false
  const recovery = new ContainerLinkRecovery({ ...options(async got => {
    if (got.containerId === 7) { checks++; return 'pending' }
    restoredOther = true
    return 'rebuilt'
  }), pool: { query: async (sql: string) => ({ rows: sql.includes('SELECT DISTINCT')
    ? [{ user_id: '42', container_id: 7 }, { user_id: '43', container_id: 8 }] : [row] }) } as unknown as Queryable })
  try {
    await recovery.start()
    assert.equal(restoredOther, true)
    await until(() => checks >= 8)
    recovery.stop(); await recovery.drain()
    const stoppedAt = checks
    recovery.lost(42n, 7)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(checks, stoppedAt)
  } finally { recovery.stop(); await recovery.drain() }
})

test('dispatch lookup errors still exhaust the reconnect budget', async () => {
  let queries = 0
  const outcomes: string[] = []
  const recovery = new ContainerLinkRecovery({ ...options(async () => { throw new Error('must not dial') }),
    pool: { query: async () => { queries++; throw new Error('database unavailable') } } as unknown as Queryable,
    log: { info: (_message, fields) => { if (typeof fields?.outcome === 'string') outcomes.push(fields.outcome) } },
  })
  try {
    recovery.lost(42n, 7)
    await until(() => outcomes.includes('exhausted'))
    assert.equal(queries, 3)
    assert.equal(outcomes.filter(outcome => outcome === 'attempt').length, 3)
  } finally { recovery.stop(); await recovery.drain() }
})

test('durable wake coalesces with recovery and permits zero dispatches', async () => {
  let attachCount = 0
  const recovery = new ContainerLinkRecovery({ ...options(async (got, rows, _signal, keepAlive) => {
    assert.deepEqual(got, carrier)
    assert.equal(rows.length, 0)
    assert.equal(keepAlive, true)
    attachCount++
    return 'rebuilt'
  }), pool: { query: async () => ({ rows: [] }) } as unknown as Queryable })
  try {
    await Promise.all([recovery.wake(carrier), recovery.wake(carrier)])
    assert.equal(attachCount, 1)
  } finally { recovery.stop(); await recovery.drain() }
})

test('control-only wake retains lifetime retry cap across repeated poll requests', async () => {
  resetMetricsForTest()
  let calls = 0
  const recovery = new ContainerLinkRecovery({ ...options(async () => {
    calls++
    throw new Error('offline')
  }), pool: { query: async () => ({ rows: [] }) } as unknown as Queryable })
  try {
    await recovery.wake(carrier)
    await until(() => calls === 4)
    await recovery.drain()
    await Promise.all([recovery.wake(carrier), recovery.wake(carrier)])
    assert.equal(calls, 4) // initial wake plus the existing three retries
  } finally { recovery.stop(); await recovery.drain() }
})

/**
 * B1 unit:finalizeJournalReconciler 调度行为 + 阈值钳制(不依赖 PG)。
 *
 * SQL 真行为(committed/aborted 分类、GC LIMIT)见 integ 测试(需 REQUIRE_TEST_DB)。
 * 这里只覆盖 sweeper 包装层 + 两个 SLA resolver。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'
import { antigravityOwnerProtectedSql } from '../billing/antigravityRouteAuthority.js'
import {
  alertStuckDurableFinalizing,
  DEFAULT_DURABLE_FINALIZING_ALERT_AGE_MS,
  DEFAULT_DURABLE_WAIVER_AGE_MS,
  DEFAULT_STUCK_THRESHOLD_MS,
  GATEWAY_EXITED_AT_CTX_KEY,
  journalHasGatewayExitMark,
  markGatewayShutdownEvidence,
  clearGatewayShutdownEvidenceByDispatchIds,
  MAX_DURABLE_FINALIZING_ALERT_AGE_MS,
  MAX_DURABLE_WAIVER_AGE_MS,
  MAX_STUCK_THRESHOLD_MS,
  resolveDurableFinalizingAlertAgeMs,
  resolveDurableWaiverAgeMs,
  resolveStuckThresholdMs,
  type StuckDurableFinalizingRow,
  startFinalizeJournalReconciler,
} from '../billing/finalizeJournalReconciler.js'
import { EVENTS } from '../admin/alertEvents.js'
import type { AlertEventInput } from '../admin/alertOutbox.js'

describe('resolveStuckThresholdMs', () => {
  test('env 缺省 → floor(默认 codex 600s → 30min)', () => {
    assert.equal(resolveStuckThresholdMs(undefined, undefined), DEFAULT_STUCK_THRESHOLD_MS)
  })
  test('env 低于 floor → 向上夹到 floor(不允许把阈值调小)', () => {
    assert.equal(resolveStuckThresholdMs(1000, 600_000), DEFAULT_STUCK_THRESHOLD_MS)
  })
  test('env 高于 floor → 采用 env', () => {
    assert.equal(resolveStuckThresholdMs(5_000_000, 600_000), 5_000_000)
  })
  test('codexMax 提高 → floor = codexMax*3', () => {
    assert.equal(resolveStuckThresholdMs(undefined, 1_000_000), 3_000_000)
  })
  test('非法 env / codexMax → 回落默认 floor', () => {
    assert.equal(resolveStuckThresholdMs('abc', Number.NaN), DEFAULT_STUCK_THRESHOLD_MS)
  })
  test('1e100 等非安全整数 env → 拒绝,回落 floor(防 ::bigint 指数记法打挂)', () => {
    assert.equal(resolveStuckThresholdMs(1e100, 600_000), DEFAULT_STUCK_THRESHOLD_MS)
    assert.equal(resolveStuckThresholdMs('1e100', 600_000), DEFAULT_STUCK_THRESHOLD_MS)
  })
  test('env 超过 24h 上限 → 封到 MAX', () => {
    assert.equal(
      resolveStuckThresholdMs(MAX_STUCK_THRESHOLD_MS * 10, 600_000),
      MAX_STUCK_THRESHOLD_MS,
    )
  })
})

describe('resolveDurableWaiverAgeMs', () => {
  test('缺省/过小值 → 24h floor', () => {
    assert.equal(resolveDurableWaiverAgeMs(undefined), DEFAULT_DURABLE_WAIVER_AGE_MS)
    assert.equal(resolveDurableWaiverAgeMs(1_000, DEFAULT_STUCK_THRESHOLD_MS), DEFAULT_DURABLE_WAIVER_AGE_MS)
  })
  test('stuck threshold 高于 24h 时成为新 floor', () => {
    const stuck = DEFAULT_DURABLE_WAIVER_AGE_MS + 1_000
    assert.equal(resolveDurableWaiverAgeMs(undefined, stuck), stuck)
  })
  test('合法 env 可延长但不能超过一年上限', () => {
    const twoDays = 2 * DEFAULT_DURABLE_WAIVER_AGE_MS
    assert.equal(resolveDurableWaiverAgeMs(twoDays), twoDays)
    assert.equal(
      resolveDurableWaiverAgeMs(MAX_DURABLE_WAIVER_AGE_MS * 2),
      MAX_DURABLE_WAIVER_AGE_MS,
    )
  })
  test('非法/非安全整数 env 回落 floor', () => {
    assert.equal(resolveDurableWaiverAgeMs('abc'), DEFAULT_DURABLE_WAIVER_AGE_MS)
    assert.equal(resolveDurableWaiverAgeMs(1e100), DEFAULT_DURABLE_WAIVER_AGE_MS)
  })
})

describe('startFinalizeJournalReconciler', () => {
  const noGc = async () => 0

  test('Box billing recovery shares the existing tick without blocking legacy reconcile/GC', async () => {
    let boxCalls = 0, gcCalls = 0, errors = 0
    const h = startFinalizeJournalReconciler({
      runOnStart: false,
      reconcileFn: async () => ({ committed: 1, aborted: 0, durableWaived: 0 }),
      boxRecoveryFn: async () => { boxCalls++; throw new Error('synthetic Box DB failure') },
      alertStuckFinalizingFn: async () => 0,
      gcFn: async () => { gcCalls++; return 2 },
      onError: () => { errors++ },
    })
    try {
      const result = await h.runNow()
      assert.equal(boxCalls, 1)
      assert.equal(errors, 1)
      assert.equal(gcCalls, 1)
      assert.equal(result.committed, 1)
      assert.equal(result.gc, 2)
    } finally { h.stop() }
  })

  test('leader stop drains active tick and forbids a not-yet-started Box stage', async () => {
    let releaseLegacy!: () => void
    let signalLegacy!: () => void
    const legacyStarted = new Promise<void>((resolve) => { signalLegacy = resolve })
    const legacyGate = new Promise<void>((resolve) => { releaseLegacy = resolve })
    let boxCalls = 0
    const h = startFinalizeJournalReconciler({ runOnStart: false,
      reconcileFn: async () => { signalLegacy(); await legacyGate
        return { committed: 0, aborted: 0, durableWaived: 0 } },
      boxRecoveryFn: async () => { boxCalls++ },
      alertStuckFinalizingFn: async () => 0, gcFn: noGc })
    const tick = h.runNow()
    await legacyStarted
    let drained = false
    const stop = h.stop().then(() => { drained = true })
    await Promise.resolve()
    assert.equal(drained, false, 'handoff must wait for old tick')
    releaseLegacy()
    await Promise.all([tick, stop])
    assert.equal(drained, true)
    assert.equal(boxCalls, 0, 'old leader may not enter Box recovery after stop')
  })

  test('leader stop waits for Box recovery already in progress', async () => {
    let releaseBox!: () => void
    let signalBox!: () => void
    const boxStarted = new Promise<void>((resolve) => { signalBox = resolve })
    const boxGate = new Promise<void>((resolve) => { releaseBox = resolve })
    const h = startFinalizeJournalReconciler({ runOnStart: false,
      reconcileFn: async () => ({ committed: 0, aborted: 0, durableWaived: 0 }),
      boxRecoveryFn: async () => { signalBox(); await boxGate },
      alertStuckFinalizingFn: async () => 0, gcFn: noGc })
    const tick = h.runNow()
    await boxStarted
    let drained = false
    const stop = h.stop().then(() => { drained = true })
    await Promise.resolve()
    assert.equal(drained, false)
    releaseBox()
    await Promise.all([tick, stop])
    assert.equal(drained, true)
  })

  test('runOnStart 默认 true,boot 立即 reconcile 一次', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    let n = 0
    const h = startFinalizeJournalReconciler({
      intervalMs: 60_000,
      reconcileFn: async () => {
        n++
        return { committed: 1, aborted: 2, durableWaived: 3 }
      },
      gcFn: noGc,
      alertStuckFinalizingFn: async () => 0,
    })
    await new Promise((r) => setImmediate(r))
    assert.equal(n, 1)
    await h.stop()
  })

  test('runOnStart=false → boot 不跑', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    let n = 0
    const h = startFinalizeJournalReconciler({
      intervalMs: 60_000,
      runOnStart: false,
      reconcileFn: async () => {
        n++
        return { committed: 0, aborted: 0, durableWaived: 0 }
      },
      gcFn: noGc,
      alertStuckFinalizingFn: async () => 0,
    })
    t.mock.timers.tick(59_999)
    await new Promise((r) => setImmediate(r))
    assert.equal(n, 0)
    t.mock.timers.tick(1)
    await new Promise((r) => setImmediate(r))
    assert.equal(n, 1, 'runOnStart=false 只抑制启动轮,不能禁掉定时任务')
    await h.stop()
  })

  test('stop 后不再 tick', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    let n = 0
    const h = startFinalizeJournalReconciler({
      intervalMs: 5_000,
      runOnStart: false,
      reconcileFn: async () => {
        n++
        return { committed: 0, aborted: 0, durableWaived: 0 }
      },
      gcFn: noGc,
      alertStuckFinalizingFn: async () => 0,
    })
    t.mock.timers.tick(5_000)
    await new Promise((r) => setImmediate(r))
    assert.equal(n, 1, '先确认定时任务确实在运行')
    await h.stop()
    t.mock.timers.tick(2 * 5_000)
    await new Promise((r) => setImmediate(r))
    assert.equal(n, 1, 'stop 后再跨两个完整周期不能触发')
  })

  test('reconcile 抛错走 onError,sweeper 不挂,GC 仍尝试', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const errs: unknown[] = []
    let attempts = 0
    let gcRan = 0
    const h = startFinalizeJournalReconciler({
      intervalMs: 60_000,
      reconcileFn: async () => {
        if (++attempts === 1) throw new Error('boom')
        return { committed: 0, aborted: 0, durableWaived: 0 }
      },
      gcFn: async () => {
        gcRan++
        return 0
      },
      alertStuckFinalizingFn: async () => 0,
      onError: (e) => errs.push(e),
    })
    await new Promise((r) => setImmediate(r))
    assert.equal(errs.length, 1)
    assert.equal((errs[0] as Error).message, 'boom')
    assert.equal(gcRan, 1, 'reconcile 失败不应阻断 GC')
    t.mock.timers.tick(60_000)
    await new Promise((r) => setImmediate(r))
    assert.equal(attempts, 2, '异常后下一轮仍须调度')
    assert.equal(errs.length, 1)
    await h.stop()
  })

  test('running 守卫:上一轮未结束时跳过重叠 tick', async () => {
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const h = startFinalizeJournalReconciler({
      intervalMs: 60_000,
      runOnStart: false,
      reconcileFn: async () => {
        calls++
        if (calls === 1) await gate // 阻塞,模拟 DB 卡
        return { committed: 0, aborted: 0, durableWaived: 0 }
      },
      gcFn: noGc,
      alertStuckFinalizingFn: async () => 0,
    })
    const p1 = h.runNow() // 进入 running,卡在 gate
    await new Promise((r) => setImmediate(r))
    assert.equal(calls, 1, '第一轮已经进入阻塞点')
    const r2 = await h.runNow() // running=true → 立即返回 0,不再调 reconcileFn
    assert.deepEqual(r2, { committed: 0, aborted: 0, durableWaived: 0, finalizingAlerted: 0, gc: 0 })
    assert.equal(calls, 1, '重叠 tick 不应二次调用 reconcileFn')
    release()
    await p1
    await h.runNow()
    assert.equal(calls, 2, '阻塞结束后恢复执行')
    await h.stop()
  })

  test('GC cadence:首轮即 GC,之后按 gcIntervalMs 节流', async () => {
    let t = 1_000_000_000_000 // 注入时钟
    const now = () => t
    let gcRuns = 0
    const h = startFinalizeJournalReconciler({
      intervalMs: 60_000,
      runOnStart: false,
      reconcileFn: async () => ({ committed: 0, aborted: 0, durableWaived: 0 }),
      gcFn: async () => {
        gcRuns++
        return 0
      },
      alertStuckFinalizingFn: async () => 0,
      gcIntervalMs: 3_600_000,
      now,
    })
    await h.runNow() // lastGcAt=0 → 首轮 GC
    assert.equal(gcRuns, 1)
    t += 1000 // 远不到 1h
    await h.runNow()
    assert.equal(gcRuns, 1, '未到 gcIntervalMs 不应再 GC')
    t += 3_600_000 // 满 1h
    await h.runNow()
    assert.equal(gcRuns, 2, '到 gcIntervalMs 应再 GC 一次')
    h.stop()
  })

  test('runNow 返回 {committed,aborted,durableWaived,gc}', async () => {
    const h = startFinalizeJournalReconciler({
      intervalMs: 60_000,
      runOnStart: false,
      reconcileFn: async () => ({ committed: 3, aborted: 4, durableWaived: 6 }),
      gcFn: async () => 5,
      alertStuckFinalizingFn: async () => 2,
      gcIntervalMs: 1, // 保证本次 GC 触发
      now: () => 10_000_000,
    })
    const out = await h.runNow()
    assert.deepEqual(out, {
      committed: 3,
      aborted: 4,
      durableWaived: 6,
      finalizingAlerted: 2,
      gc: 5,
    })
    h.stop()
  })
})

describe('resolveDurableFinalizingAlertAgeMs', () => {
  test('缺省/过小/非法 → 48h floor', () => {
    assert.equal(resolveDurableFinalizingAlertAgeMs(undefined), DEFAULT_DURABLE_FINALIZING_ALERT_AGE_MS)
    assert.equal(resolveDurableFinalizingAlertAgeMs(1_000), DEFAULT_DURABLE_FINALIZING_ALERT_AGE_MS)
    assert.equal(resolveDurableFinalizingAlertAgeMs('abc'), DEFAULT_DURABLE_FINALIZING_ALERT_AGE_MS)
    assert.equal(resolveDurableFinalizingAlertAgeMs(1e100), DEFAULT_DURABLE_FINALIZING_ALERT_AGE_MS)
  })
  test('合法 env 可延长,封到一年上限', () => {
    const threeDays = 3 * 24 * 3_600_000
    assert.equal(resolveDurableFinalizingAlertAgeMs(threeDays), threeDays)
    assert.equal(
      resolveDurableFinalizingAlertAgeMs(MAX_DURABLE_FINALIZING_ALERT_AGE_MS * 2),
      MAX_DURABLE_FINALIZING_ALERT_AGE_MS,
    )
  })
})

// G2 核心:老化 durable finalizing 行 → 发告警且**不改行状态**。用注入的 scan/enqueue
// 做纯逻辑断言(scan 只读、alertStuckDurableFinalizing 全程无 UPDATE → "行状态不变"
// 由结构保证);真 DB round-trip(行仍 state='finalizing' + outbox 落行)在 integ 测试。
describe('alertStuckDurableFinalizing — 老化告警 · 行状态不变', () => {
  const agingRow: StuckDurableFinalizingRow = {
    requestId: 'req-stuck-1',
    userId: '42',
    ageMs: 60 * 3_600_000, // 60h,超 48h 告警龄
  }

  test('命中老化行 → 恰一条告警,event=ops.daily_anomaly / dedupe 按行 id+天 / payload 判别', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 31, 23, 59, 59, 999) })
    const sent: AlertEventInput[] = []
    const scan = () => alertStuckDurableFinalizing(
      DEFAULT_DURABLE_FINALIZING_ALERT_AGE_MS,
      100,
      (e) => sent.push(e),
      async () => [agingRow],
    )
    assert.equal(await scan(), 1)
    assert.equal(sent.length, 1)
    const ev = sent[0]!
    assert.equal(ev.event_type, EVENTS.OPS_DAILY_ANOMALY)
    assert.equal(ev.severity, 'warning')
    // dedupe = 行 id + 天(YYYY-MM-DD),保证同一卡死行每天最多一条
    assert.equal(ev.dedupe_key, `${EVENTS.OPS_DAILY_ANOMALY}:finalize_stuck:req-stuck-1:2026-12-31`)
    assert.equal(ev.dedupe_all_statuses, true)
    // payload 判别字段:让运维/后续拆分能区分本源与 shell 日检
    assert.equal(ev.payload?.source, 'finalizeJournalReconciler')
    assert.equal(ev.payload?.kind, 'durable_finalizing_stuck')
    assert.equal(ev.payload?.request_id, 'req-stuck-1')
    assert.equal(ev.payload?.age_ms, agingRow.ageMs)
    t.mock.timers.tick(1)
    assert.equal(await scan(), 1)
    assert.equal(sent.length, 2)
    assert.equal(sent[1]?.dedupe_key, `${EVENTS.OPS_DAILY_ANOMALY}:finalize_stuck:req-stuck-1:2027-01-01`)
  })

  test('无命中行 → 不发告警,返回 0(不刷屏)', async () => {
    const sent: AlertEventInput[] = []
    const n = await alertStuckDurableFinalizing(
      DEFAULT_DURABLE_FINALIZING_ALERT_AGE_MS,
      100,
      (e) => sent.push(e),
      async () => [],
    )
    assert.equal(n, 0)
    assert.equal(sent.length, 0)
  })

  test('多行 → 每行一条告警,dedupe_key 互不相同', async () => {
    const sent: AlertEventInput[] = []
    const rows: StuckDurableFinalizingRow[] = [
      { requestId: 'a', userId: '1', ageMs: 50 * 3_600_000 },
      { requestId: 'b', userId: '2', ageMs: 72 * 3_600_000 },
    ]
    const n = await alertStuckDurableFinalizing(
      DEFAULT_DURABLE_FINALIZING_ALERT_AGE_MS,
      100,
      (e) => sent.push(e),
      async () => rows,
    )
    assert.equal(n, 2)
    assert.equal(new Set(sent.map((e) => e.dedupe_key)).size, 2)
  })
})

describe('gateway shutdown evidence', () => {
  test('journalHasGatewayExitMark 只认非空字符串', () => {
    assert.equal(journalHasGatewayExitMark(undefined), false)
    assert.equal(journalHasGatewayExitMark({}), false)
    assert.equal(journalHasGatewayExitMark({ [GATEWAY_EXITED_AT_CTX_KEY]: '' }), false)
    assert.equal(journalHasGatewayExitMark({ [GATEWAY_EXITED_AT_CTX_KEY]: '2026-08-16T10:00:00.000Z' }), true)
  })

  test('markGatewayShutdownEvidence 写 ctx 且不改 updated_at / state', async () => {
    let sql = ''
    let params: unknown[] = []
    const n = await markGatewayShutdownEvidence(
      { now: new Date('2026-08-16T10:23:58.000Z'), reason: 'process_shutdown' },
      async (q, p) => {
        sql = q
        params = p ?? []
        return { rows: [{ request_id: 'a' }, { request_id: 'b' }], rowCount: 2 }
      },
    )
    assert.equal(n, 2)
    assert.match(sql, /updated_at = updated_at/)
    assert.match(sql, /state IN \('inflight', 'finalizing'\)/)
    assert.equal(params[0], GATEWAY_EXITED_AT_CTX_KEY)
    assert.equal(params[1], '2026-08-16T10:23:58.000Z')
    assert.equal(params[3], 'process_shutdown')
  })
})

describe('clearGatewayShutdownEvidenceByDispatchIds', () => {
  test('空列表不发查询', async () => {
    let calls = 0
    const n = await clearGatewayShutdownEvidenceByDispatchIds([], async () => {
      calls++
      return { rows: [], rowCount: 0 }
    })
    assert.equal(n, 0)
    assert.equal(calls, 0)
  })

  test('按 dispatch_id 摘掉该 turn 下所有 journal 行的两个 key', async () => {
    let sql = ''
    let params: unknown[] = []
    const n = await clearGatewayShutdownEvidenceByDispatchIds(
      ['11111111-1111-1111-1111-111111111111', '11111111-1111-1111-1111-111111111111', ''],
      async (q, p) => {
        sql = q
        params = p ?? []
        return { rows: [{ request_id: 'call-1' }, { request_id: 'call-2' }], rowCount: 2 }
      },
    )
    assert.equal(n, 2)
    assert.match(sql, /dispatch_id = ANY\(\$1::uuid\[\]\)/)
    assert.match(sql, /ctx = ctx - \$2::text - \$3::text/)
    assert.ok(!sql.includes('request_id = ANY'), '不得按 billing/request_id 清,会漏掉调用级 journal')
    assert.deepEqual(params[0], ['11111111-1111-1111-1111-111111111111'])
    assert.equal(params[1], GATEWAY_EXITED_AT_CTX_KEY)
  })
})

describe('OCV5-897 B1: delegate_antigravity SLA waiver guard & 24h owner protection bound', () => {
  test('reconcileStaleJournals durableWaivedRes never waives delegate_antigravity journals with antigravity_relay_usage', () => {
    const srcPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../billing/finalizeJournalReconciler.ts',
    )
    const src = readFileSync(srcPath, 'utf8')
    const idx = src.indexOf('const durableWaivedRes = await query')
    assert.ok(idx > 0, 'durableWaivedRes query must exist')
    const snippet = src.slice(idx, idx + 1200)
    assert.match(snippet, /rfj\.ctx->>'source'\s*=\s*'delegate_antigravity'/)
    assert.match(snippet, /EXISTS\s*\(\s*SELECT 1 FROM antigravity_relay_usage aru/)
    assert.match(snippet, /aru\.request_id = rfj\.request_id AND aru\.user_id = rfj\.user_id/)
  })

  test('antigravityOwnerProtectedSql bounds delegate_antigravity journal protection to 24 hours', () => {
    const sql = antigravityOwnerProtectedSql('antigravity_turns')
    assert.match(sql, /j\.ctx->>'source'='delegate_antigravity'/)
    assert.match(sql, /j\.updated_at >= NOW\(\) - INTERVAL '24 hours'/)
  })
})

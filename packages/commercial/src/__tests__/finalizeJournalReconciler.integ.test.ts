/**
 * B1 真 PG 集成测试:reconcileStuckFinalizeJournal / gcFinalizeJournal 的 SQL 行为。
 *
 * 单元测试(finalizeJournalReconciler.test.ts)只覆盖 sweeper 包装层 + 阈值钳制;
 * 这里锁真 PG:三条 CAS UPDATE 的分类(usage/legacy/durable)、状态守卫(只动
 * inflight/finalizing、不碰终态)、aborted 字段、committed 回填 usage_id/ledger_id/
 * final_credits、GC 只删老终态行且尊重 LIMIT。
 *
 * 本地跑:TEST_DATABASE_URL=postgres://octest:octest@127.0.0.1:5432/openclaude_commercial_test \
 *        REQUIRE_TEST_DB=1 npx tsx --test finalizeJournalReconciler.integ.test.ts
 */

import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, test } from 'node:test'
import {
  DEFAULT_DURABLE_WAIVER_AGE_MS,
  gcFinalizeJournal,
  reconcileDrainedCodexJournal,
  reconcileStuckFinalizeJournal,
  scanStuckDurableFinalizing,
} from '../billing/finalizeJournalReconciler.js'
import {
  productFrictionEventKey,
  recordProductFrictionEvent,
} from '../productFriction/events.js'
import {
  DURABLE_CODEX_RECOVERY_VERSION,
  permanentCodexWaiverReason,
} from '../billing/codexFinalizer.js'
import {
  abortInflightJournal,
  claimInflightJournalForSettlement,
  finalizeInflightJournal,
} from '../billing/proxyBilling.js'
import { closePool, createPool, getPool, resetPool, setPoolOverride } from '../db/index.js'
import { REMOTE_NATIVE_BILLING_RECOVERY_VERSION } from '../billing/remoteNativeBillingIdentity.js'
import { runMigrations } from '../db/migrate.js'
import { query } from '../db/queries.js'

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://test:test@127.0.0.1:55432/openclaude_test'
const REQUIRE_TEST_DB = process.env.CI === 'true' || process.env.REQUIRE_TEST_DB === '1'
const THRESHOLD_MS = 1_800_000 // 30min
const STUCK_MS = 2_400_000 // 40min(> 阈值 → stuck)
const FRESH_MS = 60_000 // 1min(< 阈值 → 不动)
const DURABLE_EXPIRED_MS = 25 * 3_600_000 // 25h(> durable recovery SLA)
const GC_AGE_MS = 7 * 24 * 3_600_000 // 7d
const OLD_TERMINAL_MS = 8 * 24 * 3_600_000 // 8d(> GC age)

let pgAvailable = false

function assertTestDatabase(url: string): void {
  let dbName: string
  try {
    dbName = new URL(url).pathname.replace(/^\//, '')
  } catch {
    throw new Error(`invalid TEST_DATABASE_URL: ${url}`)
  }
  if (!dbName.endsWith('_test')) {
    throw new Error(`refusing to reset non-test database: ${dbName} (must end with _test)`)
  }
}

async function probe(): Promise<boolean> {
  const p = createPool({ connectionString: TEST_DB_URL, max: 2, connectionTimeoutMillis: 1500 })
  try {
    await p.query('SELECT 1')
    await p.end()
    return true
  } catch {
    try {
      await p.end()
    } catch {
      /* ignore */
    }
    return false
  }
}

before(async () => {
  pgAvailable = await probe()
  if (!pgAvailable) {
    if (REQUIRE_TEST_DB) throw new Error('Postgres test fixture required (REQUIRE_TEST_DB=1)')
    return
  }
  assertTestDatabase(TEST_DB_URL)
  await resetPool()
  setPoolOverride(createPool({ connectionString: TEST_DB_URL, max: 10 }))
  await query('DROP SCHEMA IF EXISTS public CASCADE')
  await query('CREATE SCHEMA public')
  await query('GRANT ALL ON SCHEMA public TO public')
  await runMigrations()
})

after(async () => {
  if (pgAvailable) {
    try {
      await closePool()
    } catch {
      /* ignore */
    }
  }
})

beforeEach(async () => {
  if (!pgAvailable) return
  await query(
    'TRUNCATE TABLE request_finalize_journal, usage_records, credit_ledger, users, turn_dispatches, client_sessions, client_session_turn_tapes, turn_tape_settlement_jobs, product_friction_events RESTART IDENTITY CASCADE',
  )
})

function skipIfNoPg(t: { skip: (reason: string) => void }): boolean {
  if (!pgAvailable) {
    t.skip('pg not running')
    return true
  }
  return false
}

async function createUser(email: string): Promise<bigint> {
  const r = await query<{ id: string }>(
    "INSERT INTO users(email, password_hash, credits, role) VALUES ($1, 'argon2$stub', 0, 'user') RETURNING id::text AS id",
    [email],
  )
  return BigInt(r.rows[0].id)
}

async function insertLedger(userId: bigint, delta: bigint): Promise<bigint> {
  const r = await query<{ id: string }>(
    "INSERT INTO credit_ledger(user_id, delta, balance_after, reason) VALUES ($1, $2, 0, 'chat') RETURNING id::text AS id",
    [userId.toString(), delta.toString()],
  )
  return BigInt(r.rows[0].id)
}

async function insertUsage(
  userId: bigint,
  requestId: string,
  opts: { status?: string; cost?: bigint; ledgerId?: bigint | null } = {},
): Promise<bigint> {
  const status = opts.status ?? 'success'
  const cost = opts.cost ?? 100n
  const r = await query<{ id: string }>(
    `INSERT INTO usage_records(user_id, mode, model, price_snapshot, cost_credits, request_id, status, ledger_id)
     VALUES ($1, 'chat', 'claude-x', '{}'::jsonb, $2, $3, $4, $5)
     RETURNING id::text AS id`,
    [userId.toString(), cost.toString(), requestId, status, opts.ledgerId?.toString() ?? null],
  )
  return BigInt(r.rows[0].id)
}

async function insertJournal(
  requestId: string,
  userId: bigint,
  opts: {
    state?: string
    ageMs?: number
    precheck?: bigint
    durable?: boolean
    settlementClaimId?: string
    gatewayExitedAt?: string
    dispatchId?: string
    remoteNative?: boolean
  } = {},
): Promise<void> {
  const state = opts.state ?? 'inflight'
  const ageMs = opts.ageMs ?? 0
  const precheck = opts.precheck ?? 200n
  await query(
    `INSERT INTO request_finalize_journal(request_id, user_id, ctx, precheck_credits, state, updated_at, dispatch_id)
     VALUES ($1, $2, $3::jsonb, $4, $5, NOW() - ($6::bigint * INTERVAL '1 millisecond'), $7)`,
    [
      requestId,
      userId.toString(),
      JSON.stringify({
        model: 'claude-x',
        ...(opts.durable ? { durableBillingRecovery: DURABLE_CODEX_RECOVERY_VERSION } : {}),
        ...(opts.remoteNative ? { remoteNativeBillingRecovery: REMOTE_NATIVE_BILLING_RECOVERY_VERSION } : {}),
        ...(opts.settlementClaimId ? { settlementClaimId: opts.settlementClaimId } : {}),
        ...(opts.gatewayExitedAt ? { gatewayExitedAt: opts.gatewayExitedAt } : {}),
      }),
      precheck.toString(),
      state,
      String(ageMs),
      opts.dispatchId ?? null,
    ],
  )
}

async function getJournal(
  requestId: string,
): Promise<{
  state: string
  final_credits: string | null
  usage_id: string | null
  ledger_id: string | null
  error_msg: string | null
  failure_code: string | null
  settlement_claim_id: string | null
} | null> {
  const r = await query<{
    state: string
    final_credits: string | null
    usage_id: string | null
    ledger_id: string | null
    error_msg: string | null
    failure_code: string | null
    settlement_claim_id: string | null
  }>(
    `SELECT state, final_credits::text AS final_credits, usage_id::text AS usage_id,
            ledger_id::text AS ledger_id, error_msg, failure_code,
            ctx->>'settlementClaimId' AS settlement_claim_id
       FROM request_finalize_journal WHERE request_id=$1`,
    [requestId],
  )
  return r.rows[0] ?? null
}

describe('reconcileStuckFinalizeJournal (integ)', () => {
  test('settlement claim 是单持有者 fence，loser 不能 abort/finalize winner', async (t) => {
    if (skipIfNoPg(t)) return
    const userId = await createUser('settlement-fence@t.co')
    await insertJournal('settlement-fence', userId)

    const pool = createPool({ connectionString: TEST_DB_URL, max: 8 })
    try {
      const claims = await Promise.all(
        Array.from({ length: 8 }, () =>
          claimInflightJournalForSettlement(pool, 'settlement-fence'),
        ),
      )
      const winner = claims.find((claim): claim is string => claim !== null)
      assert.ok(winner)
      assert.equal(claims.filter((claim) => claim !== null).length, 1)

      assert.equal(
        await abortInflightJournal(pool, 'settlement-fence', 'loser abort', 'BILLING_FAILED'),
        false,
        'unclaimed abort must not cross a finalizing owner fence',
      )
      await assert.rejects(
        finalizeInflightJournal(pool, {
          requestId: 'settlement-fence',
          finalCredits: 10n,
          ledgerId: null,
          usageId: 999n,
          settlementClaimId: '00000000-0000-4000-8000-000000000000',
        }),
        /settlement fence lost/,
      )
      assert.equal((await getJournal('settlement-fence'))?.state, 'finalizing')

      assert.equal(
        await abortInflightJournal(
          pool,
          'settlement-fence',
          'owner rollback',
          'BILLING_FAILED',
          winner,
        ),
        true,
      )
      assert.equal((await getJournal('settlement-fence'))?.state, 'aborted')

      const usageId = await insertUsage(userId, 'settlement-fence-commit', { cost: 10n })
      await insertJournal('settlement-fence-commit', userId)
      const commitOwner = await claimInflightJournalForSettlement(pool, 'settlement-fence-commit')
      assert.ok(commitOwner)
      await finalizeInflightJournal(pool, {
        requestId: 'settlement-fence-commit',
        finalCredits: 10n,
        ledgerId: null,
        usageId,
        settlementClaimId: commitOwner,
      })
      assert.equal((await getJournal('settlement-fence-commit'))?.state, 'committed')
      assert.equal(
        await abortInflightJournal(
          pool,
          'settlement-fence-commit',
          'late owner abort',
          'BILLING_FAILED',
          commitOwner,
        ),
        false,
      )
    } finally {
      await pool.end()
    }
  })

  test('stuck inflight + usage_records(success) → committed,回填 usage_id/ledger_id/final_credits', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('a@t.co')
    const ledgerId = await insertLedger(u, 100n)
    const usageId = await insertUsage(u, 'r1', { status: 'success', cost: 137n, ledgerId })
    await insertJournal('r1', u, { state: 'inflight', ageMs: STUCK_MS })
    const res = await reconcileStuckFinalizeJournal(THRESHOLD_MS)
    assert.equal(res.committed, 1)
    assert.equal(res.aborted, 0)
    assert.equal(res.durableWaived, 0)
    const j = await getJournal('r1')
    assert.equal(j?.state, 'committed')
    assert.equal(j?.final_credits, '137')
    assert.equal(j?.usage_id, usageId.toString())
    assert.equal(j?.ledger_id, ledgerId.toString())
  })

  test('committed 不按 status 过滤(billing_failed / error 也算结算存在)', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('b@t.co')
    await insertUsage(u, 'r-bf', { status: 'billing_failed', cost: 0n })
    await insertJournal('r-bf', u, { state: 'finalizing', ageMs: STUCK_MS })
    await insertUsage(u, 'r-err', { status: 'error', cost: 0n })
    await insertJournal('r-err', u, { state: 'inflight', ageMs: STUCK_MS })
    const res = await reconcileStuckFinalizeJournal(THRESHOLD_MS)
    assert.equal(res.committed, 2)
    assert.equal(res.aborted, 0)
    assert.equal(res.durableWaived, 0)
    assert.equal((await getJournal('r-bf'))?.state, 'committed')
    assert.equal((await getJournal('r-err'))?.state, 'committed')
  })

  test('stuck + 无 usage_records → aborted(reconciler_timeout, final_credits=0)', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('c@t.co')
    await insertJournal('r2', u, { state: 'inflight', ageMs: STUCK_MS })
    await insertJournal('r3', u, { state: 'finalizing', ageMs: STUCK_MS })
    const res = await reconcileStuckFinalizeJournal(THRESHOLD_MS)
    assert.equal(res.committed, 0)
    assert.equal(res.aborted, 2)
    assert.equal(res.durableWaived, 0)
    const j = await getJournal('r2')
    assert.equal(j?.state, 'aborted')
    assert.equal(j?.error_msg, 'reconciler_timeout')
    assert.equal(j?.final_credits, '0')
  })

  test('fresh inflight(未到阈值)→ 不动', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('d@t.co')
    await insertJournal('r4', u, { state: 'inflight', ageMs: FRESH_MS })
    const res = await reconcileStuckFinalizeJournal(THRESHOLD_MS)
    assert.equal(res.committed, 0)
    assert.equal(res.aborted, 0)
    assert.equal(res.durableWaived, 0)
    assert.equal((await getJournal('r4'))?.state, 'inflight')
  })

  test('durable Codex journal 在 24h evidence SLA 内不按 legacy 年龄 abort', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('durable@t.co')
    await insertJournal('r-durable', u, {
      state: 'inflight',
      ageMs: STUCK_MS,
      durable: true,
    })
    const res = await reconcileStuckFinalizeJournal(THRESHOLD_MS)
    assert.equal(res.aborted, 0)
    assert.equal(res.durableWaived, 0)
    assert.equal((await getJournal('r-durable'))?.state, 'inflight')
  })

  test('durable inflight 超过 24h 且无 usage → 永久免单并清 settlement claim', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('durable-expired@t.co')
    await insertJournal('r-durable-expired', u, {
      state: 'inflight',
      ageMs: DURABLE_EXPIRED_MS,
      durable: true,
      settlementClaimId: '00000000-0000-4000-8000-000000000001',
    })
    const res = await reconcileStuckFinalizeJournal(
      THRESHOLD_MS,
      DEFAULT_DURABLE_WAIVER_AGE_MS,
    )
    assert.deepEqual(res, { committed: 0, aborted: 0, durableWaived: 1 })
    const journal = await getJournal('r-durable-expired')
    assert.equal(journal?.state, 'aborted')
    assert.equal(
      journal?.error_msg,
      permanentCodexWaiverReason('durable_evidence_timeout'),
    )
    assert.equal(journal?.failure_code, 'INTERNAL_ERROR')
    assert.equal(journal?.final_credits, '0')
    assert.equal(journal?.settlement_claim_id, null)
  })

  test('durable finalizing 超过 24h 且无 usage → 不抢可能仍存活的 owner', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('durable-finalizing@t.co')
    await insertJournal('r-durable-finalizing', u, {
      state: 'finalizing',
      ageMs: DURABLE_EXPIRED_MS,
      durable: true,
      settlementClaimId: '00000000-0000-4000-8000-000000000002',
    })
    const res = await reconcileStuckFinalizeJournal(THRESHOLD_MS)
    assert.deepEqual(res, { committed: 0, aborted: 0, durableWaived: 0 })
    const journal = await getJournal('r-durable-finalizing')
    assert.equal(journal?.state, 'finalizing')
    assert.equal(journal?.settlement_claim_id, '00000000-0000-4000-8000-000000000002')
  })

  test('durable 超过 24h 但已有 usage → usage 真相优先修复 committed', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('durable-usage@t.co')
    const usageId = await insertUsage(u, 'r-durable-usage', { cost: 71n })
    await insertJournal('r-durable-usage', u, {
      state: 'inflight',
      ageMs: DURABLE_EXPIRED_MS,
      durable: true,
    })
    const res = await reconcileStuckFinalizeJournal(THRESHOLD_MS)
    assert.deepEqual(res, { committed: 1, aborted: 0, durableWaived: 0 })
    const journal = await getJournal('r-durable-usage')
    assert.equal(journal?.state, 'committed')
    assert.equal(journal?.usage_id, usageId.toString())
    assert.equal(journal?.final_credits, '71')
  })

  test('已终态行(committed/aborted)不被重复处理', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('e@t.co')
    await insertJournal('r5', u, { state: 'committed', ageMs: STUCK_MS })
    await insertJournal('r6', u, { state: 'aborted', ageMs: STUCK_MS })
    const res = await reconcileStuckFinalizeJournal(THRESHOLD_MS)
    assert.equal(res.committed, 0)
    assert.equal(res.aborted, 0)
    assert.equal(res.durableWaived, 0)
    assert.equal((await getJournal('r5'))?.state, 'committed')
    assert.equal((await getJournal('r6'))?.state, 'aborted')
  })
})

describe('reconcileStuckFinalizeJournal — carrier-death fast path', () => {
  test('fresh inflight + usage + gatewayExitedAt → 立即 committed(不必等 30min)', async (t) => {
    if (skipIfNoPg(t)) return
    const userId = await createUser('fast-commit@t.co')
    const requestId = 'fast-commit-1'
    const ledgerId = await insertLedger(userId, -100n)
    await insertUsage(userId, requestId, { ledgerId })
    await insertJournal(requestId, userId, {
      ageMs: FRESH_MS,
      gatewayExitedAt: '2026-08-16T10:23:58.000Z',
    })
    const res = await reconcileStuckFinalizeJournal(THRESHOLD_MS)
    assert.equal(res.committed, 1)
    assert.equal(res.aborted, 0)
    const row = await getJournal(requestId)
    assert.equal(row?.state, 'committed')
  })

  test('fresh inflight + 无 usage + gatewayExitedAt + 无 accepted dispatch → aborted', async (t) => {
    if (skipIfNoPg(t)) return
    const userId = await createUser('fast-abort@t.co')
    const requestId = 'fast-abort-1'
    await insertJournal(requestId, userId, {
      ageMs: FRESH_MS,
      gatewayExitedAt: '2026-08-16T10:23:58.000Z',
    })
    const res = await reconcileStuckFinalizeJournal(THRESHOLD_MS)
    assert.equal(res.aborted, 1)
    assert.equal(res.committed, 0)
    const row = await getJournal(requestId)
    assert.equal(row?.state, 'aborted')
  })

  test('fresh inflight + gatewayExitedAt + accepted dispatch → 不动(引擎可能仍活)', async (t) => {
    if (skipIfNoPg(t)) return
    const userId = await createUser('fast-keep-accepted@t.co')
    const requestId = 'fast-keep-1'
    const dispatchId = '11111111-1111-1111-1111-111111111111'
    await query(
      `INSERT INTO turn_dispatches(
         dispatch_id, user_id, session_id, client_message_id, agent_id,
         request_hash, billing_request_id, status, admitted_at, accepted_at)
       VALUES ($1, $2, 'sess-keep', 'cm-keep', 'main',
         'hash-keep', 'br-keep', 'accepted', NOW(), NOW())`,
      [dispatchId, userId.toString()],
    )
    await insertJournal(requestId, userId, {
      ageMs: FRESH_MS,
      gatewayExitedAt: '2026-08-16T10:23:58.000Z',
      dispatchId,
    })
    const res = await reconcileStuckFinalizeJournal(THRESHOLD_MS)
    assert.equal(res.aborted, 0)
    assert.equal(res.committed, 0)
    const row = await getJournal(requestId)
    assert.equal(row?.state, 'inflight')
  })
})

describe('gcFinalizeJournal (integ)', () => {
  test('删老终态行,保留 fresh 终态 + 任何 inflight,尊重 LIMIT', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('f@t.co')
    // 3 个老 committed/aborted(应被删,但 LIMIT=2 一批只删 2)
    await insertJournal('g1', u, { state: 'committed', ageMs: OLD_TERMINAL_MS })
    await insertJournal('g2', u, { state: 'aborted', ageMs: OLD_TERMINAL_MS })
    await insertJournal('g3', u, { state: 'committed', ageMs: OLD_TERMINAL_MS })
    // fresh 终态(应保留)
    await insertJournal('g4', u, { state: 'committed', ageMs: FRESH_MS })
    // 老 inflight(GC 绝不删非终态)
    await insertJournal('g5', u, { state: 'inflight', ageMs: OLD_TERMINAL_MS })

    const del1 = await gcFinalizeJournal(GC_AGE_MS, 2)
    assert.equal(del1, 2, 'LIMIT=2 一批删 2')
    const del2 = await gcFinalizeJournal(GC_AGE_MS, 10)
    assert.equal(del2, 1, '剩下 1 个老终态行被删')
    const del3 = await gcFinalizeJournal(GC_AGE_MS, 10)
    assert.equal(del3, 0, '没有更多老终态行')

    // fresh 终态 + 老 inflight 仍在
    assert.equal((await getJournal('g4'))?.state, 'committed')
    assert.equal((await getJournal('g5'))?.state, 'inflight')
  })

  test('durable Codex terminal decision is not TTL-GC\'d', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('durable-gc@t.co')
    await insertJournal('g-durable', u, {
      state: 'committed',
      ageMs: OLD_TERMINAL_MS,
      durable: true,
    })
    assert.equal(await gcFinalizeJournal(GC_AGE_MS, 10), 0)
    assert.equal((await getJournal('g-durable'))?.state, 'committed')
  })
})

// G2:三条 CAS 都不覆盖的死角 —— durable finalizing 无 usage 老化行,只读扫描检出、
// **绝不改状态**(告警交人工裁定,状态原样)。这里锁真 SQL 谓词与"行状态不变"。
describe('remote native journal isolation (integ)', () => {
  test('generic abort cannot cancel inflight or owned finalizing native effects', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('native-abort-guard@t.co')
    await insertJournal('native-inflight', u, { remoteNative: true })
    await insertJournal('native-finalizing', u, { remoteNative: true,
      state: 'finalizing', settlementClaimId: 'native-claim' })
    assert.equal(await abortInflightJournal(getPool(), 'native-inflight', 'synthetic stop'), false)
    assert.equal(await abortInflightJournal(getPool(), 'native-finalizing', 'synthetic failure',
      'INTERNAL_ERROR', 'native-claim'), false)
    assert.equal((await getJournal('native-inflight'))?.state, 'inflight')
    assert.equal((await getJournal('native-finalizing'))?.state, 'finalizing')
  })

  test('legacy reconcile cannot commit or time-waive native rows, including overlapping markers', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('native-reconcile-guard@t.co')
    await insertJournal('native-unknown', u, { remoteNative: true, ageMs: DURABLE_EXPIRED_MS,
      gatewayExitedAt: new Date().toISOString() })
    await insertJournal('native-has-usage', u, { remoteNative: true, ageMs: DURABLE_EXPIRED_MS })
    await insertUsage(u, 'native-has-usage', { cost: 9n })
    await insertJournal('native-overlap', u, { remoteNative: true, durable: true,
      ageMs: DURABLE_EXPIRED_MS })
    const r = await reconcileStuckFinalizeJournal(THRESHOLD_MS)
    assert.deepEqual(r, { committed: 0, aborted: 0, durableWaived: 0 })
    for (const id of ['native-unknown', 'native-has-usage', 'native-overlap']) {
      assert.equal((await getJournal(id))?.state, 'inflight')
    }
  })

  test('generic GC retains native receipt/decision evidence in every partition', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('native-gc-guard@t.co')
    const ageMs = 100 * 24 * 3_600_000
    for (const [id, state, durable] of [
      ['native-committed', 'committed', false],
      ['native-aborted', 'aborted', false],
      ['native-durable-committed', 'committed', true],
      ['native-durable-aborted', 'aborted', true],
    ] as const) {
      await insertJournal(id, u, { state, durable, ageMs, remoteNative: true })
      if (state === 'committed') await insertUsage(u, id, { cost: 1n })
    }
    assert.equal(await gcFinalizeJournal(GC_AGE_MS, 100), 0)
    for (const id of ['native-committed', 'native-aborted', 'native-durable-committed', 'native-durable-aborted']) {
      assert.ok(await getJournal(id))
    }
  })
})

describe('scanStuckDurableFinalizing (integ)', () => {
  const ALERT_AGE_MS = 48 * 3_600_000 // 48h 告警龄
  const AGED_MS = 60 * 3_600_000 // 60h(> 告警龄)
  const YOUNG_MS = 30 * 3_600_000 // 30h(< 告警龄)

  test('durable finalizing 老化且无 usage → 检出且行状态原样 finalizing', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('scan-hit@t.co')
    await insertJournal('scan-hit', u, { state: 'finalizing', ageMs: AGED_MS, durable: true })
    const rows = await scanStuckDurableFinalizing(ALERT_AGE_MS, 100)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.requestId, 'scan-hit')
    assert.equal(rows[0]!.userId, u.toString())
    assert.ok(rows[0]!.ageMs >= AGED_MS - 60_000, 'ageMs 约等于注入龄')
    // 扫描是只读的 —— 行状态必须原样(不自动终态)
    assert.equal((await getJournal('scan-hit'))?.state, 'finalizing')
  })

  test('未达告警龄 / 有 usage / 非 durable / inflight 四类均不检出', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('scan-miss@t.co')
    // 1) 未达 48h
    await insertJournal('young', u, { state: 'finalizing', ageMs: YOUNG_MS, durable: true })
    // 2) 已有 usage 证据(有真相 → 归 committed CAS,不该告警)
    await insertUsage(u, 'has-usage', { cost: 1n })
    await insertJournal('has-usage', u, { state: 'finalizing', ageMs: AGED_MS, durable: true })
    // 3) 非 durable(老化 non-durable finalizing 由 aborted CAS 处置,不归本扫描)
    await insertJournal('legacy', u, { state: 'finalizing', ageMs: AGED_MS, durable: false })
    // 4) durable inflight(归 durableWaived CAS,不是 finalizing)
    await insertJournal('inflight', u, { state: 'inflight', ageMs: AGED_MS, durable: true })
    const rows = await scanStuckDurableFinalizing(ALERT_AGE_MS, 100)
    assert.equal(rows.length, 0)
  })

  test('LIMIT 生效:多行只取前 N', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('scan-limit@t.co')
    await insertJournal('s1', u, { state: 'finalizing', ageMs: AGED_MS, durable: true })
    await insertJournal('s2', u, { state: 'finalizing', ageMs: AGED_MS + 1000, durable: true })
    await insertJournal('s3', u, { state: 'finalizing', ageMs: AGED_MS + 2000, durable: true })
    const rows = await scanStuckDurableFinalizing(ALERT_AGE_MS, 2)
    assert.equal(rows.length, 2)
  })
})

describe('OCV5-926: terminal no-billing durable Codex journal reconciliation (integ)', () => {
  async function insertSessionAndTape(opts: {
    userId: bigint
    sessionId: string
    dispatchId: string
    tapeId: string
    turnKey: string
    status?: 'completed' | 'interrupted' | 'crashed'
    finalized?: boolean
    engineBillings?: unknown[]
    usage?: Record<string, unknown> | null
    attemptNo?: number
  }): Promise<void> {
    const nowMs = Date.now()
    const userKey = `c:${opts.userId.toString()}`
    await query(
      `INSERT INTO client_sessions(id, user_id, created_at, last_at, updated_at)
       VALUES ($1, $2, $3, $3, $3)
       ON CONFLICT (id) DO NOTHING`,
      [opts.sessionId, userKey, String(nowMs)],
    )
    await query(
      `INSERT INTO client_session_turn_tapes(
         session_id, user_id, tape_id, agent_id, turn_index, status, turn_key,
         tape_sha256, total_bytes, part_count, created_at, finalized_at,
         engine_billings, usage, dispatch_id, attempt_no)
       VALUES ($1, $2, $3, 'main', 1, $4, $5, $6, 128, 1, $7, $8, $9::jsonb, $10::jsonb, $11::uuid, $12)`,
      [
        opts.sessionId,
        userKey,
        opts.tapeId,
        opts.status ?? 'interrupted',
        opts.turnKey,
        'a'.repeat(64),
        String(nowMs),
        opts.finalized === false ? null : String(nowMs),
        JSON.stringify(opts.engineBillings ?? []),
        opts.usage === undefined
          ? JSON.stringify({
              turn: 1,
              model: 'gpt-6-luna',
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
            })
          : opts.usage === null
            ? null
            : JSON.stringify(opts.usage),
        opts.dispatchId,
        opts.attemptNo ?? 1,
      ],
    )
  }

  async function insertDispatch(opts: {
    dispatchId: string
    userId: bigint
    sessionId: string
    clientMessageId: string
    requestId: string
    status: 'admitted' | 'accepted' | 'rejecting' | 'terminal'
    outcome?: 'completed' | 'interrupted' | 'crashed' | 'executed_error' | 'not_accepted' | null
    failureCode?: string | null
    terminalAgeMs?: number
  }): Promise<void> {
    await query(
      `INSERT INTO turn_dispatches(
         dispatch_id, user_id, session_id, client_message_id, agent_id, model,
         request_hash, billing_request_id, attempt_no, status, outcome, failure_code,
         admitted_at, accepted_at, terminal_at)
       VALUES (
         $1::uuid, $2, $3, $4, 'main', 'gpt-6-luna',
         $5, $6, 1, $7, $8, $9,
         NOW() - INTERVAL '2 minutes',
         NOW() - INTERVAL '2 minutes',
         CASE WHEN $7 = 'terminal'
              THEN NOW() - ($10::bigint * INTERVAL '1 millisecond')
              ELSE NULL END
       )`,
      [
        opts.dispatchId,
        opts.userId.toString(),
        opts.sessionId,
        opts.clientMessageId,
        'b'.repeat(64),
        opts.requestId,
        opts.status,
        opts.outcome ?? null,
        opts.failureCode ?? null,
        String(opts.terminalAgeMs ?? 120_000),
      ],
    )
  }

  test('Link A (reconcileDrainedCodexJournal): USER_CANCELLED + finalized empty-billing tape → atomic aborted(USER_CANCELLED, 0)', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('ocv5-926-drain-abort@t.co')
    const reqId = '11111111111111111111111111111111'
    const dispatchId = '10000000-0000-4000-8000-000000000001'
    await insertDispatch({
      dispatchId,
      userId: u,
      sessionId: 'sess-cancel-1',
      clientMessageId: 'cm-cancel-1',
      requestId: reqId,
      status: 'terminal',
      outcome: 'interrupted',
      failureCode: 'USER_CANCELLED',
      terminalAgeMs: 5_000,
    })
    await insertSessionAndTape({
      userId: u,
      sessionId: 'sess-cancel-1',
      dispatchId,
      tapeId: 'tape-cancel-1',
      turnKey: '1'.repeat(64),
    })
    await insertJournal(reqId, u, { state: 'inflight', ageMs: 6_000, durable: true, dispatchId })

    const outcome = await reconcileDrainedCodexJournal(getPool(), {
      requestId: reqId,
      userId: u,
      dispatchId,
      attemptNo: 1,
    })
    assert.deepEqual(outcome, { kind: 'aborted', failureCode: 'USER_CANCELLED' })
    const j = await getJournal(reqId)
    assert.equal(j?.state, 'aborted')
    assert.equal(j?.failure_code, 'USER_CANCELLED')
    assert.equal(j?.final_credits, '0')
    assert.equal(j?.error_msg, permanentCodexWaiverReason('user_cancelled_ws_detached'))
  })

  test('Link A CAS guards: never aborts when usage/committed/finalizing/engine_billings/nonzero-tokens/settlement-job/running/remoteNative', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('ocv5-926-guards@t.co')

    // 1) Has usage_records → already_committed, journal NOT aborted
    const reqUsage = '21111111111111111111111111111111'
    const dispUsage = '20000000-0000-4000-8000-000000000001'
    await insertDispatch({
      dispatchId: dispUsage, userId: u, sessionId: 's-g1', clientMessageId: 'cm-g1',
      requestId: reqUsage, status: 'terminal', outcome: 'interrupted', failureCode: 'USER_CANCELLED',
    })
    await insertSessionAndTape({
      userId: u, sessionId: 's-g1', dispatchId: dispUsage, tapeId: 't-g1', turnKey: '2'.repeat(64),
    })
    await insertUsage(u, reqUsage, { cost: 15n })
    await insertJournal(reqUsage, u, { state: 'inflight', durable: true, dispatchId: dispUsage })
    assert.deepEqual(
      await reconcileDrainedCodexJournal(getPool(), { requestId: reqUsage, userId: u, dispatchId: dispUsage }),
      { kind: 'already_committed' },
    )
    assert.equal((await getJournal(reqUsage))?.state, 'inflight')

    // 2) Already committed → already_committed
    const reqComm = '22222222222222222222222222222222'
    const dispComm = '20000000-0000-4000-8000-000000000002'
    await insertJournal(reqComm, u, { state: 'committed', durable: true, dispatchId: dispComm })
    assert.deepEqual(
      await reconcileDrainedCodexJournal(getPool(), { requestId: reqComm, userId: u, dispatchId: dispComm }),
      { kind: 'already_committed' },
    )
    assert.equal((await getJournal(reqComm))?.state, 'committed')

    // 3) Finalizing → still_inflight (never cross settlement fence)
    const reqFin = '23333333333333333333333333333333'
    const dispFin = '20000000-0000-4000-8000-000000000003'
    await insertDispatch({
      dispatchId: dispFin, userId: u, sessionId: 's-g3', clientMessageId: 'cm-g3',
      requestId: reqFin, status: 'terminal', outcome: 'interrupted', failureCode: 'USER_CANCELLED',
    })
    await insertSessionAndTape({
      userId: u, sessionId: 's-g3', dispatchId: dispFin, tapeId: 't-g3', turnKey: '3'.repeat(64),
    })
    await insertJournal(reqFin, u, {
      state: 'finalizing', durable: true, dispatchId: dispFin, settlementClaimId: 'claim-1',
    })
    assert.deepEqual(
      await reconcileDrainedCodexJournal(getPool(), { requestId: reqFin, userId: u, dispatchId: dispFin }),
      { kind: 'still_inflight' },
    )
    assert.equal((await getJournal(reqFin))?.state, 'finalizing')

    // 4) Non-empty engine_billings → still_inflight
    const reqEb = '24444444444444444444444444444444'
    const dispEb = '20000000-0000-4000-8000-000000000004'
    await insertDispatch({
      dispatchId: dispEb, userId: u, sessionId: 's-g4', clientMessageId: 'cm-g4',
      requestId: reqEb, status: 'terminal', outcome: 'interrupted', failureCode: 'USER_CANCELLED',
    })
    await insertSessionAndTape({
      userId: u, sessionId: 's-g4', dispatchId: dispEb, tapeId: 't-g4', turnKey: '4'.repeat(64),
      engineBillings: [{ requestId: reqEb, status: 'error' }],
    })
    await insertJournal(reqEb, u, { state: 'inflight', durable: true, dispatchId: dispEb })
    assert.deepEqual(
      await reconcileDrainedCodexJournal(getPool(), { requestId: reqEb, userId: u, dispatchId: dispEb }),
      { kind: 'still_inflight' },
    )
    assert.equal((await getJournal(reqEb))?.state, 'inflight')

    // 5) Non-zero token usage on tape even with empty engine_billings → still_inflight
    const reqTok = '25555555555555555555555555555555'
    const dispTok = '20000000-0000-4000-8000-000000000005'
    await insertDispatch({
      dispatchId: dispTok, userId: u, sessionId: 's-g5', clientMessageId: 'cm-g5',
      requestId: reqTok, status: 'terminal', outcome: 'interrupted', failureCode: 'USER_CANCELLED',
    })
    await insertSessionAndTape({
      userId: u, sessionId: 's-g5', dispatchId: dispTok, tapeId: 't-g5', turnKey: '5'.repeat(64),
      usage: { inputTokens: 120, outputTokens: 42, cacheReadTokens: 0, cacheCreationTokens: 0 },
    })
    await insertJournal(reqTok, u, { state: 'inflight', durable: true, dispatchId: dispTok })
    assert.deepEqual(
      await reconcileDrainedCodexJournal(getPool(), { requestId: reqTok, userId: u, dispatchId: dispTok }),
      { kind: 'still_inflight' },
    )
    assert.equal((await getJournal(reqTok))?.state, 'inflight')

    // 6) Active turn_tape_settlement_jobs row → still_inflight
    const reqJob = '26666666666666666666666666666666'
    const dispJob = '20000000-0000-4000-8000-000000000006'
    await insertDispatch({
      dispatchId: dispJob, userId: u, sessionId: 's-g6', clientMessageId: 'cm-g6',
      requestId: reqJob, status: 'terminal', outcome: 'interrupted', failureCode: 'USER_CANCELLED',
    })
    await insertSessionAndTape({
      userId: u, sessionId: 's-g6', dispatchId: dispJob, tapeId: 't-g6', turnKey: '6'.repeat(64),
    })
    await query(
      `INSERT INTO turn_tape_settlement_jobs(session_id, user_id, tape_id, dispatch_id, kind, request_id)
       VALUES ('s-g6', $1, 't-g6', $2::uuid, 'billing', $3)`,
      [`c:${u.toString()}`, dispJob, reqJob],
    )
    await insertJournal(reqJob, u, { state: 'inflight', durable: true, dispatchId: dispJob })
    assert.deepEqual(
      await reconcileDrainedCodexJournal(getPool(), { requestId: reqJob, userId: u, dispatchId: dispJob }),
      { kind: 'still_inflight' },
    )
    assert.equal((await getJournal(reqJob))?.state, 'inflight')

    // 7) Running turn (accepted, not terminal) → still_inflight
    const reqRun = '27777777777777777777777777777777'
    const dispRun = '20000000-0000-4000-8000-000000000007'
    await insertDispatch({
      dispatchId: dispRun, userId: u, sessionId: 's-g7', clientMessageId: 'cm-g7',
      requestId: reqRun, status: 'accepted',
    })
    await insertJournal(reqRun, u, { state: 'inflight', durable: true, dispatchId: dispRun })
    assert.deepEqual(
      await reconcileDrainedCodexJournal(getPool(), { requestId: reqRun, userId: u, dispatchId: dispRun }),
      { kind: 'still_inflight' },
    )
    assert.equal((await getJournal(reqRun))?.state, 'inflight')
  })

  test('selfhost: a fenced manual handoff is not missing evidence at 24h; authoritative usage still wins', async (t) => {
    if (!pgAvailable) return t.skip('requires postgres')
    const u = await createUser('fenced-manual@t.co')
    const dispatchId = '40000000-0000-4000-8000-000000000001'
    const requestId = '7'.repeat(32)
    await insertDispatch({
      dispatchId, userId: u, sessionId: 's-held', clientMessageId: 'm-held',
      requestId, status: 'terminal', outcome: 'interrupted',
    })
    await query(
      `UPDATE turn_dispatches SET status='manual_reconcile',
         conflict_reason='late_tape_after_fence', producer_fenced_at=terminal_at
       WHERE dispatch_id=$1`, [dispatchId],
    )
    await insertJournal(requestId, u, { dispatchId, ageMs: DURABLE_EXPIRED_MS, durable: true })
    await insertJournal('expired-no-evidence', u, { ageMs: DURABLE_EXPIRED_MS, durable: true })
    const sweep = () => reconcileStuckFinalizeJournal(THRESHOLD_MS, undefined, undefined, true)
    assert.equal((await sweep()).durableWaived, 1)
    assert.equal((await getJournal('expired-no-evidence'))?.state, 'aborted')
    assert.equal((await getJournal(requestId))?.state, 'inflight')
    const usageId = await insertUsage(u, requestId)
    assert.equal((await sweep()).committed, 1)
    assert.equal((await getJournal(requestId))?.usage_id, usageId.toString())
  })

  test('Link B (reconcileStuckFinalizeJournal): sweeps missed cancelled/crashed zero-billing inflight rows, transitions friction to abandoned, and spares active long-running turns', async (t) => {
    if (skipIfNoPg(t)) return
    const u = await createUser('ocv5-926-reconciler@t.co')

    // 1) Stale USER_CANCELLED row that missed expireDrain (e.g. process restart) + failed billing_recovery friction event
    const reqCancel = '31111111111111111111111111111111'
    const dispCancel = '30000000-0000-4000-8000-000000000001'
    await insertDispatch({
      dispatchId: dispCancel, userId: u, sessionId: 's-r1', clientMessageId: 'cm-r1',
      requestId: reqCancel, status: 'terminal', outcome: 'interrupted', failureCode: 'USER_CANCELLED',
      terminalAgeMs: 120_000,
    })
    await insertSessionAndTape({
      userId: u, sessionId: 's-r1', dispatchId: dispCancel, tapeId: 't-r1', turnKey: '7'.repeat(64),
    })
    await insertJournal(reqCancel, u, { state: 'inflight', ageMs: 120_000, durable: true, dispatchId: dispCancel })
    await recordProductFrictionEvent({
      correlation: reqCancel,
      userId: u,
      surface: 'ws',
      stage: 'billing_recovery',
      code: 'USER_WS_DETACHED',
      outcome: 'failed',
      model: 'gpt-6-luna',
    })

    // 2) Runner crashed before start (terminalAgeMs = 120s)
    const reqCrash = '32222222222222222222222222222222'
    const dispCrash = '30000000-0000-4000-8000-000000000002'
    await insertDispatch({
      dispatchId: dispCrash, userId: u, sessionId: 's-r2', clientMessageId: 'cm-r2',
      requestId: reqCrash, status: 'terminal', outcome: 'crashed', failureCode: 'RUNNER_CRASHED',
      terminalAgeMs: 120_000,
    })
    await insertSessionAndTape({
      userId: u, sessionId: 's-r2', dispatchId: dispCrash, tapeId: 't-r2', turnKey: '8'.repeat(64),
      status: 'crashed',
    })
    await insertJournal(reqCrash, u, { state: 'inflight', ageMs: 120_000, durable: true, dispatchId: dispCrash })

    // 3) Active long-running turn (accepted, heartbeated fresh updated_at + another aged 40min) → MUST NOT be harmed!
    const reqActiveFresh = '33333333333333333333333333333333'
    const dispActiveFresh = '30000000-0000-4000-8000-000000000003'
    await insertDispatch({
      dispatchId: dispActiveFresh, userId: u, sessionId: 's-r3', clientMessageId: 'cm-r3',
      requestId: reqActiveFresh, status: 'accepted',
    })
    await insertJournal(reqActiveFresh, u, { state: 'inflight', ageMs: 5_000, durable: true, dispatchId: dispActiveFresh })

    const reqActiveLong = '34444444444444444444444444444444'
    const dispActiveLong = '30000000-0000-4000-8000-000000000004'
    await insertDispatch({
      dispatchId: dispActiveLong, userId: u, sessionId: 's-r4', clientMessageId: 'cm-r4',
      requestId: reqActiveLong, status: 'accepted',
    })
    await insertJournal(reqActiveLong, u, { state: 'inflight', ageMs: STUCK_MS, durable: true, dispatchId: dispActiveLong })

    // 4) Terminal cancelled turn still inside 30s grace (terminalAgeMs = 5s) → NOT waived yet
    const reqGrace = '35555555555555555555555555555555'
    const dispGrace = '30000000-0000-4000-8000-000000000005'
    await insertDispatch({
      dispatchId: dispGrace, userId: u, sessionId: 's-r5', clientMessageId: 'cm-r5',
      requestId: reqGrace, status: 'terminal', outcome: 'interrupted', failureCode: 'USER_CANCELLED',
      terminalAgeMs: 5_000,
    })
    await insertSessionAndTape({
      userId: u, sessionId: 's-r5', dispatchId: dispGrace, tapeId: 't-r5', turnKey: '9'.repeat(64),
    })
    await insertJournal(reqGrace, u, { state: 'inflight', ageMs: 6_000, durable: true, dispatchId: dispGrace })

    // 5) Terminal cancelled turn WITH usage_records (terminalAgeMs = 120s) → repaired to committed, NEVER aborted
    const reqBilled = '36666666666666666666666666666666'
    const dispBilled = '30000000-0000-4000-8000-000000000006'
    await insertDispatch({
      dispatchId: dispBilled, userId: u, sessionId: 's-r6', clientMessageId: 'cm-r6',
      requestId: reqBilled, status: 'terminal', outcome: 'interrupted', failureCode: 'USER_CANCELLED',
      terminalAgeMs: 120_000,
    })
    await insertSessionAndTape({
      userId: u, sessionId: 's-r6', dispatchId: dispBilled, tapeId: 't-r6', turnKey: 'a'.repeat(64),
    })
    const usageId = await insertUsage(u, reqBilled, { cost: 25n })
    await insertJournal(reqBilled, u, { state: 'inflight', ageMs: 120_000, durable: true, dispatchId: dispBilled })

    const res = await reconcileStuckFinalizeJournal(THRESHOLD_MS)
    assert.deepEqual(res, { committed: 1, aborted: 0, durableWaived: 2 })

    const jCancel = await getJournal(reqCancel)
    assert.equal(jCancel?.state, 'aborted')
    assert.equal(jCancel?.failure_code, 'USER_CANCELLED')
    assert.equal(jCancel?.final_credits, '0')
    assert.equal(jCancel?.error_msg, permanentCodexWaiverReason('terminal_dispatch_user_cancelled_no_billing'))

    const jCrash = await getJournal(reqCrash)
    assert.equal(jCrash?.state, 'aborted')
    assert.equal(jCrash?.failure_code, 'INTERNAL_ERROR')
    assert.equal(jCrash?.final_credits, '0')
    assert.equal(jCrash?.error_msg, permanentCodexWaiverReason('terminal_dispatch_no_billing'))

    assert.equal((await getJournal(reqActiveFresh))?.state, 'inflight')
    assert.equal((await getJournal(reqActiveLong))?.state, 'inflight')
    assert.equal((await getJournal(reqGrace))?.state, 'inflight')

    const jBilled = await getJournal(reqBilled)
    assert.equal(jBilled?.state, 'committed')
    assert.equal(jBilled?.usage_id, usageId.toString())
    assert.equal(jBilled?.final_credits, '25')

    // Observe the committed transition, not the speed of the asynchronous writer.
    const frictionKey = productFrictionEventKey({
      correlation: reqCancel,
      surface: 'ws',
      stage: 'billing_recovery',
    })
    const readFriction = () => query<{ outcome: string }>(
      'SELECT outcome FROM product_friction_events WHERE event_key = $1',
      [frictionKey],
    )
    const deadline = Date.now() + 2_000
    let fr = await readFriction()
    while (fr.rows[0]?.outcome !== 'abandoned' && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 20))
      fr = await readFriction()
    }
    assert.equal(fr.rows[0]?.outcome, 'abandoned')
  })
})

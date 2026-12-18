/**
 * codexLazyMigrate.test.ts — v1.0.120 feat/codex-disable-rebind 单测。
 *
 * 覆盖:
 *   1. acquireAndPickInTx —— 8 个 outcome:
 *      vanished / state_inactive / user_mismatch / no_bound_account /
 *      target_changed / already_active / pool_empty / rebound
 *   2. fetchSnapshotAndWriteContainerAuth —— host 路由(本地 / 远端 / 缺
 *      writeRemote 抛错)+ snapshot 缺失抛错 + Buffer 清零。
 *
 * Mock 策略:用一个支持"按顺序消费"的 query stub 喂 PoolClient,绕开真 PG。
 */

import * as assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type { PoolClient } from 'pg'

import {
  type WriteAuthDeps,
  acquireAndPickInTx,
  commitCodexRebindInTx,
  fetchSnapshotAndWriteContainerAuth,
} from '../account-pool/codexLazyMigrate.js'
import { pickCodexAccountForBindingInTx } from '../account-pool/scheduler.js'

const SELF_HOST = '11111111-1111-1111-1111-111111111111'
const REMOTE_HOST = '22222222-2222-2222-2222-222222222222'
const CONTAINER_ID = 7
const USER_ID = 42n

interface ScriptedResponse {
  rows: Array<Record<string, unknown>>
  rowCount?: number
}

function makeClient(scripts: ScriptedResponse[]): PoolClient {
  let idx = 0
  const query = async (..._args: unknown[]): Promise<ScriptedResponse> => {
    const s = scripts[idx]
    if (!s) {
      throw new Error(`fake client: unexpected query #${idx + 1}`)
    }
    idx += 1
    return s
  }
  return { query } as unknown as PoolClient
}

// ─── acquireAndPickInTx ─────────────────────────────────────────────────────

describe('acquireAndPickInTx', () => {
  test('vanished — container row not found', async () => {
    const client = makeClient([{ rows: [] }])
    const out = await acquireAndPickInTx(client, CONTAINER_ID, USER_ID)
    assert.deepEqual(out, { kind: 'vanished' })
  })

  test('state_inactive — ac.state != active', async () => {
    const client = makeClient([
      {
        rows: [
          {
            account_id: '100',
            account_status: 'active',
            state: 'error',
            user_id: '42',
            host_uuid: SELF_HOST,
          },
        ],
      },
    ])
    const out = await acquireAndPickInTx(client, CONTAINER_ID, USER_ID)
    assert.deepEqual(out, { kind: 'state_inactive' })
  })

  test('user_mismatch — row.user_id != expectedUserId', async () => {
    const client = makeClient([
      {
        rows: [
          {
            account_id: '100',
            account_status: 'active',
            state: 'active',
            user_id: '99',
            host_uuid: SELF_HOST,
          },
        ],
      },
    ])
    const out = await acquireAndPickInTx(client, CONTAINER_ID, USER_ID)
    assert.deepEqual(out, { kind: 'user_mismatch' })
  })

  test('user_mismatch skipped when expectedUserId is null (M2 fanout)', async () => {
    const client = makeClient([
      {
        rows: [
          {
            account_id: '100',
            account_status: 'active',
            state: 'active',
            user_id: '99',
            host_uuid: SELF_HOST,
          },
        ],
      },
    ])
    const out = await acquireAndPickInTx(client, CONTAINER_ID, null)
    assert.equal(out.kind, 'already_active')
  })

  test('no_bound_account — codex_account_id IS NULL', async () => {
    const client = makeClient([
      {
        rows: [
          {
            account_id: null,
            account_status: null,
            state: 'active',
            user_id: '42',
            host_uuid: SELF_HOST,
          },
        ],
      },
    ])
    const out = await acquireAndPickInTx(client, CONTAINER_ID, USER_ID)
    assert.deepEqual(out, { kind: 'no_bound_account' })
  })

  test('target_changed — fanout sees row already migrated', async () => {
    const client = makeClient([
      {
        rows: [
          {
            account_id: '999', // NOT the expected old account
            account_status: 'active',
            state: 'active',
            user_id: '42',
            host_uuid: SELF_HOST,
          },
        ],
      },
    ])
    const out = await acquireAndPickInTx(client, CONTAINER_ID, null, /* old */ 100n)
    assert.deepEqual(out, { kind: 'target_changed' })
  })

  test('already_active — current account is still active', async () => {
    const client = makeClient([
      {
        rows: [
          {
            account_id: '100',
            account_status: 'active',
            state: 'active',
            user_id: '42',
            host_uuid: SELF_HOST,
          },
        ],
      },
    ])
    const out = await acquireAndPickInTx(client, CONTAINER_ID, USER_ID)
    assert.equal(out.kind, 'already_active')
    if (out.kind === 'already_active') {
      assert.equal(out.currentAccountId, 100n)
      assert.equal(out.hostUuidUnderLock, SELF_HOST)
    }
  })

  test('pool_empty — current disabled, no active codex account', async () => {
    const client = makeClient([
      {
        // SELECT row: bound to disabled account
        rows: [
          {
            account_id: '100',
            account_status: 'disabled',
            state: 'active',
            user_id: '42',
            host_uuid: SELF_HOST,
          },
        ],
      },
      // pickCodexAccountForBindingInTx: claude_accounts is empty
      { rows: [] },
    ])
    const out = await acquireAndPickInTx(client, CONTAINER_ID, USER_ID)
    assert.deepEqual(out, { kind: 'pool_empty' })
  })

  test('rebound — current disabled, picker returns a fresh active account', async () => {
    const client = makeClient([
      {
        rows: [
          {
            account_id: '100',
            account_status: 'disabled',
            state: 'active',
            user_id: '42',
            host_uuid: SELF_HOST,
          },
        ],
      },
      // pickCodexAccountForBindingInTx SELECT — one candidate.
      {
        rows: [
          { id: '200', plan: 'pro', health_score: 50 },
        ],
      },
    ])
    const out = await acquireAndPickInTx(client, CONTAINER_ID, USER_ID)
    assert.equal(out.kind, 'rebound')
    if (out.kind === 'rebound') {
      assert.equal(out.newAccountId, 200n)
      assert.equal(out.plan, 'pro')
      assert.equal(out.hostUuidUnderLock, SELF_HOST)
    }
  })

  test('OCV5-1371: active but hard-exhausted (100% future reset) → rebounds to healthy account', async () => {
    const future = new Date(Date.now() + 2 * 3600 * 1000)
    const client = makeClient([
      {
        rows: [
          {
            account_id: '100',
            account_status: 'active',
            account_group_id: '7',
            quota_5h_pct: '100.00',
            quota_5h_resets_at: future,
            quota_7d_pct: '30.00',
            quota_7d_resets_at: future,
            quota_updated_at: new Date(),
            state: 'active',
            user_id: '42',
            host_uuid: SELF_HOST,
          },
        ],
      },
      {
        rows: [
          { id: '100', plan: 'pro', health_score: 90, quota_5h_pct: '100.00', quota_5h_resets_at: future },
          { id: '200', plan: 'pro', health_score: 80, quota_5h_pct: '25.00', quota_5h_resets_at: future },
        ],
      },
    ])
    const out = await acquireAndPickInTx(client, CONTAINER_ID, USER_ID)
    assert.equal(out.kind, 'rebound')
    if (out.kind === 'rebound') {
      assert.equal(out.newAccountId, 200n)
    }
  })

  test('OCV5-1371: active but hard-exhausted and no replacement → pool_empty', async () => {
    const future = new Date(Date.now() + 2 * 3600 * 1000)
    const client = makeClient([
      {
        rows: [
          {
            account_id: '100',
            account_status: 'active',
            quota_7d_pct: '100.00',
            quota_7d_resets_at: future,
            quota_updated_at: new Date(),
            state: 'active',
            user_id: '42',
            host_uuid: SELF_HOST,
          },
        ],
      },
      { rows: [] },
    ])
    const out = await acquireAndPickInTx(client, CONTAINER_ID, USER_ID)
    assert.deepEqual(out, { kind: 'pool_empty' })
  })

  test('OCV5-1371: active with 100% but past resets_at → already_active without rebind', async () => {
    const past = new Date(Date.now() - 60_000)
    const client = makeClient([
      {
        rows: [
          {
            account_id: '100',
            account_status: 'active',
            quota_5h_pct: '100.00',
            quota_5h_resets_at: past,
            state: 'active',
            user_id: '42',
            host_uuid: SELF_HOST,
          },
        ],
      },
    ])
    const out = await acquireAndPickInTx(client, CONTAINER_ID, USER_ID)
    assert.equal(out.kind, 'already_active')
  })

  test('OCV5-1371: active soft-backed-off (96%) rebounds when <95% peer exists in same group', async () => {
    const future = new Date(Date.now() + 2 * 3600 * 1000)
    const client = makeClient([
      {
        rows: [
          {
            account_id: '100',
            account_status: 'active',
            account_group_id: '9',
            quota_5h_pct: '96.00',
            quota_5h_resets_at: future,
            state: 'active',
            user_id: '42',
            host_uuid: SELF_HOST,
          },
        ],
      },
      {
        rows: [
          { id: '100', plan: 'pro', health_score: 100, quota_5h_pct: '96.00', quota_5h_resets_at: future },
          { id: '201', plan: 'pro', health_score: 100, quota_5h_pct: '40.00', quota_5h_resets_at: future },
        ],
      },
    ])
    const out = await acquireAndPickInTx(client, CONTAINER_ID, USER_ID)
    assert.equal(out.kind, 'rebound')
    if (out.kind === 'rebound') {
      assert.equal(out.newAccountId, 201n)
    }
  })

  test('OCV5-1371: active soft-backed-off (96%) stays already_active when no <95% peer exists', async () => {
    const future = new Date(Date.now() + 2 * 3600 * 1000)
    const client = makeClient([
      {
        rows: [
          {
            account_id: '100',
            account_status: 'active',
            account_group_id: '9',
            quota_5h_pct: '96.00',
            quota_5h_resets_at: future,
            state: 'active',
            user_id: '42',
            host_uuid: SELF_HOST,
          },
        ],
      },
      {
        rows: [
          { id: '100', plan: 'pro', health_score: 100, quota_5h_pct: '96.00', quota_5h_resets_at: future },
          { id: '202', plan: 'pro', health_score: 100, quota_5h_pct: '98.00', quota_5h_resets_at: future },
        ],
      },
    ])
    const out = await acquireAndPickInTx(client, CONTAINER_ID, USER_ID)
    assert.equal(out.kind, 'already_active')
    if (out.kind === 'already_active') {
      assert.equal(out.currentAccountId, 100n)
    }
  })
})

// ─── commitCodexRebindInTx ──────────────────────────────────────────────────

describe('commitCodexRebindInTx', () => {
  test('issues UPDATE agent_containers SET codex_account_id', async () => {
    let observed: { sql?: string; params?: unknown[] } = {}
    const client = {
      query: async (sql: string, params: unknown[]) => {
        observed = { sql, params }
        return { rows: [], rowCount: 1 }
      },
    } as unknown as PoolClient
    await commitCodexRebindInTx(client, CONTAINER_ID, 200n)
    assert.match(observed.sql ?? '', /UPDATE\s+agent_containers/i)
    assert.match(observed.sql ?? '', /codex_account_id\s*=\s*\$1/i)
    // P1d/0098 channel 纪律:rebind UPDATE 必须带 runtime_channel(默认测试环境 'v3')。
    assert.match(observed.sql ?? '', /runtime_channel = \$3/)
    assert.deepEqual(observed.params, ['200', CONTAINER_ID, 'v3'])
  })
})

// ─── fetchSnapshotAndWriteContainerAuth ─────────────────────────────────────

describe('fetchSnapshotAndWriteContainerAuth', () => {
  const TOKEN = 'eyFRESHfake.payload.sig'

  function snapshotBuf() {
    return Buffer.from(TOKEN, 'utf8')
  }

  function makeDeps(over: Partial<WriteAuthDeps> = {}): WriteAuthDeps {
    return {
      selfHostId: SELF_HOST,
      containerUid: 1000,
      containerGid: 1000,
      codexContainerDir: '/tmp/codex-test',
      snapshotFn: async () => ({
        id: 200n,
        token: snapshotBuf(),
        refresh: Buffer.from('r'),
        expires_at: new Date(Date.now() + 3600_000),
      }),
      writeLocalFn: async () => undefined,
      ...over,
    }
  }

  test('selfHostId null → local write (single-host monolith)', async () => {
    let localCalled = 0
    const deps = makeDeps({
      selfHostId: null,
      writeLocalFn: async () => {
        localCalled += 1
      },
      putRemoteCodexAuth: async () => {
        throw new Error('must not be called')
      },
    })
    await fetchSnapshotAndWriteContainerAuth({
      accountId: 200n,
      containerId: CONTAINER_ID,
      hostUuidUnderLock: REMOTE_HOST, // even remote -> still local because self=null
      deps,
    })
    assert.equal(localCalled, 1)
  })

  test('hostUuidUnderLock == selfHostId → local write', async () => {
    let localCalled = 0
    const deps = makeDeps({
      writeLocalFn: async () => {
        localCalled += 1
      },
    })
    await fetchSnapshotAndWriteContainerAuth({
      accountId: 200n,
      containerId: CONTAINER_ID,
      hostUuidUnderLock: SELF_HOST,
      deps,
    })
    assert.equal(localCalled, 1)
  })

  test('hostUuidUnderLock null → local write (legacy row)', async () => {
    let localCalled = 0
    const deps = makeDeps({
      writeLocalFn: async () => {
        localCalled += 1
      },
    })
    await fetchSnapshotAndWriteContainerAuth({
      accountId: 200n,
      containerId: CONTAINER_ID,
      hostUuidUnderLock: null,
      deps,
    })
    assert.equal(localCalled, 1)
  })

  test('hostUuidUnderLock != selfHostId → remote write', async () => {
    let remoteCalled = 0
    const deps = makeDeps({
      writeLocalFn: async () => {
        throw new Error('must not be called')
      },
      putRemoteCodexAuth: async (hostUuid, cid, _token, _iso) => {
        assert.equal(hostUuid, REMOTE_HOST)
        assert.equal(cid, String(CONTAINER_ID))
        remoteCalled += 1
      },
    })
    await fetchSnapshotAndWriteContainerAuth({
      accountId: 200n,
      containerId: CONTAINER_ID,
      hostUuidUnderLock: REMOTE_HOST,
      deps,
    })
    assert.equal(remoteCalled, 1)
  })

  test('remote needed but putRemoteCodexAuth not wired → throws', async () => {
    const deps = makeDeps({
      writeLocalFn: async () => {
        throw new Error('not local')
      },
      putRemoteCodexAuth: undefined,
    })
    await assert.rejects(
      fetchSnapshotAndWriteContainerAuth({
        accountId: 200n,
        containerId: CONTAINER_ID,
        hostUuidUnderLock: REMOTE_HOST,
        deps,
      }),
      /remote host .* putRemoteCodexAuth not wired/,
    )
  })

  test('snapshot missing → throws (and never writes)', async () => {
    let localCalled = 0
    const deps = makeDeps({
      snapshotFn: async () => null,
      writeLocalFn: async () => {
        localCalled += 1
      },
    })
    await assert.rejects(
      fetchSnapshotAndWriteContainerAuth({
        accountId: 200n,
        containerId: CONTAINER_ID,
        hostUuidUnderLock: SELF_HOST,
        deps,
      }),
      /snapshot missing/,
    )
    assert.equal(localCalled, 0)
  })

  test('token Buffer is zeroed in finally', async () => {
    const buf = snapshotBuf()
    const before = Buffer.from(buf) // copy of original bytes
    const deps = makeDeps({
      snapshotFn: async () => ({
        id: 200n,
        token: buf,
        refresh: Buffer.from('refresh-bytes'),
        expires_at: new Date(),
      }),
    })
    await fetchSnapshotAndWriteContainerAuth({
      accountId: 200n,
      containerId: CONTAINER_ID,
      hostUuidUnderLock: SELF_HOST,
      deps,
    })
    // 全 0 后 SHA 不变,直接断 bytes。
    assert.equal(buf.every((b) => b === 0), true, 'token buffer must be zeroed')
    assert.notEqual(before.compare(buf), 0, 'original bytes must have changed')
  })

  test('client passed → uses snapshotInTxFn (in-tx variant)', async () => {
    let inTxCalled = 0
    let outOfTxCalled = 0
    const deps = makeDeps({
      snapshotFn: async () => {
        outOfTxCalled += 1
        return null
      },
      snapshotInTxFn: async () => {
        inTxCalled += 1
        return {
          id: 200n,
          token: snapshotBuf(),
          refresh: Buffer.from('r'),
          expires_at: new Date(),
        }
      },
    })
    const fakeClient = { query: async () => ({ rows: [] }) } as unknown as PoolClient
    await fetchSnapshotAndWriteContainerAuth({
      accountId: 200n,
      containerId: CONTAINER_ID,
      hostUuidUnderLock: SELF_HOST,
      deps,
      client: fakeClient,
    })
    assert.equal(inTxCalled, 1)
    assert.equal(outOfTxCalled, 0)
  })
})


// ─── pickCodexAccountForBindingInTx group filter ───────────────────────────

describe('pickCodexAccountForBindingInTx', () => {
  const pickerClient = (ids: string[]): PoolClient => ({
    query: async () => ({
      rows: ids.map((id) => ({ id, plan: 'pro', health_score: 50 })),
    }),
  }) as unknown as PoolClient

  test('rendezvous affinity distributes users and only remaps keys on removed candidate', async () => {
    const all = pickerClient(['101', '102', '103'])
    const without102 = pickerClient(['101', '103'])
    const before = new Map<string, bigint>()
    const after = new Map<string, bigint>()
    for (let uid = 1; uid <= 100; uid += 1) {
      const key = `v5:user:${uid}`
      before.set(key, (await pickCodexAccountForBindingInTx(all, key))!.account_id)
      after.set(key, (await pickCodexAccountForBindingInTx(without102, key))!.account_id)
    }
    assert.ok(new Set(before.values()).size >= 2, 'users should not collapse onto one account')
    for (const [key, oldAccount] of before) {
      if (oldAccount !== 102n) assert.equal(after.get(key), oldAccount, key)
    }
  })

  test('filters active codex candidates by groupId when provided', async () => {
    let observed: { sql?: string; params?: unknown[] } = {}
    const client = {
      query: async (sql: string, params: unknown[] = []) => {
        observed = { sql, params }
        return { rows: [{ id: '200', plan: 'pro', health_score: 50 }] }
      },
    } as unknown as PoolClient

    const out = await pickCodexAccountForBindingInTx(client, 'container-1', {
      groupId: '42',
      hash: () => 1n,
    })

    assert.equal(out?.account_id, 200n)
    // provider 已参数化以供 Grok 共用；Codex 仍按自身 runtime channel 过滤。
    assert.match(observed.sql ?? '', /provider = \$1/)
    assert.match(observed.sql ?? '', /runtime_channel = \$2/)
    assert.match(observed.sql ?? '', /group_id = \$3/)
    assert.deepEqual(observed.params, ['codex', 'v3', '42'])
  })

  test('OCV5-1371: prefers <95% over 96%, falls back to 96% when all are 95-99%, never picks >=100%', async () => {
    const now = new Date('2026-12-18T10:00:00.000Z')
    const future = new Date(now.getTime() + 3 * 3600 * 1000)
    const past = new Date(now.getTime() - 60_000)
    const makeRowsClient = (rows: Array<Record<string, unknown>>): PoolClient => ({
      query: async () => ({ rows }),
    }) as unknown as PoolClient

    // 1) 101 at 96% (higher hash), 102 at 30% → must prefer 102 (<95%)
    const c1 = makeRowsClient([
      { id: '101', plan: 'pro', health_score: 100, quota_5h_pct: 96, quota_5h_resets_at: future },
      { id: '102', plan: 'pro', health_score: 100, quota_5h_pct: 30, quota_5h_resets_at: future },
    ])
    const pick1 = await pickCodexAccountForBindingInTx(c1, 's1', {
      now: () => now,
      hash: (k) => (k.endsWith(':101') ? 999n : 1n),
    })
    assert.equal(pick1?.account_id, 102n)

    // 2) Single account at 96% → fallback allows <100% (avoid false pool_empty)
    const c2 = makeRowsClient([
      { id: '101', plan: 'pro', health_score: 100, quota_5h_pct: 96, quota_5h_resets_at: future },
    ])
    const pick2 = await pickCodexAccountForBindingInTx(c2, 's1', { now: () => now })
    assert.equal(pick2?.account_id, 101n)

    // 3) All accounts >=100% with future reset → returns null (NEVER pick hard-exhausted)
    const c3 = makeRowsClient([
      { id: '101', plan: 'pro', health_score: 100, quota_5h_pct: 100, quota_5h_resets_at: future },
      { id: '102', plan: 'pro', health_score: 100, quota_7d_pct: 100, quota_7d_resets_at: null, quota_updated_at: now },
    ])
    const pick3 = await pickCodexAccountForBindingInTx(c3, 's1', { now: () => now })
    assert.equal(pick3, null)

    // 4) 100% with past resets_at → eligible again
    const c4 = makeRowsClient([
      { id: '103', plan: 'pro', health_score: 100, quota_5h_pct: 100, quota_5h_resets_at: past },
    ])
    const pick4 = await pickCodexAccountForBindingInTx(c4, 's1', { now: () => now })
    assert.equal(pick4?.account_id, 103n)

    // 5) onlyUnderBackoff=true returns null if only 96% exists
    const pick5 = await pickCodexAccountForBindingInTx(c2, 's1', {
      now: () => now,
      onlyUnderBackoff: true,
    })
    assert.equal(pick5, null)
  })
})

/**
 * OCV5-1484 会话执行环境(client_sessions.execution_device_id)PG 侧:
 *   - listClientSessions 选出该列,有值 → executionDeviceId;NULL → 省略字段(云端);
 *   - patchSessionMetadataInTx 写入设备 id / null;system-assistant 复用的 title/pinned 路径
 *     与 expectedXmin 幂等短路保持原样。
 *
 * Run: npx tsx --test packages/commercial/src/__tests__/pgSessionExecutionDevice.test.ts
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import * as storage from '@openclaude/storage'
import type { Pool } from 'pg'
import type { QueryRunner } from '../db/queries.js'
import { patchSessionMetadataInTx } from '../db/sessionMetadataApproval.js'
import type { PgSessionsCtx, PgSessionsDeps } from '../db/sessions/deps.js'
import { createPgSessionSearchAndBatchStore } from '../db/sessions/pgSessionSearchAndBatchStore.js'

const DEVICE = '0b3f6a52-9d1e-4c7a-8f21-5e6d7c8b9a01'

interface RecordedQuery {
  sql: string
  params?: unknown[]
}

function listedRow(id: string, executionDeviceId: string | null) {
  return {
    id,
    agent_id: 'main',
    title: '会话',
    pinned: 0,
    created_at: '1700000000000',
    last_at: '1700000001000',
    updated_at: '1700000001000',
    msg_count: 2,
    model_id: null,
    project_id: null,
    archived_at: null,
    last_preview_raw: null,
    run_state: 'idle',
    last_outcome: null,
    last_error_code: null,
    unread: false,
    execution_device_id: executionDeviceId,
  }
}

test('listClientSessions neutralizes only owner-proven, unstarted system callback refusals', async () => {
  const base = {
    ...listedRow('session', null), unread: true, last_outcome: 'not_accepted',
    last_error_code: 'SESSION_COMPACT_IN_PROGRESS', callback_id: 'lsc-test',
  }
  const pool = {
    query: async (sql: string) => {
      assert.match(sql, /owner_id = 'cron-origin:' \|\| client_message_id/)
      return { rows: [base, { ...base, callback_id: null }, { ...base, last_error_code: 'ENGINE_ERROR' },
        { ...base, last_outcome: 'executed_error' }] }
    },
  } as unknown as Pool
  const store = createPgSessionSearchAndBatchStore({ pool, deps: { storage } } as unknown as PgSessionsCtx)
  const { sessions } = await store.listClientSessions('c:42')
  assert.deepEqual(sessions.map(s => [s.lastOutcome, s.lastErrorCode, s.unread]), [
    ['interrupted', null, true], ['not_accepted', 'SESSION_COMPACT_IN_PROGRESS', true],
    ['not_accepted', 'ENGINE_ERROR', true], ['executed_error', 'SESSION_COMPACT_IN_PROGRESS', true],
  ])
  assert.equal('callback_id' in sessions[0]!, false)
})

describe('PG listClientSessions executionDeviceId', () => {
  test('列有值回带 executionDeviceId,NULL 省略字段', async () => {
    const queries: RecordedQuery[] = []
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params })
        return { rows: [listedRow('sess-desktop', DEVICE), listedRow('sess-cloud', null)], rowCount: 2 }
      },
    } as unknown as Pool
    const deps = { storage } as unknown as PgSessionsDeps
    const store = createPgSessionSearchAndBatchStore({ pool, deps } as unknown as PgSessionsCtx)

    const { sessions } = await store.listClientSessions('c:42')

    assert.equal(queries.length, 1)
    assert.match(queries[0]!.sql, /cs\.execution_device_id/)
    assert.equal(sessions[0]?.executionDeviceId, DEVICE)
    assert.equal('executionDeviceId' in sessions[1]!, false)
  })
})

const CURRENT = { id: 'sess-1', title: '旧标题', pinned: 0, updated_at: '1700000000000', version: '100' }

function fakeRunner(): { runner: QueryRunner; queries: RecordedQuery[] } {
  const queries: RecordedQuery[] = []
  const runner = {
    query: async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params })
      if (sql.startsWith('SELECT')) return { rows: [CURRENT], rowCount: 1 }
      if (sql.startsWith('UPDATE client_sessions')) {
        return { rows: [{ ...CURRENT, updated_at: '1700000000001', version: '101' }], rowCount: 1 }
      }
      throw new Error(`unexpected sql: ${sql}`)
    },
  } as unknown as QueryRunner
  return { runner, queries }
}

function updateOf(queries: RecordedQuery[]): RecordedQuery {
  const update = queries.find((q) => q.sql.startsWith('UPDATE client_sessions'))
  assert.ok(update, '应发出 UPDATE client_sessions')
  return update
}

describe('patchSessionMetadataInTx executionDeviceId', () => {
  test('写入设备 id 与 null(清空 = 云端)', async () => {
    for (const value of [DEVICE, null]) {
      const { runner, queries } = fakeRunner()
      const result = await patchSessionMetadataInTx(runner, 'sess-1', 'c:42', { executionDeviceId: value })
      assert.deepEqual(result, { ok: true, updatedAt: 1700000000001, version: '101' })
      const update = updateOf(queries)
      assert.match(update.sql, /execution_device_id=\$1/)
      assert.deepEqual(update.params, [value, 'sess-1', 'c:42'])
    }
  })

  test('带 expectedXmin 时 executionDeviceId 变更不被当作无改动短路', async () => {
    const { runner, queries } = fakeRunner()
    await patchSessionMetadataInTx(runner, 'sess-1', 'c:42', { executionDeviceId: DEVICE }, '100')
    assert.match(updateOf(queries).sql, /execution_device_id=\$1 .*AND xmin::text=\$4/)
  })

  test('system-assistant 的 title/pinned 路径不触碰 execution_device_id,无改动仍短路', async () => {
    const renamed = fakeRunner()
    await patchSessionMetadataInTx(renamed.runner, 'sess-1', 'c:42', { title: '新标题' }, '100')
    assert.doesNotMatch(updateOf(renamed.queries).sql, /execution_device_id/)

    const noop = fakeRunner()
    const result = await patchSessionMetadataInTx(noop.runner, 'sess-1', 'c:42', { title: '旧标题', pinned: false }, '100')
    assert.deepEqual(result, { ok: true, updatedAt: 1700000000000, version: '100' })
    assert.equal(noop.queries.some((q) => q.sql.startsWith('UPDATE')), false)
  })
})

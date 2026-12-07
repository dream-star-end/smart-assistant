import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type { Pool, PoolClient } from 'pg'
import type { PgSessionsCtx, PgSessionsDeps } from '../db/sessions/deps.js'
import { createPgProjectAssetsStore } from '../db/sessions/pgProjectAssetsStore.js'

function makeTestCtx(pool: Pool, deps: PgSessionsDeps): PgSessionsCtx {
  return { pool, deps } as unknown as PgSessionsCtx
}

interface RecordedQuery {
  sql: string
  params?: unknown[]
}

function makeFakeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'asset-v2',
    project_id: 'proj-1',
    source: 'output',
    session_id: 'sess-1',
    name: 'report.md',
    url: '/api/media/abcd.md',
    container_path: '/home/agent/.openclaude/generated/report.md',
    mime: 'text/markdown',
    size_bytes: '1024',
    digest: 'sha256-v2',
    excerpt: null,
    pinned: false,
    created_at: '1700000002000',
    updated_at: '1700000002000',
    ...overrides,
  }
}

function makeFakePool(
  existingRow: Record<string, unknown> | null,
  updateRowCount = 2,
): { pool: Pool; queries: RecordedQuery[] } {
  const queries: RecordedQuery[] = []
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params })
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes('SELECT id, project_id')) {
        return { rows: existingRow ? [existingRow] : [], rowCount: existingRow ? 1 : 0 }
      }
      if (sql.includes('UPDATE project_assets')) {
        return { rows: [], rowCount: updateRowCount }
      }
      throw new Error(`unexpected sql: ${sql}`)
    },
    release: () => {},
  } as unknown as PoolClient

  const pool = {
    connect: async () => client,
  } as unknown as Pool

  return { pool, queries }
}

describe('pgProjectAssetsStore.deleteProjectAsset', () => {
  const deps = {} as PgSessionsDeps

  test('soft-deletes all undeleted versions of an output asset with container_path in one tx', async () => {
    const { pool, queries } = makeFakePool(
      makeFakeRow({
        id: 'asset-v2',
        project_id: 'proj-1',
        source: 'output',
        container_path: '/home/agent/.openclaude/generated/report.md',
      }),
      3,
    )
    const store = createPgProjectAssetsStore(makeTestCtx(pool, deps))

    const res = await store.deleteProjectAsset('user-1', 'asset-v2')
    assert.deepEqual(res, { ok: true })
    assert.equal(queries[0]?.sql, 'BEGIN')
    assert.equal(queries[queries.length - 1]?.sql, 'COMMIT')

    const updateQuery = queries.find((q) => q.sql.includes('UPDATE project_assets'))
    assert.ok(updateQuery, 'expected UPDATE query')
    assert.match(updateQuery.sql, /source = 'output'/)
    assert.match(updateQuery.sql, /project_id IS NOT DISTINCT FROM \$2/)
    assert.match(updateQuery.sql, /container_path = \$3/)
    assert.match(updateQuery.sql, /deleted_at IS NULL/)
    assert.deepEqual(updateQuery.params, [
      'user-1',
      'proj-1',
      '/home/agent/.openclaude/generated/report.md',
    ])
  })

  test('soft-deletes all undeleted versions when project_id is null (IS NOT DISTINCT FROM)', async () => {
    const { pool, queries } = makeFakePool(
      makeFakeRow({
        id: 'asset-ungrouped-v2',
        project_id: null,
        source: 'output',
        container_path: '/home/agent/.openclaude/generated/summary.md',
      }),
      2,
    )
    const store = createPgProjectAssetsStore(makeTestCtx(pool, deps))

    const res = await store.deleteProjectAsset('user-1', 'asset-ungrouped-v2')
    assert.deepEqual(res, { ok: true })

    const updateQuery = queries.find((q) => q.sql.includes('UPDATE project_assets'))
    assert.ok(updateQuery)
    assert.match(updateQuery.sql, /project_id IS NOT DISTINCT FROM \$2/)
    assert.deepEqual(updateQuery.params, [
      'user-1',
      null,
      '/home/agent/.openclaude/generated/summary.md',
    ])
  })

  test('soft-deletes upload asset by single id only', async () => {
    const { pool, queries } = makeFakePool(
      makeFakeRow({
        id: 'asset-upload-1',
        project_id: 'proj-1',
        source: 'upload',
        container_path: '/home/agent/.openclaude/uploads/spec.pdf',
      }),
      1,
    )
    const store = createPgProjectAssetsStore(makeTestCtx(pool, deps))

    const res = await store.deleteProjectAsset('user-1', 'asset-upload-1')
    assert.deepEqual(res, { ok: true })

    const updateQuery = queries.find((q) => q.sql.includes('UPDATE project_assets'))
    assert.ok(updateQuery)
    assert.match(updateQuery.sql, /WHERE id = \$1 AND user_id = \$2 AND deleted_at IS NULL/)
    assert.deepEqual(updateQuery.params, ['asset-upload-1', 'user-1'])
  })

  test('soft-deletes output asset without container_path by single id only', async () => {
    const { pool, queries } = makeFakePool(
      makeFakeRow({
        id: 'asset-output-no-path',
        project_id: null,
        source: 'output',
        container_path: null,
      }),
      1,
    )
    const store = createPgProjectAssetsStore(makeTestCtx(pool, deps))

    const res = await store.deleteProjectAsset('user-1', 'asset-output-no-path')
    assert.deepEqual(res, { ok: true })

    const updateQuery = queries.find((q) => q.sql.includes('UPDATE project_assets'))
    assert.ok(updateQuery)
    assert.match(updateQuery.sql, /WHERE id = \$1 AND user_id = \$2 AND deleted_at IS NULL/)
    assert.deepEqual(updateQuery.params, ['asset-output-no-path', 'user-1'])
  })

  test('returns not_found when asset does not exist or is already deleted', async () => {
    const { pool, queries } = makeFakePool(null, 0)
    const store = createPgProjectAssetsStore(makeTestCtx(pool, deps))

    const res = await store.deleteProjectAsset('user-1', 'missing-id')
    assert.deepEqual(res, { ok: false, error: 'not_found' })
    assert.equal(
      queries.some((q) => q.sql.includes('UPDATE project_assets')),
      false,
    )
  })
})

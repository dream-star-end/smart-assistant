import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Pool, PoolClient } from 'pg'

import { StudioStore } from '../store.js'
import { StudioWorkflowStore } from '../workflow/store.js'

const USER_ID = '247'
const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const NODE_ID = '22222222-2222-4222-8222-222222222222'
const DOWNSTREAM_NODE_ID = '33333333-3333-4333-8333-333333333333'
const EDGE_ID = '44444444-4444-4444-8444-444444444444'
const OLD_TAKE_ID = '55555555-5555-4555-8555-555555555555'
const NEW_TAKE_ID = '66666666-6666-4666-8666-666666666666'

interface RecordedQuery {
  sql: string
  params: unknown[]
}

function makeProjectStorePool(initialSettings: Record<string, unknown> = {}) {
  let settings: Record<string, unknown> = { ...initialSettings }
  let rev = 3
  let connectCount = 0
  const queries: RecordedQuery[] = []

  const query = async (sql: string, params: unknown[] = []) => {
    queries.push({ sql, params })
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('SELECT status, rev') && sql.includes('FROM studio_projects')) {
      return { rows: [{ status: 'running', rev }], rowCount: 1 }
    }
    if (sql.includes('UPDATE studio_projects SET')) {
      const keysToRemove = (params[8] as string[]) ?? []
      const toMerge = JSON.parse(String(params[9] ?? '{}')) as Record<string, unknown>
      const next = { ...settings }
      for (const key of keysToRemove) delete next[key]
      for (const [key, val] of Object.entries(toMerge)) {
        if (val !== undefined) next[key] = val
      }
      settings = next
      rev += 1
      return {
        rows: [
          {
            id: PROJECT_ID,
            title: (params[2] as string | null) ?? 'Test Project',
            brief: '',
            status: 'running',
            autonomy: 'max',
            aspect: '16:9',
            fps: 24,
            targetSec: 30,
            budgetCredits: '2000',
            spentCredits: '0',
            reservedCredits: '0',
            settings: { ...settings },
            rev,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:01.000Z',
          },
        ],
        rowCount: 1,
      }
    }
    if (sql.includes('INSERT INTO studio_events')) {
      return { rows: [{ id: '1' }], rowCount: 1 }
    }
    return { rows: [], rowCount: 0 }
  }

  const client = { query, release() {} } as unknown as PoolClient
  const pool = {
    query,
    async connect() {
      connectCount += 1
      return client
    },
  } as unknown as Pool

  return {
    pool,
    queries,
    getConnectCount: () => connectCount,
    getSettings: () => ({ ...settings }),
  }
}

function makeWorkflowStorePool() {
  const txLog: Array<{ sql: string; params: unknown[] }> = []
  const now = new Date('2026-01-01T00:00:00.000Z')

  const query = async (sql: string, params: unknown[] = []) => {
    txLog.push({ sql, params })
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('FROM studio_projects WHERE id = $1 AND user_id = $2')) {
      return {
        rows: [{ id: PROJECT_ID, title: 'Demo', brief: '', aspect: '16:9', settings: {} }],
        rowCount: 1,
      }
    }
    if (sql.includes('SELECT * FROM studio_workflow_nodes WHERE id = $1')) {
      return {
        rows: [
          {
            id: NODE_ID,
            project_id: PROJECT_ID,
            kind: 'gen_image',
            label: '首帧',
            pos_x: 100,
            pos_y: 120,
            config: {},
            status: 'succeeded',
            stale: false,
            active_take_id: OLD_TAKE_ID,
            output_data: { takeId: OLD_TAKE_ID },
            last_error: null,
            progress: 100,
            progress_label: '',
            group_id: null,
            created_at: now,
            updated_at: now,
          },
        ],
        rowCount: 1,
      }
    }
    if (sql.includes('FROM studio_takes t LEFT JOIN studio_blobs b')) {
      return {
        rows: [
          {
            id: NEW_TAKE_ID,
            status: 'succeeded',
            owner_id: NODE_ID,
            owner_kind: 'gen_image',
            blob_sha: 'deadbeef'.repeat(8),
            mime: 'image/png',
            provider: 'mock-provider',
            model: 'mock-image-v1',
            meta: {},
          },
        ],
        rowCount: 1,
      }
    }
    if (sql.includes('UPDATE studio_workflow_nodes') && sql.includes('RETURNING *')) {
      return {
        rows: [
          {
            id: NODE_ID,
            project_id: PROJECT_ID,
            kind: 'gen_image',
            label: '首帧',
            pos_x: 100,
            pos_y: 120,
            config: {},
            status: 'succeeded',
            stale: false,
            active_take_id: NEW_TAKE_ID,
            output_data: JSON.parse(String(params[3])),
            last_error: null,
            progress: 100,
            progress_label: '',
            group_id: null,
            created_at: now,
            updated_at: now,
          },
        ],
        rowCount: 1,
      }
    }
    if (sql.includes('SELECT * FROM studio_workflow_edges WHERE project_id = $1')) {
      return {
        rows: [
          {
            id: EDGE_ID,
            project_id: PROJECT_ID,
            source_node_id: NODE_ID,
            source_port: 'image',
            target_node_id: DOWNSTREAM_NODE_ID,
            target_port: 'image',
            created_at: now,
          },
        ],
        rowCount: 1,
      }
    }
    if (sql.includes('UPDATE studio_workflow_nodes SET stale = TRUE')) {
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes('INSERT INTO studio_events')) {
      return { rows: [{ id: String(txLog.length) }], rowCount: 1 }
    }
    return { rows: [], rowCount: 0 }
  }

  const client = { query, release() {} } as unknown as PoolClient
  const pool = {
    query,
    async connect() {
      return client
    },
  } as unknown as Pool

  return { pool, txLog }
}

describe('StudioStore.updateProject directorSessionId binding', () => {
  it('accepts valid studio_<32hex>, web..., and boundary-length session IDs', async () => {
    const validIds = [
      `studio_${'0123456789abcdef'.repeat(2)}`,
      'web_session-2026',
      'a'.repeat(8),
      'Z'.repeat(50),
    ]
    const mock = makeProjectStorePool()
    const store = new StudioStore(mock.pool)

    let rev = 3
    for (const sessionId of validIds) {
      const updated = await store.updateProject(USER_ID, PROJECT_ID, rev, {
        directorSessionId: sessionId,
      })
      assert.equal(updated.settings.directorSessionId, sessionId)
      rev = updated.rev
    }
  })

  it('clears directorSessionId on null or empty string and preserves it when omitted', async () => {
    const initialId = `studio_${'abcdef0123456789'.repeat(2)}`
    const mock = makeProjectStorePool({ directorSessionId: initialId })
    const store = new StudioStore(mock.pool)

    // Omitting directorSessionId leaves the existing binding intact.
    const kept = await store.updateProject(USER_ID, PROJECT_ID, 3, { title: 'Renamed' })
    assert.equal(kept.settings.directorSessionId, initialId)

    // Passing null removes the key via settings - $9::text[].
    const clearedByNull = await store.updateProject(USER_ID, PROJECT_ID, kept.rev, {
      directorSessionId: null,
    })
    assert.equal(clearedByNull.settings.directorSessionId, undefined)
    assert.equal('directorSessionId' in mock.getSettings(), false)

    // Re-bind then clear with empty string "".
    const rebound = await store.updateProject(USER_ID, PROJECT_ID, clearedByNull.rev, {
      directorSessionId: 'web_rebound_01',
    })
    assert.equal(rebound.settings.directorSessionId, 'web_rebound_01')

    const clearedByEmpty = await store.updateProject(USER_ID, PROJECT_ID, rebound.rev, {
      directorSessionId: '',
    })
    assert.equal(clearedByEmpty.settings.directorSessionId, undefined)
    assert.equal('directorSessionId' in mock.getSettings(), false)
  })

  it('rejects path traversal, too-short, too-long, and illegal-character session IDs', async () => {
    const invalidIds: unknown[] = [
      '../etc/passwd',
      'studio_..12345678',
      'studio/12345678',
      'short_1', // 7 chars (< 8)
      'a'.repeat(51), // 51 chars (> 50)
      'studio_1234 5678', // space
      'studio.12345678', // dot
      'studio:12345678', // colon
      'studio_中文1234', // non-ASCII
      12345678, // non-string
    ]
    const mock = makeProjectStorePool()
    const store = new StudioStore(mock.pool)

    for (const badId of invalidIds) {
      await assert.rejects(
        store.updateProject(USER_ID, PROJECT_ID, 3, { directorSessionId: badId }),
        {
          status: 400,
          code: 'BAD_REQUEST',
          message: 'invalid directorSessionId',
        },
        `expected rejection for ${String(badId)}`,
      )
    }
    assert.equal(mock.getConnectCount(), 0, 'invalid patches must fail before acquiring a DB connection')
  })
})

describe('StudioWorkflowStore.selectNodeTake studio_events emission', () => {
  it('writes workflow.node_take_selected inside the transaction before COMMIT', async () => {
    const { pool, txLog } = makeWorkflowStorePool()
    const workflowStore = new StudioWorkflowStore(pool)

    const result = await workflowStore.selectNodeTake(USER_ID, PROJECT_ID, NODE_ID, NEW_TAKE_ID)
    assert.equal(result.node.activeTakeId, NEW_TAKE_ID)
    assert.deepEqual(result.staleNodeIds, [DOWNSTREAM_NODE_ID])

    const beginIdx = txLog.findIndex((q) => q.sql === 'BEGIN')
    const commitIdx = txLog.findIndex((q) => q.sql === 'COMMIT')
    assert.ok(beginIdx >= 0 && commitIdx > beginIdx, 'expected BEGIN ... COMMIT transaction')

    const eventIdx = txLog.findIndex(
      (q) =>
        q.sql.includes('INSERT INTO studio_events') &&
        q.params[1] === 'workflow.node_take_selected',
    )
    assert.ok(
      eventIdx > beginIdx && eventIdx < commitIdx,
      'workflow.node_take_selected must be inserted before COMMIT',
    )

    const eventCall = txLog[eventIdx]!
    assert.equal(eventCall.params[0], PROJECT_ID)
    assert.equal(eventCall.params[1], 'workflow.node_take_selected')
    assert.deepEqual(JSON.parse(String(eventCall.params[2])), {
      nodeId: NODE_ID,
      takeId: NEW_TAKE_ID,
    })
  })
})

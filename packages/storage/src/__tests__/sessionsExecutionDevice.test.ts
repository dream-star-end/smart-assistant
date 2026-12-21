/**
 * 会话执行环境(client_sessions.execution_device_id)存储层契约(OCV5-1484)。
 *
 * 锁定语义:
 *   1. 老库(无该列)开库即补列,既有行读出为云端(list 不落 executionDeviceId 键);
 *   2. patchClientSessionMeta 写入设备 id → list 回带;null 清空 → 回到云端(键缺席);
 *   3. 不带 executionDeviceId 的 PATCH 不动既有值;他人会话 not_found 不误写。
 *
 * Run: npx tsx --test packages/storage/src/__tests__/sessionsExecutionDevice.test.ts
 */
import * as assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, it } from 'node:test'
import Database from 'better-sqlite3'

const testHome = await mkdtemp(join(tmpdir(), 'oc-sessexec-'))
process.env.OPENCLAUDE_HOME = testHome

const { getSessionsDb, listClientSessions, patchClientSessionMeta, upsertClientSession } =
  await import('../sessionsDb.js')
const { ensureClientSessionsSchema } = await import('../sessions/schemaClientSessions.js')

const USER = 'c:exec-user'
const OTHER = 'c:exec-other'
const DEVICE = '0b3f6a52-9d1e-4c7a-8f21-5e6d7c8b9a01'

async function clearTables(): Promise<void> {
  const db = await getSessionsDb()
  db.exec('DELETE FROM client_sessions')
}

function baseSession(id: string, userId = USER) {
  const now = Date.now()
  return {
    id,
    userId,
    agentId: 'main',
    title: '测试会话',
    pinned: false,
    createdAt: now,
    lastAt: now,
    messages: [] as unknown[],
    updatedAt: now,
  }
}

async function listed(id: string, userId = USER) {
  const meta = (await listClientSessions(userId)).sessions.find((s) => s.id === id)
  assert.ok(meta, `list 应包含 ${id}`)
  return meta
}

describe('client_sessions.execution_device_id 迁移', () => {
  it('老库无该列:ensureClientSessionsSchema 补列,既有行为 NULL(云端)', () => {
    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE client_sessions (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL DEFAULT 'default',
        agent_id TEXT NOT NULL DEFAULT 'main', title TEXT NOT NULL DEFAULT '新会话',
        pinned INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_at INTEGER NOT NULL,
        messages TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL
      );
      INSERT INTO client_sessions (id, user_id, created_at, last_at, updated_at)
        VALUES ('legacy-1', 'c:old', 1, 1, 1);
    `)
    ensureClientSessionsSchema(db)
    const cols = (db.pragma('table_info(client_sessions)') as Array<{ name: string }>).map((c) => c.name)
    assert.ok(cols.includes('execution_device_id'))
    const row = db
      .prepare("SELECT execution_device_id FROM client_sessions WHERE id = 'legacy-1'")
      .get() as { execution_device_id: string | null }
    assert.equal(row.execution_device_id, null)
    // 幂等:重复执行不抛
    ensureClientSessionsSchema(db)
    db.close()
  })
})

describe('client_sessions.execution_device_id 读写', () => {
  beforeEach(clearTables)

  it('新会话默认云端:list 不落 executionDeviceId 键', async () => {
    await upsertClientSession(baseSession('sess-exec-none'), 0)
    const meta = await listed('sess-exec-none')
    assert.equal('executionDeviceId' in meta, false)
  })

  it('PATCH 写入设备 id → list 回带;null 清空 → 回到云端', async () => {
    await upsertClientSession(baseSession('sess-exec-1'), 0)

    const set = await patchClientSessionMeta('sess-exec-1', USER, { executionDeviceId: DEVICE })
    assert.equal(set.ok, true)
    assert.equal((await listed('sess-exec-1')).executionDeviceId, DEVICE)

    const cleared = await patchClientSessionMeta('sess-exec-1', USER, { executionDeviceId: null })
    assert.equal(cleared.ok, true)
    assert.ok(cleared.ok && set.ok && cleared.updatedAt > set.updatedAt, 'updated_at 必须推进')
    assert.equal('executionDeviceId' in (await listed('sess-exec-1')), false)
  })

  it('不带 executionDeviceId 的 PATCH 保留既有值;他人会话 not_found 不误写', async () => {
    await upsertClientSession(baseSession('sess-exec-2'), 0)
    await patchClientSessionMeta('sess-exec-2', USER, { executionDeviceId: DEVICE })

    const renamed = await patchClientSessionMeta('sess-exec-2', USER, { title: '改名' })
    assert.equal(renamed.ok, true)
    const meta = await listed('sess-exec-2')
    assert.equal(meta.title, '改名')
    assert.equal(meta.executionDeviceId, DEVICE)

    const foreign = await patchClientSessionMeta('sess-exec-2', OTHER, { executionDeviceId: null })
    assert.deepEqual(foreign, { ok: false, error: 'not_found' })
    assert.equal((await listed('sess-exec-2')).executionDeviceId, DEVICE)
  })
})

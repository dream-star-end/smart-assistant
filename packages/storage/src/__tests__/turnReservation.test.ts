import * as assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const testHome = await mkdtemp(join(tmpdir(), 'oc-turn-reservation-'))
process.env.OPENCLAUDE_HOME = testHome

const {
  closeSessionsDb,
  getSessionsDb,
  indexTurn,
  reserveTurnIndex,
  upsertSessionMeta,
} = await import('../sessionsDb.js')

after(async () => {
  await closeSessionsDb()
  await rm(testHome, { recursive: true, force: true })
})

test('reserveTurnIndex never reuses a slot across failures, lagging FTS, aliases, or reopen', async () => {
  const db = await getSessionsDb()
  assert.deepEqual(db.pragma('busy_timeout'), [{ timeout: 10_000 }])

  assert.equal(await reserveTurnIndex('webchat:alpha'), 1)
  assert.equal(await reserveTurnIndex('webchat:alpha'), 2)

  // An in-memory completion can be newer than the async FTS write.
  assert.equal(
    await reserveTurnIndex('webchat:alpha', { minimumLastTurn: 7 }),
    8,
  )

  // Seed from the historical pre-sessionKey FTS identity.
  await upsertSessionMeta({
    id: 'legacy-thread-id',
    agentId: 'main',
    channel: 'webchat',
    peerId: 'alpha',
    title: 'legacy',
    startedAt: 1,
    lastAt: 1,
    turnCount: 11,
    totalCostUSD: 0,
  })
  await indexTurn('legacy-thread-id', 11, 'u', 'a')
  assert.equal(
    await reserveTurnIndex('webchat:beta', { legacySessionIds: ['legacy-thread-id'] }),
    12,
  )

  // A process-style close/reopen still advances the committed reservation,
  // including when no output row was ever indexed for slot 12.
  await closeSessionsDb()
  assert.equal(await reserveTurnIndex('webchat:beta'), 13)
})

test('read turn high-water marks without walking full FTS documents, even with legacy aliases', async t => {
  const { getMaxTurnIdx, hasPersistedTurnActivity } = await import('../sessionsDb.js')
  const db = await getSessionsDb()
  const alias = 'historical:unindexed'
  const session = 'webchat:current'
  await indexTurn(alias, 19, 'prior', 'response')
  await indexTurn(session, 4, 'next', 'reply')
  await indexTurn('unrelated', 999, 'elsewhere', '')
  const spy = t.mock.method(db, 'prepare')
  assert.equal(await getMaxTurnIdx([session, alias]), 19)
  assert.equal(await hasPersistedTurnActivity([alias]), true)
  assert.equal(await reserveTurnIndex(session, { legacySessionIds: [alias, alias] }), 20)
  assert.equal(await getMaxTurnIdx([session]), 4)
  assert.equal(await getMaxTurnIdx([]), 0)
  assert.equal(await reserveTurnIndex('webchat:unknown'), 1)
  assert.equal(await hasPersistedTurnActivity(['no-row']), false)
  assert.ok(!spy.mock.calls.some(c => /FROM\s+(?:main\.)?sessions_fts\b/i.test(String(c.arguments[0]))),
    'turn-number lookup must not scan documents on the canonical schema')
  spy.mock.restore()
  // No cached answer: a later external projection and a deletion are both visible.
  db.prepare("INSERT INTO sessions_fts(session_id,turn_idx,role,content) VALUES (?,?,'user','late')").run(alias, '31')
  assert.equal(await reserveTurnIndex(session, { legacySessionIds: [alias] }), 32)
  db.prepare('DELETE FROM sessions_fts WHERE session_id = ?').run(alias)
  assert.equal(await getMaxTurnIdx([alias]), 0)
  assert.equal(await reserveTurnIndex(session, { legacySessionIds: [alias] }), 33)
})

test('unknown FTS layout falls back to the public columns, never guessed shadow offsets', async () => {
  const { getMaxTurnIdx, hasPersistedTurnActivity } = await import('../sessionsDb.js')
  const db = await getSessionsDb()
  // Exercise schema drift on the same handle, then roll back the private fixture.
  db.exec('BEGIN')
  try {
    db.exec(`
      DROP TABLE sessions_fts;
      CREATE VIRTUAL TABLE sessions_fts USING fts5(role, session_id UNINDEXED, turn_idx UNINDEXED, content, content_fts);
      INSERT INTO sessions_fts (role, session_id, turn_idx, content) VALUES ('user','old-local',42,'ok');
    `)
    assert.equal(await getMaxTurnIdx(['old-local']), 42)
    assert.equal(await hasPersistedTurnActivity(['old-local']), true)
    assert.equal(await reserveTurnIndex('new-local', { legacySessionIds: ['old-local'] }), 43)
    assert.equal(await getMaxTurnIdx(['user']), 0)
  } finally {
    db.exec('ROLLBACK')
  }
})

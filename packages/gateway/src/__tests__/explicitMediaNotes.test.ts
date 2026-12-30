import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { closeSessionsDb, getSessionsDb } from '@openclaude/storage'
import type { MediaSource } from '../mediaAuthority.js'
import { mediaNotebook } from '../mediaNotes.js'

after(closeSessionsDb)

test('forget adds an atomic content veto for unscoped tools without withdrawing another source', async () => {
  const db = await getSessionsDb()
  const notes = mediaNotebook(db, '33')
  const source = { digest: 'a'.repeat(64), id: '1'.repeat(64) } as MediaSource
  const veto = () =>
    db.prepare('SELECT 1 FROM memory_media_withdrawn WHERE sha256=?').get(source.digest)
  assert.equal(notes.update(source, '会议时间以最终版为准', 0), true)
  assert.equal(notes.update(source, null, 0), false)
  assert.equal(veto(), undefined)
  db.exec(
    "CREATE TRIGGER interrupt_veto BEFORE INSERT ON memory_media_withdrawn BEGIN SELECT RAISE(ABORT, 'test'); END",
  )
  assert.throws(() => notes.update(source, null, 1))
  assert.equal(notes.get(source).hidden, false)
  db.exec('DROP TRIGGER interrupt_veto')
  assert.equal(notes.update(source, null, 1), true)
  assert.ok(veto())
  assert.equal(notes.get(source).hidden, true)
  assert.equal(notes.get({ ...source, id: '2'.repeat(64) }).hidden, false)
})

import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { closeSessionsDb, getSessionsDb } from '@openclaude/storage'
import { type FeedbackEvent, readFeedback, retireFeedback, writeFeedback } from '../taskFeedbackLedger.js'

after(closeSessionsDb)
const id = (n: number) => n.toString(16).padStart(32, '0')
const current = () => true
const base = (n: number): FeedbackEvent => ({
  scope: id(n), session: id(n + 10), turn: id(21), note: id(31),
  stage: 'produce', at: Date.now() - 60_000, signal: 'match',
})
const read = (e: FeedbackEvent) => readFeedback(e.scope, [e.note], Date.now())

test('cold read, no evidence and withdrawn authority do not initialize a ledger', async () => {
  const e = base(1)
  assert.deepEqual(await read(e), [])
  let live = true
  const pending = writeFeedback([e], () => live)
  live = false
  await pending
  await writeFeedback([{ ...e, session: 'private customer' }], current)
  const db = await getSessionsDb()
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_task_feedback'").get(), undefined)
})

test('independent sessions survive reopen; duplicate evidence upgrades without extending its lifetime', async () => {
  const e = base(2)
  const other = { ...e, session: id(40), at: e.at - 1 }
  const hidden = { ...e, note: id(41) }
  await writeFeedback([e, e, other, hidden, { ...e, scope: id(42) }], current)
  for (const signal of ['adopt', 'rework', 'misuse', 'approve', 'correct'] as const) {
    await writeFeedback([{ ...e, signal, at: e.at + 1000 }, e], current)
    assert.deepEqual(await read(e), [{ ...e, signal }, other])
  }
  await closeSessionsDb()
  await writeFeedback([{ ...e, signal: 'approve' }], current)
  assert.deepEqual(await read(e), [{ ...e, signal: 'correct' }, other])
  assert.deepEqual(await read(hidden), [hidden])
  assert.deepEqual(await readFeedback(id(42), [e.note], Date.now()), [{ ...e, scope: id(42) }])
  assert.deepEqual(await readFeedback(e.scope, [], Date.now()), [])
})

test('reject raw keys, unknown classifications, expired and future deliveries; ignore extra fields', async () => {
  const e = base(3)
  const sentinel = 'private-text-sentinel'
  const bad = ['scope', 'session', 'turn', 'note', 'signal', 'stage'].map(key => ({ ...e, [key]: sentinel }))
  const now = Date.now()
  const day = 86_400_000
  const valid = { ...e, answer: sentinel, at: now - 89 * day }
  await writeFeedback([...bad, { ...e, at: now + day }, { ...e, at: now - 91 * day }, valid], current)
  assert.deepEqual(await read(e), [{ ...e, at: valid.at }])
  assert.deepEqual(await readFeedback(e.scope, [e.note], valid.at + 90 * day), [])
  const db = await getSessionsDb()
  const rows = db.prepare('SELECT * FROM memory_task_feedback').all()
  assert.ok(!JSON.stringify(rows).includes(sentinel))
  db.prepare('UPDATE memory_task_feedback SET at=? WHERE scope=?').run(now - 91 * day, e.scope)
  await writeFeedback([base(7)], current)
  assert.equal(db.prepare('SELECT 1 FROM memory_task_feedback WHERE scope=?').get(e.scope), undefined)
})

test('withdrawal survives reopening, does not rewind, and allows only later reassigned deliveries', async () => {
  const e = base(4)
  const another = { ...e, session: id(50) }
  const prior = { ...e, scope: id(51), at: e.at - 5 }
  const fresh = { ...e, scope: id(52), at: e.at + 5 }
  await writeFeedback([e, prior, another, fresh], current)
  await retireFeedback(e.session, e.at)
  await closeSessionsDb()
  await retireFeedback(e.session, e.at - 100)
  await writeFeedback([{ ...e, signal: 'correct' }, prior, { ...fresh, signal: 'approve' }], current)
  assert.deepEqual(await read(e), [another])
  assert.deepEqual(await read(prior), [])
  assert.deepEqual(await read(fresh), [{ ...fresh, signal: 'approve' }])
  const unseen = base(5)
  await retireFeedback(unseen.session)
  await writeFeedback([unseen], current)
  assert.deepEqual(await read(unseen), [])
})

test('a busy scope evicts its own oldest deliveries, including tied timestamps', async () => {
  const e = base(6)
  const isolated = { ...e, scope: id(70), at: e.at - 99 }
  const events = Array.from({ length: 2050 }, (_, i) => ({ ...e, turn: id(i) }))
  await writeFeedback([isolated, ...events], current)
  const rows = await read(e)
  assert.equal(rows.length, 2048)
  assert.deepEqual(rows[0], events[2049])
  assert.deepEqual(rows.at(-1), events[2])
  assert.deepEqual(await read(isolated), [isolated])
})

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { FlowRetention, parseSongReceipt, type Target } from '../retention.js'
import { FlowServicePool } from '../servicePool.js'

const day = 86400000
const sha = createHash('sha256').update('saved').digest('hex')
const target: Target = { kind: 'project', project: 'project100', count: 1, seal: sha }
const ready = () => 'ready' as const
const claim = () => () => {}
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'retention-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'committed')
  await writeFile(path, 'saved')
  const job = { slot: 2 as const, epoch: 1, target, file: { path, sha } }
  return { root, job }
}
it('does not act until delivery + 24h; two masters and restart produce at most one intent', async (t) => {
  const { root, job } = await fixture(t)
  let calls = 0
  const clean = async () => {
    calls++
    return 'done' as const
  }
  const first = new FlowRetention(root, clean)
  const second = new FlowRetention(root, clean)
  await first.register(job)
  const now = Date.now()
  await first.tick(ready, claim, now + day - 60000)
  assert.equal(calls, 0)
  await Promise.all([first, second].map((x) => x.tick(ready, claim, now + day + 1)))
  await second.tick(ready, claim, now + day + 60000)
  assert.equal(calls, 1)
  assert.deepEqual(second.stats(2), { pending: 0, cleaned: 1, review: 0 })
})
it('only explicitly empty failures can wait 72h without a file; never replay an uncertain click', async (t) => {
  const { root, job } = await fixture(t)
  let calls = 0
  const clean = async () => {
    calls++
    throw new Error('lost ack')
  }
  const q = new FlowRetention(root, clean)
  await assert.rejects(q.register({ ...job, file: null }))
  await q.register({ ...job, file: null, target: { ...target, count: 0 } })
  const now = Date.now()
  await q.tick(ready, claim, now + day * 3 - 70000)
  assert.equal(calls, 0)
  await q.tick(ready, claim, now + day * 3 + 1000)
  const next = new FlowRetention(root, clean)
  await next.tick(ready, claim, now + day * 7)
  assert.equal(calls, 1)
  assert.equal(next.stats(2).review, 1)
})
it('changed, missing and unowned files, stale slots and skipped work do not issue browser calls', async (t) => {
  const { root, job } = await fixture(t)
  let calls = 0
  const q = new FlowRetention(root, async () => {
    calls++
    return 'done'
  })
  await q.register(job)
  await q.register({ ...job, file: { ...job.file, path: join(root, 'missing') } })
  await q.register({ ...job, epoch: 2 })
  await writeFile(job.file.path, 'other')
  const now = Date.now() + day + 60000
  await q.tick(() => 'skip', claim, now)
  assert.equal(q.stats(2).pending, 3)
  await q.tick((r) => (r.epoch === 1 ? 'ready' : 'hold'), claim, now + 60000)
  await q.tick(ready, claim, now + 120000)
  assert.equal(calls, 0)
  assert.equal(q.stats(2).review, 3)
  assert.equal((await readdir(join(root, 'pool-retention-v1'))).length, 3)
  await assert.rejects(q.register({ ...job, target: { ...target, project: '../old' } }))
})
it('only retries confirmed pre-action contention, not ambiguous or interrupted work', async (t) => {
  const { root, job } = await fixture(t)
  let n = 0
  const q = new FlowRetention(root, async () => (++n === 1 ? 'busy' : 'done'))
  await q.register(job)
  const now = Date.now() + day + 500
  await q.tick(ready, claim, now)
  await q.tick(ready, claim, now + 61000)
  assert.equal(n, 1)
  await q.tick(ready, claim, now + day)
  assert.equal(n, 2)
})
it('reservation is exclusive with image dispatch, music and a manual pause', async (t) => {
  const { root } = await fixture(t)
  const pool = new FlowServicePool(root, async () => true)
  await pool.configure(2, true)
  await pool.configureMusic(2, true, async () => true)
  const epoch = pool.retentionEpoch(2)!
  assert.equal(pool.claimCleanup(2, epoch - 1), undefined)
  const release = pool.claimCleanup(2, epoch)!
  assert.equal(pool.pick(new Set()), undefined)
  await assert.rejects(pool.withMusic(async () => {}))
  await assert.rejects(pool.configure(2, false))
  release()
  assert.equal(pool.pick(new Set()), 2)
  await new FlowServicePool(root).configure(2, false)
  assert.equal(pool.claimCleanup(2, epoch), undefined)
})
it('accepts only new Producer receipts for the exact session and one song', () => {
  const session = '032fdd44-eb60-4abc-a23f-c8eea20bb648'
  const id = 'f01c231f-71b8-46a3-af23-48fd0dbc5e0e'
  const data = { session, key: `${session}:user-msg-${id}`, song: `song-${id}` }
  const req = `CJ${'a'.repeat(32)}`
  assert.ok(parseSongReceipt(data, req))
  for (const bad of [
    true,
    { ...data, session: id },
    { ...data, song: 'shared' },
    { ...data, key: 'other' },
    { ...data, foo: 'bad' },
  ])
    assert.equal(parseSongReceipt(bad, req), undefined)
})

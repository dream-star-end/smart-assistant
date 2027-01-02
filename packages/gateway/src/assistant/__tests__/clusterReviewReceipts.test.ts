import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import Database from 'better-sqlite3'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import { inflight } from '../inflight.js'

const uid = '42'
const parent = 'agent:main:webchat:dm:web-root'
const otherParent = 'agent:main:webchat:dm:web-secondary'

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'cluster-review-receipts-'))
  const path = join(home, 'inbox.db')
  const inbox = new AssistantCallbackInbox(path)
  const fixture = new Database(path)
  t.after(() => {
    fixture.close()
    inbox.close()
    rmSync(home, { recursive: true, force: true })
  })
  const node = inbox.cluster.createNode(uid, { name: '质量总监', reportMode: 'direct' }).node
  function direct(run: string) {
    return `cluster-notify-${node.id}-direct_${Buffer.from(run).toString('hex')}`
  }
  function send(jobId: string, userId = uid, originSessionKey = parent) {
    inbox.enqueueCallback({
      userId,
      originSessionKey,
      jobId,
      terminalVersion: 1,
      notifyPolicy: 'quiet_pill',
      payload: { output: '岗位报告', clusterDirect: jobId.includes('-direct_') },
    })
  }
  function review(
    jobId: string,
    opts: { closed?: boolean; removed?: boolean; user?: string; source?: string } = {},
  ) {
    const record = JSON.stringify({
      state: opts.closed ? 'closed' : 'following',
      reviewJobId: jobId,
      reviewNodeId: opts.source ?? node.id,
      review: opts.removed
        ? undefined
        : { kind: 'ui', before: '顶部', after: '底部', impact: '更容易触及' },
    })
    fixture
      .prepare(`INSERT INTO assistant_cluster_outcomes(user_id,id,group_key,last_seq,record)
      VALUES(?, 'incident', 'topic:ui', 1, ?) ON CONFLICT(user_id,id) DO UPDATE SET record=excluded.record`)
      .run(opts.user ?? uid, record)
  }
  return { inbox, direct, send, node, review }
}

test('personal cluster uses only live review receipts before paging, without marking historical items read', async (t) => {
  const { inbox, direct, send, node, review } = setup(t)
  const current = direct('review')
  const legacy = direct('old-0')
  const ordinary = `cluster-notify-${node.id}-ff007788`
  send('normal-worker')
  send(ordinary)
  send(current, uid, otherParent)
  for (let i = 0; i < 65; i++) send(direct(`old-${i}`))
  send(legacy, 'other')
  assert.equal(inbox.countUnread(uid), 68)
  const prior = inbox.history(uid, Number.MAX_SAFE_INTEGER, 100)
  inbox.cluster.enableExperienceReview(uid)
  review(current)
  assert.equal(inbox.countUnread(uid), 3)
  assert.equal(inbox.countUnread(uid, parent), 2)
  assert.equal(inbox.countUnread(uid, otherParent), 1)
  assert.equal(inbox.countUnread('other'), 1)
  assert.deepEqual(
    inbox.listRecentUpdates(uid, 1).map((row) => row.jobId),
    [current],
  )
  assert.deepEqual(
    inbox.listUnreadCompleted(uid, 1, parent).map((row) => row.jobId),
    [ordinary],
  )
  const receipts = inbox.clusterReceipts(uid)
  assert.equal(receipts.length, 2)
  assert.equal(receipts[0]!.directRunId, 'review')
  assert.equal(receipts[1]!.directJobId, undefined)

  const io = {
    inbox,
    workers: async () => ({ items: [] }),
    warn: (err: unknown) => {
      throw err
    },
  } as unknown as Parameters<typeof inflight>[0]
  const result = await inflight(io, uid, new URL('http://localhost/api/assistant/inflight'))
  assert.equal(result.unreadCompletedCount, 3)
  assert.deepEqual(
    new Set(result.items.map((row) => row.jobId)),
    new Set([current, ordinary, 'normal-worker']),
  )
  assert.deepEqual(inbox.history(uid, Number.MAX_SAFE_INTEGER, 100), prior)
  assert.equal(inbox.callbackForJob(uid, legacy)?.state, 'pending')
  assert.equal(inbox.markRead(uid, current), 1)
  assert.equal(inbox.countUnread(uid), 2)
  assert.equal(inbox.clusterReceipts(uid)[0]!.state, 'read')
})

test('review replacement, return, closure and archiving stop badges immediately without cross-user leakage', (t) => {
  const { inbox, direct, send, node, review } = setup(t)
  inbox.cluster.enableExperienceReview(uid)
  const earlier = direct('early')
  const latest = direct('latest')
  send(earlier)
  send(latest)
  review(earlier)
  assert.deepEqual(
    inbox.clusterReceipts(uid).map((r) => r.directJobId),
    [earlier],
  )
  review(latest)
  review(earlier, { user: 'other' })
  assert.deepEqual(
    inbox.listUnreadCompleted(uid).map((row) => row.jobId),
    [latest],
  )
  review(latest, { removed: true })
  assert.equal(inbox.countUnread(uid), 0)
  review(latest, { closed: true })
  assert.equal(inbox.listRecentUpdates(uid).length, 0)
  review(latest, { source: 'deleted' })
  assert.equal(inbox.countUnread(uid), 0)
  review(latest)
  assert.equal(inbox.countUnread(uid), 1)
  inbox.cluster.patchNode(uid, node.id, { archived: true })
  assert.equal(inbox.countUnread(uid), 0)
  assert.equal(inbox.clusterReceipts(uid).length, 0)
  assert.equal(inbox.history(uid, Number.MAX_SAFE_INTEGER).length, 2)
})

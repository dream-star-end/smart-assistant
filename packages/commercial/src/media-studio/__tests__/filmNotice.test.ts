import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PoolClient } from 'pg'

import { FILM_NOTICE_SQL, filmCandidate } from '../filmNotice.js'
import { appendStudioEvent } from '../store.js'

const project = '11111111-2222-4333-8444-555555555555'
const nodeId = 'aaaaaaaa-0001-4000-8000-000000000001'
const runId = 'aaaaaaaa-0002-4000-8000-000000000002'
const takeId = 'aaaaaaaa-0003-4000-8000-000000000003'
const completed = { nodeId, runId, activeTakeId: takeId, status: 'succeeded' }

function fixture(final: boolean, inboxDown = false) {
  const log: { sql: string; args?: unknown[] }[] = []
  const client = {
    release() {},
    async query(sql: string, args?: unknown[]) {
      log.push({ sql, args })
      if (sql === FILM_NOTICE_SQL && inboxDown) throw Object.assign(new Error('offline'), { code: '42P01' })
      return { rows: [{ id: '42', publish_film: final }] }
    },
  } as unknown as PoolClient
  return { log, client }
}

test('only explicit worker completions identify a delivery; no archived, adopted or malformed events', () => {
  for (const type of ['workflow.cut_archived', 'compose.superseded', 'take.adopted', 'compose.failed']) {
    assert.equal(filmCandidate(type, { ...completed, takeId }), undefined)
  }
  for (const change of [{ status: 'running' }, { runId: '' }, { nodeId: null }, { activeTakeId: 'not-a-uuid' }]) {
    assert.equal(filmCandidate('workflow.node_status', { ...completed, ...change }), undefined)
  }
  assert.equal(filmCandidate('compose.done', { takeId: 'bogus' }), undefined)
})

test('ordinary node successes and progress use one event query and no inbox writes', async () => {
  const { client, log } = fixture(false)
  await appendStudioEvent(client, project, 'workflow.node_status', completed)
  await appendStudioEvent(client, project, 'compose.started')
  assert.equal(log.length, 2)
  assert.match(log[0]!.sql, /owner_kind='final'/)
  assert.equal(log[0]!.args?.[3], takeId)
  assert.doesNotMatch(log[1]!.sql, /studio_takes/)
})

test('project and workflow publications bind only ids, returning the original event id', async () => {
  for (const workflow of [true, false]) {
    const { client, log } = fixture(true)
    const id = await appendStudioEvent(client, project, workflow ? 'workflow.node_status' : 'compose.done',
      { ...(workflow ? completed : { takeId }), message: 'not for distribution' })
    assert.equal(id, '42')
    assert.deepEqual(log.slice(1).map(q => q.sql), [
      'SAVEPOINT studio_film_notice', FILM_NOTICE_SQL, 'RELEASE SAVEPOINT studio_film_notice',
    ])
    assert.deepEqual(log[2]!.args, [project, takeId, workflow ? nodeId : null, workflow ? runId : null])
    assert.match(FILM_NOTICE_SQL, /ON CONFLICT .*DO NOTHING/)
    assert.match(FILM_NOTICE_SQL, /'compose\.delivered',[\s\S]*FROM posted/)
  }
})

test('inbox failure rolls back only its savepoint, never the successful render', async () => {
  const { client, log } = fixture(true, true)
  assert.equal(await appendStudioEvent(client, project, 'compose.done', { takeId }), '42')
  assert.deepEqual(log.slice(-2).map(q => q.sql), [
    'ROLLBACK TO SAVEPOINT studio_film_notice', 'RELEASE SAVEPOINT studio_film_notice',
  ])
})

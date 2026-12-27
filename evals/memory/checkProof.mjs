// Run only in a disposable PostgreSQL cluster: pg_virtualenv -t node --import tsx evals/memory/checkProof.mjs
import assert from 'node:assert/strict'
import pg from 'pg'
import { sha256Hex } from '@openclaude/kernel'


assert.ok(process.env.PG_CLUSTER_CONF_ROOT && process.env.PGPORT, 'requires pg_virtualenv -t')
const db = new pg.Pool({max:1})
try {
  await db.query(`CREATE TEMP TABLE chat_projects
    (id text, user_id text, board_project_id text, deleted_at bigint, archived_at bigint);
  CREATE TEMP TABLE client_sessions
    (id text, user_id text, agent_id text, project_id text, messages text, created_at bigint DEFAULT 1,
     history_revision bigint DEFAULT 0, timeline_generation bigint DEFAULT 1, deleted_at bigint,
     archived_at bigint, origin_channel text);
  INSERT INTO chat_projects VALUES ('chat','c:17','board',NULL,NULL),('chat2','c:17','board',NULL,NULL);
  INSERT INTO client_sessions(id, user_id, agent_id, project_id, messages) VALUES
    ('now','c:17','main','chat','[]'),
    ('ok','c:17','main','chat','[{"role":"user","text":"old"}]'),
    ('other-project','c:17','main','chat2','[{"role":"user","text":"unrelated"}]'),
    ('other-agent','c:17','sales','chat','[{"role":"user","text":"unrelated"}]'),
    ('other-user','c:18','main','chat','[{"role":"user","text":"unrelated"}]'),
    ('large','c:17','main','chat',repeat('x',600000))`)
  const { makeSessionProofReader } = await import('../../packages/commercial/src/db/sessions/pgMemoryProof.js')
  const read = makeSessionProofReader(db)
  const req = { originId:'now', agentId:'main', project:'board',
    peers:['other-user','other-project','other-agent','ok','large','now'] }
  const result = await read('c:17', req)
  assert.deepEqual(result.grants.map(g => g.userHashes), [[sha256Hex('old')]])
  assert.equal(await read('c:18', req), null)
  assert.equal(await read('c:17', {...req, project:'not-board'}), null)
  await db.query(`UPDATE client_sessions SET messages='[{"role":"user","text":"changed"}]', history_revision=1 WHERE id='ok'`)
  const fresh = await read('c:17',req)
  assert.notEqual(result.grants[0].revision, fresh.grants[0].revision)
  assert.deepEqual(fresh.grants[0].userHashes, [sha256Hex('changed')])
  await db.query("UPDATE client_sessions SET deleted_at=10 WHERE id='ok'")
  assert.deepEqual((await read('c:17',req)).grants, [])
  await db.query("UPDATE chat_projects SET archived_at=10 WHERE id='chat'")
  assert.equal(await read('c:17',req), null)
  if (process.argv.includes('--replay')) await (await import('./masterReplay.mjs')).replay(db)
  console.log('OK · PostgreSQL temporary fixtures: project / owner / agent / edit / removal / archive')
} finally {
  await db.end()
}

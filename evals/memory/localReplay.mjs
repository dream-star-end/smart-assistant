// A public, blind, local-only first search. One cleared SQLite corpus per case;
// the model is warm but the bounded history page is not. No answer labels.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const home = await mkdtemp(join(tmpdir(), 'oc-local-recall-'))
const key = peer => 'agent:main:webchat:dm:' + peer
Object.assign(process.env, { HOME: home, OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home,
  OPENCLAUDE_SESSION_KEY: key('origin'), OC_USER_ID: '911', OC_MANAGED_AGENT_RUNTIME: '1', OPENCLAUDE_QMD_WARM_EMBED: '0' })
globalThis.fetch = async () => { throw Error('offline') }
const st = await import('@openclaude/storage')
assert.equal(st.paths.home, home)
try {
  const { retrieveSessions } = await import('../../packages/mcp-memory/src/sessionLocalRecall.js')
  const { loadLocalOnnxEmbedder } = await import('../../packages/mcp-memory/src/markdownHybridIndex.js')
  const sessionEmbedder = await loadLocalOnnxEmbedder()
  assert.ok(sessionEmbedder?.modelId.startsWith('local-onnx:multilingual-e5'))
  await sessionEmbedder.embed(['warmup'], 'query')
  const ctx = { agentId:'main', embeddingProvider:null, sessionEmbedder, pendingEmbeds:new Map() }
  const db = await st.getSessionsDb()
  await st.writeMemoryTurnPolicy(key('origin'), { allowed:true, reason:'explicit_continuity' })
  const add = db.prepare("INSERT INTO client_sessions(id,user_id,agent_id,created_at,last_at,updated_at) VALUES(?,'c:911','main',1,1,1)")
  const summary = { trials:0, embedded:0, vectors:0, withVector:0, fallback:{} }
  for await (const line of createInterface({input:process.stdin})) {
    const item = JSON.parse(line)
    const {id, retrievalQuery, history, images} = item
    assert.equal(item.gold, undefined)
    assert.ok(!images?.length)
    const docs = new Map()
    db.exec('DELETE FROM sessions_meta; DELETE FROM sessions_fts; DELETE FROM client_sessions')
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='session_local_vectors'").get())
      db.exec('DELETE FROM session_vector_pages; DELETE FROM session_local_vectors')
    add.run('origin')
    db.exec('BEGIN')
    try {
      for (const [i, doc] of history.entries()) {
        assert.deepEqual(Object.keys(doc).sort(), ['id','text'])
        const peer = 'paper' + i
        const session = key(peer)
        add.run(peer)
        await st.upsertSessionMeta({id:session,agentId:'main',peerId:peer,channel:'webchat',
          title:peer,startedAt:1,lastAt:2,turnCount:1,totalCostUSD:0})
        await st.indexTurn(session, 1, doc.text, '')
        docs.set(session,doc.id)
      }
      db.exec('COMMIT')
    } catch (err) { db.exec('ROLLBACK'); throw err }
    const result = await retrieveSessions(ctx,retrievalQuery,'main',5,async () => null)
    assert.ok(await result.valid())
    const literal = result.hits.map(h => docs.get(h.sessionId))
    assert.ok(literal.every(Boolean))
    console.log(JSON.stringify({id,literal}))
    summary.trials++
    summary.embedded += result.embedded
    summary.vectors += result.vectors
    if (result.vectors) summary.withVector++
    if (result.reason) summary.fallback[result.reason] = (summary.fallback[result.reason] ?? 0) + 1
  }
  console.error(JSON.stringify(summary))
} finally {
  await st.closeSessionsDb()
  await rm(home, {recursive:true, force:true})
}

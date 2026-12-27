// Offline smoke: real local E5 and SQLite. No credentials, provider init,
// user's HOME, or model-generated answer. Requires a local model directory.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'oc-session-eval-'))
const current = 'agent:main:webchat:dm:'
const key = `${current}here`
Object.assign(process.env, { HOME: home, OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home,
  OPENCLAUDE_SESSION_KEY: key, OC_USER_ID: '911', OC_MANAGED_AGENT_RUNTIME: '1', OPENCLAUDE_QMD_WARM_EMBED: '0' })
globalThis.fetch = async () => { throw Error('offline') }
const storage = await import('@openclaude/storage')
assert.equal(storage.paths.home, home)
try {
  const { handleSessionSearch } = await import('../../packages/mcp-memory/src/memoryTools.js')
  const { loadLocalOnnxEmbedder } = await import('../../packages/mcp-memory/src/markdownHybridIndex.js')
  const sessionEmbedder = await loadLocalOnnxEmbedder()
  assert.ok(sessionEmbedder?.modelId.startsWith('local-onnx:multilingual-e5'))
  await sessionEmbedder.embed(['offline warmup'], 'query')
  const db = await storage.getSessionsDb()
  const add = db.prepare(
    'INSERT INTO client_sessions(id,user_id,agent_id,created_at,last_at,updated_at) VALUES(?,?,?,1,1,1)')
  add.run('here', 'c:911', 'main')
  const cases = [
    ['travel', '乘飞机时优先选靠走道的位置，不坐最后一排。', '值机选座喜欢哪个座位？'],
    ['room', '住酒店时要安静，尽量远离电梯。', '订旅馆时希望房间在哪儿？'],
    ['expense', '差旅报销要附发票和行程单。', '出差的费用怎么交给财务？'],
    ['chart', '数据可视化首选蓝灰色，不用红绿对比。', '画趋势图用什么颜色？'],
  ]
  for (const [peer, content] of [...cases, ['other', cases[0][2]]]) {
    add.run(peer, peer === 'other' ? 'c:902' : 'c:911', 'main')
    await storage.upsertSessionMeta({ id: current + peer, agentId: 'main', peerId: peer, channel: 'webchat',
      title: peer, startedAt: 1, lastAt: 2, turnCount: 1, totalCostUSD: 0 })
    await storage.indexTurn(current + peer, 1, content, '')
  }
  const grant = allowed => storage.writeMemoryTurnPolicy(key, {
    allowed, reason: allowed ? 'explicit_continuity' : 'explicit_ignore',
  })
  const ctx = { agentId: 'main', embeddingProvider: null, sessionEmbedder, pendingEmbeds: new Map() }
  const run = query => handleSessionSearch(ctx, { query })
  await grant(true)
  for (const [i, [peer, , query]] of cases.entries()) {
    const { telemetry: t, content } = await run(query)
    assert.doesNotMatch(content[0].text, /• other /)
    console.log(JSON.stringify({ case: i, correct: t.topMatchKey === current + peer, mode: t.retrievalMode,
      vectors: t.sessionVectors, fallback: t.fallbackReason }))
  }
  const rows = () => db.prepare('SELECT count(*) FROM session_local_vectors').pluck().get()
  assert.equal(rows(), cases.length)
  db.prepare('UPDATE client_sessions SET deleted_at = 123 WHERE id = ?').run(cases[0][0])
  assert.equal(rows(), cases.length - 1)
  assert.doesNotMatch((await run(cases[0][2])).content[0].text, /• travel /)
  await grant(false)
  assert.equal((await run(cases[1][2])).isError, true)
  console.log(JSON.stringify({ indexed: cases.length, remaining: rows(), deleted: true, denied: true }))
} finally {
  await storage.closeSessionsDb()
  await rm(home, { recursive: true, force: true })
}

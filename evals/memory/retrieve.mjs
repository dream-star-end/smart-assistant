// Only input is public, blind JSONL. One isolated, cleared FTS corpus per question.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const home = await mkdtemp(join(tmpdir(), 'oc-public-fts-'))
Object.assign(process.env, { HOME: home, OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home })
globalThis.fetch = async () => { throw Error('offline') }
const { paths, closeSessionsDb, getSessionsDb, indexTurn, hybridSessionSearch } = await import('@openclaude/storage')
assert.equal(paths.home, home)
try {
  const db = await getSessionsDb()
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, retrievalQuery: query, history, images, gold } = JSON.parse(line)
    assert.equal(gold, undefined)
    if (images?.length) {
      console.log(JSON.stringify({ id, skipped: 'image' }))
      continue
    }
    db.exec('DELETE FROM sessions_fts')
    db.exec('BEGIN')
    try {
      for (const doc of history) await indexTurn(doc.id, 1, doc.text, '')
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    // Record both literal question and an explicit, fixed keyword rewrite.
    // The latter is not the behavior of unassisted session-search.
    const words = [...new Set(query.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [])]
    const terms = words.filter(x => !/^(and|the|that|what|when|where|who|was|were|how|date|question|with|did|for|from|have|has|had|are|does|this|you|your|would|could|which|can|most|about|not|user|please|they|their|here|only|answer)$/.test(x)).slice(0, 32)
    const result = { id }
    for (const [key, text] of [['literal', query], ['keywords', terms.join(' OR ')]]) {
      const hits = await hybridSessionSearch(text, null, 5)
      result[key] = hits.map(x => x.sessionId)
    }
    console.log(JSON.stringify(result))
  }
} finally {
  await closeSessionsDb()
  await rm(home, { recursive: true, force: true })
}

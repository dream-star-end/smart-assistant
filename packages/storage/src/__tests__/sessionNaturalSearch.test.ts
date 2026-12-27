import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

const home = await mkdtemp(join(tmpdir(), 'session-natural-search-'))
process.env.OPENCLAUDE_HOME = home
const { indexTurn, upsertSessionMeta, searchSessions, closeSessionsDb } = await import('../sessionsDb.js')
const { hybridSessionSearch } = await import('../vectorStore.js')
const { archivalAdd, archivalSearch } = await import('../archivalStore.js')
const { sessionFallbackFtsQuery } = await import('../ftsQuery.js')

after(async () => {
  await closeSessionsDb()
  await rm(home, { recursive: true, force: true })
})

const question = 'Where did I store the telescope before travelling?'
const mixed = 'Could you remind me about the 望远镜?'
async function add(agentId: string, id: string, content: string) {
  await upsertSessionMeta({
    agentId, id, peerId: id, title: id, channel: 'webchat',
    startedAt: 1, lastAt: 2, turnCount: 1, totalCostUSD: 0,
  })
  await indexTurn(id, 1, content, '')
}
before(async () => {
  await add('main', 'optics', 'The telescope is beside the garage door. 望远镜放在车库。')
  await indexTurn('optics', 2, '', 'telescope storage case')
  await add('main', 'noise', 'can you tell me about the article I have seen before?')
  await add('main', 'partial', 'I will always remember your orchid.')
  await add('main', 'exact', 'Where did I leave the orchid last month?')
  await add('main', 'ticket', 'FLEET-7192 v12.7 report_8.xlsx')
  await add('other', 'private', `${question} ${mixed}`)
})

for (const mode of ['plain', 'hybrid'] as const) {
  const search = async (query: string, agent = 'main', limit = 5) =>
    (mode === 'plain' ? await searchSessions(query, limit, agent) :
      await hybridSessionSearch(query, null, limit, agent)).map(hit => hit.sessionId)

  test(`${mode}: a scoped exact miss retries natural language, not another agent or filler words`, async () => {
    assert.deepEqual(await search(question), ['optics'])
    assert.deepEqual(await search(mixed), ['optics'])
    assert.deepEqual(await search(question, 'other'), ['private'])
    assert.deepEqual(await search(question, 'empty'), [])
  })

  test(`${mode}: exact results suppress expansion even when the page is not full`, async () => {
    assert.deepEqual(await search('Where did I leave the orchid last month?'), ['exact'])
    assert.equal((await search('telescope OR orchid', 'main', 1)).length, 1)
    assert.deepEqual(await search('the orchid OR this telescope near the ocean'), ['exact'])
    assert.deepEqual(await search('FLEET-7192'), ['ticket'])
  })

  test(`${mode}: no filler-only, short, identifier sibling or boolean broadening`, async () => {
    for (const q of [
      'What can you tell me about that?', 'Do you remember the azimuth?',
      'orchid record', 'telescope and orchid', 'orchid and telescope search',
      'blue orchid OR this telescope near the ocean',
      'Could you show me the FLEET-7193 report?', 'What was the status for v12.8?',
      'Where did I save report_9.xlsx?', 'Was my telescope marked b12e903c?',
      'Did I add this "telescope mount" to my order?', 'Where is telescope 4096?',
      'What can you tell me about the orchid NOT telescope?',
    ]) assert.deepEqual(await search(q), [], q)
  })
}

test('archive retains its literal query contract', async () => {
  await archivalAdd('main', 'telescope beside garage', 'test')
  assert.deepEqual(await archivalSearch('main', question, 5), [])
})

test('bounds and deduplicates fallback terms without emitting filler or SQL operators', () => {
  assert.equal(sessionFallbackFtsQuery('Where did I keep the lens and LENS?'), '"keep" OR "lens"')
  assert.equal(sessionFallbackFtsQuery('Can you remind me of what we talked about before?'), '')
  assert.equal(sessionFallbackFtsQuery(`When did I ask about the ${'x'.repeat(2050)}`), '')
  const long = `Tell me about ${Array.from('abcdefghijklmnopqrstuvwxyz', x => `term${x}`).join(' ')}`
  assert.equal(sessionFallbackFtsQuery(long).split(' OR ').length, 12)
})

test('a broad fallback stays bounded even for unpaginated searches; exact matches are not truncated', async () => {
  for (let i = 0; i < 85; i++) await add('bulk', `bulk-${i}`, 'dandelion')
  const q = 'When did we talk about the dandelion?'
  assert.equal((await searchSessions('dandelion', null, 'bulk')).length, 85)
  assert.equal((await searchSessions(q, null, 'bulk')).length, 80)
  const hybrid = await hybridSessionSearch(q, null, 2, 'bulk')
  assert.equal(hybrid.length, 2)
  assert.deepEqual(hybrid.map(hit => [hit.bm25Rank, hit.vecRank]), [[1, null], [2, null]])
})

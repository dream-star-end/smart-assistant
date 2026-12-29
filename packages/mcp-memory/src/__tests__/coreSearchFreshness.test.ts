import * as assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'oc-core-freshness-'))
after(() => rmSync(home, { recursive: true, force: true }))
const key = 'fixture-freshness'
Object.assign(process.env, {
  OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home, OC_MANAGED_AGENT_RUNTIME: '1',
  OPENCLAUDE_SESSION_KEY: key, OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC: '0',
  OPENCLAUDE_CORE_MEMORY_LLM_RERANK: '0',
})
const { paths, MemoryDir, writeUserProfile, writeMemoryTurnPolicy } = await import('@openclaude/storage')
assert.equal(paths.home, home)
const { handleCoreSearch } = await import('../memoryTools.js')
before(async () => {
  await writeMemoryTurnPolicy(key, { allowed: true, reason: 'on_demand_core' })
})

const old = '---\nname: fixture\ndescription: 要求\ntype: user\n---\n先举例子。'
const revised = old.replace('先举例子', '先列证据')
const file = 'choice.md'

// Perform the mutation after collecting the real snapshot, before returning
// ranks. Never dispatch an HTTP request. Check completion outside postImpl:
// the relay intentionally turns errors in the callback into lexical fallback.
async function search(agentId: string, mutate?: () => Promise<void>, offset = 0) {
  let mutated = false
  const result = await handleCoreSearch({
    agentId, query: '如何排版', deep: true, offset,
    hybridIndexOptions: { disableLocalModel: true },
    semanticOptions: {
      baseUrl: 'http://localhost', token: 'fixture',
      async postImpl(_url, _token, body) {
        const ranked = JSON.parse(body).documents.map((d: { id: string }) => ({ id: d.id, score: 0.96 }))
        if (mutate) {
          await mutate()
          mutated = true
        }
        return { statusCode: 200, body: JSON.stringify({ ok: true, ranked }) }
      },
    },
  })
  if (mutate) {
    assert.ok(mutated)
    assert.notEqual(result.isError, true)
    assert.doesNotMatch(JSON.stringify(result), /先举例子/)
  }
  return result
}

for (const action of ['edit', 'remove', 'pause', 'past-end'] as const) {
  test('Core refreshes or drops a snapshot changed during ranking without isError: ' + action, async () => {
    const agent = 'fresh-' + action
    const dir = new MemoryDir(agent)
    mkdirSync(dir.dirPath(), { recursive: true })
    const saved = await dir.write(file, old, null)
    assert.ok(saved.ok)
    if (action === 'edit') {
      // Both matches rank equally. The changed file is not the top key.
      assert.ok((await dir.write('alpha.md', old.replace('先举例子', '先给摘要'), null)).ok)
    }
    const baseline = await search(agent)
    assert.match(baseline.content[0]!.text, /先举例子/)
    if (action === 'edit') assert.match(baseline.telemetry!.topMatchKey!, /alpha\.md$/)
    const inFlight = await search(agent, async () => {
      if (action === 'edit') {
        assert.ok((await dir.write(file, revised, saved.version)).ok)
      } else if (action === 'remove') {
        const removed = await dir.removeIfVersion(file, saved.version)
        assert.ok(removed.ok && removed.removed)
      } else {
        assert.ok((await dir.changeState(file, 'pause', saved.version)).ok)
      }
    }, action === 'past-end' ? 1 : 0)
    if (action === 'edit') assert.match(inFlight.content[0]!.text, /先列证据/)
    else assert.equal(inFlight.telemetry?.outcome, 'no_match')
    const next = await search(agent)
    assert.doesNotMatch(next.content[0]!.text, /先举例子/)
    if (action === 'edit') assert.match(next.content[0]!.text, /先列证据/)
    else assert.equal(next.telemetry?.outcome, 'no_match')
  })
}

test('Core also refreshes the shared profile after ranking', async () => {
  const saved = await writeUserProfile(old)
  assert.ok(saved.ok)
  try {
    const inFlight = await search('fresh-profile', async () => {
      assert.ok((await writeUserProfile(revised, saved.version)).ok)
    })
    assert.match(inFlight.content[0]!.text, /先列证据/)
    const next = await search('fresh-profile')
    assert.match(next.content[0]!.text, /先列证据/)
    assert.doesNotMatch(next.content[0]!.text, /先举例子/)
  } finally {
    await writeUserProfile('')
  }
})

test('crossing UTC midnight rechecks only actual expiry, not the calendar snapshot', async () => {
  for (const expires of ['2027-01-01', '2026-12-31']) {
    const agentId = `midnight-${expires}`
    const dir = new MemoryDir(agentId)
    mkdirSync(dir.dirPath(), { recursive: true })
    const content = old.replace('type: user', `type: user\nexpires: ${expires}`)
    assert.ok((await dir.write(file, content, null)).ok)
    let day = '2026-12-31'
    const result = await handleCoreSearch({
      agentId, query: '如何排版', deep: true, get today() { return day },
      hybridIndexOptions: { disableLocalModel: true },
      semanticOptions: {
        baseUrl: 'http://localhost', token: 'fixture',
        async postImpl(_url, _token, body) {
          day = '2027-01-01'
          const ranked = JSON.parse(body).documents.map((d: { id: string }) => ({ id: d.id, score: 0.96 }))
          return { statusCode: 200, body: JSON.stringify({ ok: true, ranked }) }
        },
      },
    })
    assert.equal(day, '2027-01-01')
    if (day === expires) assert.match(result.content[0]!.text, /先举例子/)
    else {
      assert.notEqual(result.isError, true)
      assert.equal(result.telemetry?.outcome, 'no_match')
      assert.doesNotMatch(result.content[0]!.text, /先举例子/)
    }
  }
})

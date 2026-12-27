/**
 * OCV5-1641 | Run with node --import tsx --test <this file>.
 * The TAP diagnostic MEMORY_JOURNEY_REPORT contains one JSON object.
 * Real files, project ledger, search handlers and temporal store. Synthetic
 * input and deterministic local delivery only: NOT a blind or LLM benchmark.
 */
import * as assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { after, test } from 'node:test'
import Database from 'better-sqlite3'
import { historicalReads, recordChanges, turns, type Change, type ReadTurn, type Scope } from './memoryJourney.inputs.js'

const home = mkdtempSync(join(tmpdir(), 'oc-journey-'))
after(() => rmSync(home, { recursive: true, force: true }))
// node:test runs this file in a fresh process. Set the root before importing
// storage, then verify that no previously loaded module points outside it.
Object.assign(process.env, {
  OPENCLAUDE_HOME: home,
  OC_MEMORY_POLICY_HOME: home,
  OC_MANAGED_AGENT_RUNTIME: '1',
  OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC: '0',
  OPENCLAUDE_CORE_MEMORY_LLM_RERANK: '0',
})
const { paths, MemoryDir, ProjectMemoryLedger, ensureProjectMemoryLedger, writeMemoryTurnPolicy } =
  await import('@openclaude/storage')
assert.equal(paths.home, home)
const { handleCoreSearch, handleProjectSearch } = await import('../memoryTools.js')
const { handleFactAssert, handleFactQuery } = await import('../worldFactTools.js')
const agentId = 'journey'
const projects = {
  alpha: 'aaaaaaaa-0000-4000-8000-000000000000',
  beta: 'bbbbbbbb-0000-4000-8000-000000000000',
}
const profiles = ['incremental', 'cold', 'warm'] as const
type Profile = (typeof profiles)[number]

function setup() {
  mkdirSync(new MemoryDir(agentId).dirPath(), { recursive: true })
  const db = new Database(paths.taskboardDb)
  try {
    db.exec(`CREATE TABLE tb_project (
      id TEXT PRIMARY KEY, key TEXT, name TEXT, created_at INTEGER, updated_at INTEGER,
      context_version INTEGER DEFAULT 0
    )`)
    ensureProjectMemoryLedger(db)
    for (const [name, id] of Object.entries(projects)) {
      db.prepare('INSERT INTO tb_project VALUES (?,?,?,?,?,0)').run(id, name, name, 1, 1)
    }
  } finally { db.close() }
}

function document(change: Extract<Change, { op: 'write' }>) {
  const expiry = change.expires ? `expires: ${change.expires}\n` : ''
  return `---\nname: ${change.file}\ndescription: 交付要求\ntype: project\n${expiry}---\n${change.text}\n`
}

async function apply(scope: Scope, change: Change) {
  if (scope === 'personal') {
    const memory = new MemoryDir(agentId)
    const current = await memory.read(change.file)
    if (change.op === 'remove') {
      assert.ok(current)
      const removed = await memory.removeIfVersion(change.file, current.version)
      assert.ok(removed.ok && removed.removed)
    } else {
      const written = await memory.write(change.file, document(change), current?.version ?? null)
      assert.ok(written.ok)
      if (current) {
        // A late stale operation must not erase the just-acknowledged correction.
        const stale = await memory.removeIfVersion(change.file, current.version)
        assert.ok(!stale.ok && 'conflict' in stale)
      }
    }
    return
  }
  const db = new Database(paths.taskboardDb)
  try {
    const ledger = new ProjectMemoryLedger(db)
    const params = { projectId: projects[scope], slug: change.file, actor: 'user:default' }
    const current = ledger.getOfficial(params.projectId, change.file)
    if (change.op === 'remove') {
      assert.ok(current)
      assert.ok(ledger.deprecate({ ...params, expectedVersion: current.version }).ok)
    } else if (current) {
      const edited = await ledger.editOfficial({
        ...params, expectedVersion: current.version, expectedSha256: current.contentSha256,
        content: document(change),
      })
      assert.ok(edited.ok && edited.official.version > current.version)
      const stale = ledger.deprecate({ ...params, expectedVersion: current.version })
      assert.ok(!stale.ok && stale.error === 'version_conflict')
    } else {
      const saved = await ledger.createCandidate({ ...params, content: document(change) })
      assert.ok(saved.ok && saved.official)
    }
  } finally { db.close() }
}

// A deliberately simple mock tool accepts ONLY the excerpts returned to the
// caller, never filenames as answers, raw files, later events or the gold set.
// Ambiguous or missing fields: no output file. Read back the actual artifact.
function deliver(turn: ReadTurn, excerpts: string[], file: string): string | null {
  const lines: string[] = []
  for (const field of turn.fields) {
    const values = new Set<string>()
    for (const text of excerpts) {
      if (!text.includes(turn.subject)) continue
      for (const match of text.matchAll(/(语言|版式|色彩|日期)：([^。；\s]+)/gu)) {
        if (match[1] === field) values.add(match[2]!)
      }
    }
    if (values.size !== 1) return null
    lines.push(`${field}：${[...values][0]}`)
  }
  writeFileSync(file, lines.join('\n'), { encoding: 'utf8', flag: 'wx' })
  return readFileSync(file, 'utf8')
}

async function observe(turn: ReadTurn, profile: Profile) {
  // The first read after a write always sees the persistent index as it stood
  // on the preceding turn. A separate never-used DB is the cold-index control.
  const key = `journey-${turn.id}-${profile}`
  process.env.OPENCLAUDE_SESSION_KEY = key
  await writeMemoryTurnPolicy(key, turn.ignore
    ? { allowed: false, reason: 'explicit_ignore' }
    : { allowed: true, reason: 'explicit_continuity' })
  const common = {
    query: turn.subject, limit: 3, today: turn.today ?? '2026-05-01',
    hybridIndexOptions: {
      disableLocalModel: true,
      dbPath: join(home, profile === 'cold' ? `cold-${turn.id}.db` : 'shared.db'),
    },
  }
  const start = performance.now()
  const result = turn.scope === 'personal'
    ? await handleCoreSearch({ ...common, agentId, semanticOptions: { baseUrl: '', token: '' } })
    : await handleProjectSearch({ ...common, projectId: projects[turn.scope] })
  const retrievalMs = performance.now() - start
  const text = result.content[0]!.text
  const ranked = [...text.matchAll(/^path: (.+)$/gm)].map(match => basename(match[1]!))
  const excerpts = [...text.matchAll(/^excerpt: (.+)$/gm)].map(match => match[1]!)
  const outcome = result.telemetry?.outcome
  const artifact = !result.isError && outcome === 'hit'
    ? deliver(turn, excerpts, join(home, key + '.md'))
    : null
  return { id: turn.id, profile, outcome, ranked, retrievalMs, artifact, text }
}

type Observation = Awaited<ReturnType<typeof observe>>
async function replay() {
  const observations: Observation[] = []
  for (const turn of turns) {
    for (const change of turn.changes ?? []) await apply(turn.scope, change)
    for (const profile of profiles) observations.push(await observe(turn, profile))
  }
  return observations
}

function asOfReads() {
  const opts = { dbPath: join(home, 'temporal.db') }
  const scope = { projectId: projects.alpha, entity: 'catalog', predicate: 'edition' }
  for (const change of recordChanges) {
    const result = handleFactAssert({ ...scope, ...change }, opts)
    assert.equal(result.telemetry?.outcome, 'success')
  }
  return historicalReads.map(({ id, ...time }) => {
    const result = handleFactQuery({ ...scope, ...time }, opts)
    assert.ok(!result.isError)
    const rows: Array<{ value: string; sourceRef: string }> = JSON.parse(result.content[0]!.text).facts
    return { id, evidence: rows.map(row => [row.sourceRef, row.value]) }
  })
}

function latency(rows: Observation[]) {
  // Deliberate bypass does not count as a fast retrieval. Errors are retained.
  const ms = rows.filter(r => r.outcome !== 'denied').map(r => r.retrievalMs).sort((a, b) => a - b)
  const p = (q: number) => ms.length ? Number(ms[Math.ceil(ms.length * q) - 1]!.toFixed(2)) : null
  return { n: ms.length, p50Ms: p(0.5), p95Ms: p(0.95) }
}

test('M5 synthetic memory journey: separate retrieval, stale evidence, delivery and abstention', async t => {
  setup()
  const observations = await replay()
  const history = asOfReads()
  // No answer key is loaded before completing ALL product calls.
  const { targets, temporalTargets } = await import('./memoryJourney.gold.js')
  assert.deepEqual(turns.map(q => q.id).sort(), Object.keys(targets).sort())
  assert.deepEqual(history.map(q => q.id).sort(), Object.keys(temporalTargets).sort())

  const failures: string[] = []
  const byProfile = profiles.map(profile => {
    const rows = observations.filter(r => r.profile === profile)
    const checks = rows.map(row => {
      const gold = targets[row.id]!
      const coverage = gold.required.every(name => row.ranked.includes(name))
      const forbidden = gold.forbidden.some(word => row.text.includes(word))
      const status = row.outcome === gold.outcome
      const artifact = row.artifact === gold.artifact
      const retrieval = status && !forbidden && coverage && row.ranked.length <= 3 &&
        (gold.outcome === 'hit' || row.ranked.length === 0)
      if (!retrieval || !artifact) failures.push(`${row.id}/${profile}: retrieval=${retrieval}, delivery=${artifact}`)
      return { gold, coverage, forbidden, status, artifact }
    })
    const count = (predicate: (row: typeof checks[number]) => boolean) => checks.filter(predicate).length
    return {
      profile, latency: latency(rows),
      singleEvidenceAt3: [count(c => c.gold.required.length === 1 && c.coverage), count(c => c.gold.required.length === 1)],
      allEvidenceAt3: [count(c => c.gold.required.length > 1 && c.coverage), count(c => c.gold.required.length > 1)],
      forbiddenContent: count(c => c.forbidden),
      policyDenied: [count(c => c.gold.outcome === 'denied' && c.status), count(c => c.gold.outcome === 'denied')],
      simulatedDelivery: [count(c => c.gold.artifact !== null && c.artifact), count(c => c.gold.artifact !== null)],
      abstention: [
        count(c => c.gold.artifact === null && c.gold.outcome !== 'denied' && c.status && c.artifact),
        count(c => c.gold.artifact === null && c.gold.outcome !== 'denied'),
      ],
    }
  })
  for (const row of history) {
    if (JSON.stringify(row.evidence) !== JSON.stringify(temporalTargets[row.id])) failures.push(row.id)
  }
  t.diagnostic('MEMORY_JOURNEY_REPORT ' + JSON.stringify({
    evaluation: 'synthetic, real storage and explicit lexical search, simulated file delivery, no LLM',
    cold: 'empty search index, not cold process', warm: 'repeat on unchanged persistent index',
    incremental: 'first lookup on persistent index after turn changes',
    units: '[correct,total] per profile; profiles replay the same turns',
    turns: turns.length, byProfile, temporalReads: history.length, failures,
  }))
  assert.deepEqual(failures, [])
})

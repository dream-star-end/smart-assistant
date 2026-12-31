import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'
import Database from 'better-sqlite3'

const home = mkdtempSync(join(tmpdir(), 'oc-project-lease53-'))
const board = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const other = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const key = 'agent:test:webchat:dm:lease'
const sessionEnv = { OPENCLAUDE_SESSION_KEY: key, OC_MANAGED_AGENT_RUNTIME: '1' }
const args = { sessionEnv, query: '交付格式', hybridIndexOptions: { disableLocalModel: true } }
Object.assign(process.env, {
  OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home, OPENCLAUDE_PROJECT_ID: other,
})
const { handleProjectSearch } = await import('../memoryTools.js')
const { writeMemoryTurnPolicy, paths, ensureProjectMemoryLedger, ProjectMemoryLedger } = await import('@openclaude/storage')
const bind = (boardProjectId?: string, at?: number) => writeMemoryTurnPolicy(key, {
  allowed: true, reason: 'on_demand_session', ...(boardProjectId ? { boardProjectId } : {}),
}, at)

before(async () => {
  assert.equal(paths.home, home)
  const db = new Database(paths.taskboardDb)
  try {
    db.exec('CREATE TABLE tb_project (id TEXT PRIMARY KEY, key TEXT, name TEXT, created_at INTEGER, updated_at INTEGER, context_version INTEGER DEFAULT 0)')
    ensureProjectMemoryLedger(db)
    const ledger = new ProjectMemoryLedger(db)
    for (const [projectId, name] of [[board, 'current'], [other, 'ambient']] as const) {
      db.prepare('INSERT INTO tb_project VALUES (?,?,?,?,?,0)').run(projectId, name, name, 1, 1)
      const result = await ledger.createCandidate({
        projectId, slug: `${name}.md`, actor: 'agent:main',
        content: `---\nname: ${name}\ndescription: 交付格式\ntype: project\n---\n交付格式采用 ${name}。\n`,
      })
      assert.ok(result.ok)
    }
  } finally { db.close() }
})
beforeEach(async () => { await bind(board) })
after(() => rmSync(home, { recursive: true, force: true }))

test('a managed shell resolves the active board without a flag or ambient MCP environment', async () => {
  const r = await handleProjectSearch(args)
  assert.match(r.content[0]!.text, /current\.md/)
  assert.doesNotMatch(r.content[0]!.text, /ambient/)
  await bind()
  assert.equal((await handleProjectSearch(args)).telemetry?.policyReason, 'project_missing_id')
  const legacy = await handleProjectSearch({ ...args, projectId: board })
  assert.match(legacy.content[0]!.text, /current\.md/)
  const inherited = await handleProjectSearch({ ...args, sessionEnv: { ...sessionEnv, OPENCLAUDE_PROJECT_ID: board } })
  assert.match(inherited.content[0]!.text, /current\.md/)
  await bind(board, 1)
  assert.equal((await handleProjectSearch(args)).telemetry?.policyReason, 'project_missing_id')
})

test('an explicit or injected cross-scope ID cannot select a different ledger', async () => {
  for (const patch of [
    { projectId: other },
    { sessionEnv: { ...sessionEnv, OPENCLAUDE_PROJECT_ID: other } },
    { sessionEnv: { ...sessionEnv, OPENCLAUDE_PROJECT_ID: other }, projectId: board },
  ]) {
    const r = await handleProjectSearch({ ...args, ...patch })
    assert.equal(r.telemetry?.outcome, 'denied')
    assert.doesNotMatch(JSON.stringify(r), /ambient\.md|current\.md|交付格式/)
  }
})

for (const changed of ['expiry', 'unbound', 'rebound'] as const) {
  test(`a project search cannot return the previous board after ${changed}`, async () => {
    let mutated = false
    const r = await handleProjectSearch({
      ...args,
      hybridIndexOptions: {
        dbPath: join(home, `${changed}.db`),
        embedder: {
          modelId: 'fixture', dimensions: 384,
          async embed(input) {
            if (changed === 'expiry') await bind(board, 1)
            else await bind(changed === 'rebound' ? other : undefined)
            mutated = true
            return input.map(() => Float32Array.of(1, ...new Array(383).fill(0)))
          },
        },
      },
    })
    assert.equal(mutated, true)
    assert.equal(r.telemetry?.outcome, 'denied')
    assert.doesNotMatch(JSON.stringify(r), /ambient\.md|current\.md|交付格式/)
  })
}

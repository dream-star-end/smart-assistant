import * as assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'

const home = mkdtempSync(join(tmpdir(), 'oc-project-search-'))
process.env.OPENCLAUDE_HOME = home

const { handleCoreSearch, handleProjectSearch } = await import('../memoryTools.js')
const { ensureProjectMemoryLedger, ProjectMemoryLedger } = await import('@openclaude/storage')

const ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

test('project-search hits official ledger rows and core-search stays agent-only', async () => {
  mkdirSync(join(home, 'agents', 'main', 'memory'), { recursive: true })
  writeFileSync(
    join(home, 'agents', 'main', 'memory', 'agent-only.md'),
    '---\nname: agent\ndescription: 私人\ntype: project\n---\n私人核心记忆鼻炎\n',
  )
  const db = new Database(join(home, 'taskboard.db'))
  db.exec(`CREATE TABLE tb_project (id TEXT PRIMARY KEY, key TEXT, name TEXT, created_at INTEGER, updated_at INTEGER, context_version INTEGER DEFAULT 0)`)
  ensureProjectMemoryLedger(db)
  db.prepare(`INSERT INTO tb_project VALUES (?,?,?,?,?,0)`).run(ID, 'TEST', 'V5', Date.now(), Date.now())
  const ledger = new ProjectMemoryLedger(db)
  const created = await ledger.createCandidate({
    projectId: ID,
    slug: 'board.md',
    content: '---\nname: board\ndescription: 看板约定\ntype: project\n---\n看板表格约定\n',
    actor: 'agent:main',
  })
  assert.equal(created.ok, true)
  if (created.ok) {
    await ledger.promote({
      projectId: ID,
      candidateId: created.candidate.id,
      expectedVersion: created.candidate.version,
      actor: 'user:default',
    })
  }
  db.close()

  // Exercise scope separation without starting a machine-local ONNX model.
  // The independent cross-language test below provides its own embedder.
  const core = await handleCoreSearch({
    agentId: 'main', query: '看板表格', hybridIndexOptions: { disableLocalModel: true },
  })
  assert.match(core.content[0].text, /No safe Core memories match/)

  const project = await handleProjectSearch({ projectId: ID, query: '看板表格' })
  assert.match(project.content[0].text, /scope: project/)
  assert.match(project.content[0].text, /board\.md/)
})

test('project-search reads taskboard.db readonly with busy_timeout=5000 concurrently under active WAL write lock', async () => {
  const writer = new Database(join(home, 'taskboard.db'), { timeout: 5000 })
  writer.pragma('busy_timeout = 5000')
  writer.pragma('journal_mode = WAL')
  writer.pragma('synchronous = NORMAL')
  writer.exec('BEGIN IMMEDIATE')
  try {
    writer.prepare('UPDATE tb_project SET updated_at = ? WHERE id = ?').run(Date.now(), ID)
    const project = await handleProjectSearch({ projectId: ID, query: '看板表格' })
    assert.equal(project.isError, undefined)
    assert.match(project.content[0].text, /board\.md/)
  } finally {
    writer.exec('COMMIT')
    // Readonly handle in handleProjectSearch must already be closed so checkpoint is not blocked.
    const ckpt = writer.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>
    assert.equal(ckpt[0]?.busy, 0)
    writer.close()
  }
})

test('project-search resumes long official files across CLI-sized opens and preserves cross-language recall', async () => {
  const projectId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const db = new Database(join(home, 'taskboard.db'))
  try {
    db.prepare('INSERT INTO tb_project VALUES (?,?,?,?,?,0)').run(projectId, 'RESUME', 'Test', Date.now(), Date.now())
    const ledger = new ProjectMemoryLedger(db)
    const sections = Array.from({ length: 27 }, (_, i) => `## 章节 ${i}\n工程资料 ${i}`)
    sections.push('## 出行\n电动汽车使用充电站')
    const created = await ledger.createCandidate({
      projectId, slug: 'long.md', actor: 'agent:main',
      content: `---\nname: long\ndescription: 资料\ntype: project\n---\n${sections.join('\n')}`,
    })
    assert.ok(created.ok)
    const promoted = await ledger.promote({
      projectId, candidateId: created.candidate.id,
      expectedVersion: created.candidate.version, actor: 'user:default',
    })
    assert.ok(promoted.ok)
  } finally {
    db.close()
  }
  const batches: number[] = []
  const embedder = {
    modelId: 'mock:project-checkpoint', dimensions: 384,
    async embed(texts: string[], kind: 'document' | 'query') {
      if (kind === 'document') {
        batches.push(texts.length)
        if (batches.length === 2) throw new Error('interrupted batch')
      }
      return texts.map(text => {
        const vector = new Float32Array(384)
        vector[kind === 'query' || text.includes('电动汽车') ? 0 : 1] = 1
        return vector
      })
    },
  }
  const args = {
    projectId, query: 'electric vehicle charging',
    hybridIndexOptions: { dbPath: join(home, 'project-resume.db'), embedder },
  }
  const first = await handleProjectSearch({ ...args, query: '工程资料' })
  assert.match(first.content[0].text, /long\.md/)
  assert.equal(first.telemetry?.fallbackReason, 'document_embedding_failed')
  const second = await handleProjectSearch(args)
  assert.match(second.content[0].text, /电动汽车/)
  assert.equal(second.telemetry?.retrievalMode, 'semantic')
  assert.equal(second.telemetry?.qmd?.embeddedChunks, 5)
  const warm = await handleProjectSearch(args)
  assert.match(warm.content[0].text, /电动汽车/)
  assert.equal(warm.telemetry?.qmd?.embeddedChunks, 0)
  assert.deepEqual(batches, [24, 5, 5])
})

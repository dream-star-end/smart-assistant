/**
 * Project memory files are carriers; injection requires matching ledger hash.
 * Candidate creation auto-promotes, so most cases here assert the one-step path.
 * Run: npx tsx --test packages/storage/src/__tests__/projectMemoryDir.test.ts
 */
import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import Database from 'better-sqlite3'

const testHome = await mkdtemp(join(tmpdir(), 'oc-pmem-'))
process.env.OPENCLAUDE_HOME = testHome

const { ProjectMemoryDir, sha256Hex } = await import('../projectMemoryDir.js')
const {
  AUTO_PROMOTE_ACTOR,
  ProjectMemoryLedger,
  ensureProjectMemoryLedger,
  officialManifestSha256,
} = await import('../projectMemoryLedger.js')
const {
  ProjectSkillLedger,
  loadProjectSkillFileMap,
  openProjectSkillLedgerDb,
} = await import('../projectSkillLedger.js')

const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function memoryBody(name: string, extra = '项目约定用表格。'): string {
  return `---\nname: ${name}\ndescription: 项目约定\ntype: project\n---\n${extra}\n`
}

describe('ProjectMemoryDir tamper gate', () => {
  it('skips official files whose hash does not match the ledger', async () => {
    const dir = new ProjectMemoryDir(ID)
    const content = memoryBody('约定')
    const written = await dir.writeCandidate('notes.md', content)
    assert.equal(written.ok, true)
    if (!written.ok) return
    const copied = await dir.copyCandidateToOfficial('notes.md', 'notes.md', written.sha256)
    assert.equal(copied.ok, true)
    const ok = await dir.renderOfficialIndex(
      [{ slug: 'notes.md', contentSha256: written.sha256, name: '约定', description: '项目约定' }],
      8000,
      80,
    )
    assert.ok(ok)
    assert.match(ok ?? '', /notes\.md/)

    await mkdir(dir.officialDir(), { recursive: true })
    await writeFile(dir.officialFile('notes.md'), memoryBody('约定', 'agent tampered this file'), 'utf8')
    const after = await dir.renderOfficialIndex(
      [{ slug: 'notes.md', contentSha256: written.sha256, name: '约定', description: '项目约定' }],
      8000,
      80,
    )
    assert.equal(after, null)
  })

  it('does not inject a file that only exists on disk with no ledger row', async () => {
    const dir = new ProjectMemoryDir(ID)
    await mkdir(dir.officialDir(), { recursive: true })
    await writeFile(dir.officialFile('ghost.md'), memoryBody('ghost'), 'utf8')
    const rendered = await dir.renderOfficialIndex([], 8000, 80)
    assert.equal(rendered, null)
  })
})

describe('candidate hash filenames (B5)', () => {
  it('v1→v2→v3 rewrite keeps every prior candidate readable', async () => {
    const db = new Database(':memory:')
    ensureProjectMemoryLedger(db)
    const ledger = new ProjectMemoryLedger(db)
    const pid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const v1 = await ledger.createCandidate({
      projectId: pid,
      slug: 'notes.md',
      content: memoryBody('约定', 'v1'),
      actor: 'agent:a',
    })
    assert.equal(v1.ok, true)
    if (!v1.ok) return
    const v2 = await ledger.createCandidate({
      projectId: pid,
      slug: 'notes.md',
      content: memoryBody('约定', 'v2'),
      actor: 'agent:b',
    })
    assert.equal(v2.ok, true)
    if (!v2.ok) return
    const v3 = await ledger.createCandidate({
      projectId: pid,
      slug: 'notes.md',
      content: memoryBody('约定', 'v3'),
      actor: 'agent:c',
    })
    assert.equal(v3.ok, true)
    if (!v3.ok) return
    assert.notEqual(v1.candidate.file, v2.candidate.file)
    assert.notEqual(v2.candidate.file, v3.candidate.file)
    const dir = new ProjectMemoryDir(pid)
    const r1 = await dir.readCandidate(v1.candidate.file, v1.candidate.contentSha256)
    const r2 = await dir.readCandidate(v2.candidate.file, v2.candidate.contentSha256)
    const r3 = await dir.readCandidate(v3.candidate.file, v3.candidate.contentSha256)
    assert.ok(r1 && r2 && r3)
    // Auto-promotion makes v3 the live content, so re-proposing v2 is a rewrite
    // back to those bytes (last writer wins), not a deduplicated replay.
    assert.equal(ledger.getOfficial(pid, 'notes.md')?.contentSha256, v3.candidate.contentSha256)
    const again = await ledger.createCandidate({
      projectId: pid,
      slug: 'notes.md',
      content: memoryBody('约定', 'v2'),
      actor: 'agent:b',
    })
    assert.equal(again.ok, true)
    if (again.ok) {
      assert.equal(again.autoPromoted, true)
      assert.equal(again.official?.contentSha256, v2.candidate.contentSha256)
    }
  })

  it('replaying one idempotency key writes a single candidate', async () => {
    const db = new Database(':memory:')
    ensureProjectMemoryLedger(db)
    const ledger = new ProjectMemoryLedger(db)
    const pid = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const input = {
      projectId: pid,
      slug: 'notes.md',
      content: memoryBody('约定', 'once'),
      actor: 'agent:a',
      idempotencyKey: 'autodream:attempt-1:notes.md',
    }
    const first = await ledger.createCandidate(input)
    const replay = await ledger.createCandidate(input)
    assert.equal(first.ok && replay.ok, true)
    if (!first.ok || !replay.ok) return
    assert.equal(replay.candidate.id, first.candidate.id)
    assert.equal(ledger.listCandidates(pid).length, 1)
    assert.equal(replay.official?.contentSha256, first.official?.contentSha256)
  })
})

describe('ProjectMemoryLedger', () => {
  it('Auto-Dream respects a corrected or withdrawn slug even when the proposal and generated expiry change', async () => {
    const db = new Database(':memory:')
    try {
      ensureProjectMemoryLedger(db)
      const ledger = new ProjectMemoryLedger(db)
      const dir = new ProjectMemoryDir(ID)
      const slug = 'dream-style.md'
      const input = {
        projectId: ID, slug, actor: 'agent:main', auto: true, today: '2098-01-01',
        content: memoryBody('报告格式', '旧版表格'), idempotencyKey: 'autodream:first',
      }
      const initial = await ledger.createCandidate(input)
      assert.ok(initial.ok && initial.autoPromoted && initial.official)
      const old = await dir.readOfficial(slug, initial.official.contentSha256)
      assert.ok(old)
      const edit = await ledger.editOfficial({
        projectId: ID, slug, actor: 'user:default', expectedVersion: initial.official.version,
        expectedSha256: old.sha256, content: old.content.replace('旧版表格', '仅用列表'),
      })
      assert.ok(edit.ok)
      const revised = { ...input, today: '2098-01-02', content: memoryBody('报告格式', '再次建议表格'), idempotencyKey: 'autodream:next' }
      for (const proposal of [input, revised]) {
        const replay = await ledger.createCandidate(proposal)
        assert.ok(replay.ok && replay.alreadyOfficial && !replay.autoPromoted)
        assert.deepEqual(ledger.getOfficial(ID, slug), edit.official)
      }
      assert.match((await dir.renderOfficialIndex(ledger.listOfficial(ID)))!, /仅用列表/)
      const withdrawn = ledger.deprecate({ projectId: ID, slug, actor: 'user:default', expectedVersion: edit.official.version })
      assert.ok(withdrawn.ok)
      const retry = await ledger.createCandidate(revised)
      assert.ok(retry.ok && retry.alreadyOfficial && !retry.autoPromoted && !retry.official)
      assert.deepEqual(ledger.getOfficial(ID, slug), withdrawn.official)
      assert.equal(ledger.listCandidates(ID).length, 2)
      assert.equal(await dir.renderOfficialIndex(ledger.listOfficial(ID, { includeDeprecated: true })), null)
      const other = await ledger.createCandidate({ ...revised, projectId: '77777777-7777-4777-8777-777777777777' })
      assert.ok(other.ok && other.autoPromoted)
      assert.ok(ledger.restoreDeprecated(ID, slug, 'user:default').ok)
      assert.match((await dir.renderOfficialIndex(ledger.listOfficial(ID)))!, /仅用列表/)
    } finally {
      db.close()
    }
  })

  it('a foreground write winning during Auto-Dream staging protects both the file and a tombstone without a file', async () => {
    const db = new Database(':memory:')
    const original = ProjectMemoryDir.prototype.copyCandidateToOfficial
    try {
      ensureProjectMemoryLedger(db)
      const ledger = new ProjectMemoryLedger(db)
      const dir = new ProjectMemoryDir(ID)
      for (const tombstone of [false, true]) {
        const slug = tombstone ? 'dream-race-missing.md' : 'dream-race.md'
        const key = { projectId: ID, slug }
        const content = memoryBody('前台', '人工选择')
        // Interleave after the candidate was checked but before publication.
        ProjectMemoryDir.prototype.copyCandidateToOfficial = async function (...args) {
          ProjectMemoryDir.prototype.copyCandidateToOfficial = original
          const foreground = await ledger.createCandidate({ ...key, actor: 'user:default', content })
          assert.ok(foreground.ok && foreground.official)
          if (tombstone) {
            assert.ok(ledger.deprecate({ ...key, actor: 'user:default', expectedVersion: foreground.official.version }).ok)
            await rm(dir.officialFile(slug))
          }
          return original.apply(this, args)
        }
        const proposal = await ledger.createCandidate({ ...key, actor: 'agent:main', auto: true, content: memoryBody('后台') })
        assert.ok(proposal.ok && proposal.alreadyOfficial && !proposal.autoPromoted)
        const winner = ledger.getOfficial(ID, slug)
        assert.equal(winner?.contentSha256, sha256Hex(content))
        assert.equal(winner?.deprecated, tombstone)
        assert.equal((await dir.readOfficial(slug, sha256Hex(content)))?.content, tombstone ? undefined : content)
        assert.equal(await dir.readOfficial(slug, proposal.candidate.contentSha256), null)
      }
    } finally {
      ProjectMemoryDir.prototype.copyCandidateToOfficial = original
      db.close()
    }
  })

  it('a failed background COMMIT leaves no orphan blocking an add-only retry', async () => {
    const db = new Database(':memory:')
    try {
      ensureProjectMemoryLedger(db)
      const ledger = new ProjectMemoryLedger(db)
      const input = { projectId: ID, slug: 'dream-failed.md', actor: 'agent:main', auto: true, content: memoryBody('重试') }
      db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE allowed (id INTEGER PRIMARY KEY);
        CREATE TABLE deferred_check (id INTEGER REFERENCES allowed(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER fail_commit AFTER INSERT ON tb_project_memory_official
        BEGIN INSERT INTO deferred_check (id) VALUES (1); END;
      `)
      await assert.rejects(ledger.createCandidate(input), /FOREIGN KEY constraint failed/)
      assert.equal(ledger.getOfficial(ID, input.slug), null)
      db.prepare('INSERT INTO allowed VALUES (1)').run()
      const retry = await ledger.createCandidate(input)
      assert.ok(retry.ok && retry.autoPromoted && retry.official)
      assert.equal(retry.official.version, 1)
    } finally {
      db.close()
    }
  })

  it('editing cannot overwrite unverified bytes or change expiration metadata', async () => {
    const db = new Database(':memory:')
    try {
      ensureProjectMemoryLedger(db)
      const ledger = new ProjectMemoryLedger(db)
      const dir = new ProjectMemoryDir(ID)
      const slug = 'edit-test.md'
      const content = memoryBody('报告格式').replace('type: project', 'type: project\nexpires: 2099-12-31')
      const initial = await ledger.createCandidate({ projectId: ID, slug, actor: 'agent:a', content })
      assert.ok(initial.ok && initial.official)
      const edit = {
        projectId: ID, slug, actor: 'user:default', expectedVersion: initial.official.version,
        expectedSha256: initial.official.contentSha256, content: content.replace('项目约定用表格。', '请改用列表。'),
      }
      for (const bad of [
        edit.content.replace('2099-12-31', '2100-01-01'),
        edit.content.replace('请改用列表。', '  '),
        edit.content + '\u200b',
      ]) {
        assert.equal((await ledger.editOfficial({ ...edit, content: bad })).ok, false)
      }
      const mismatch = 'unverified changes\n'
      await writeFile(dir.officialFile(slug), mismatch)
      assert.deepEqual(await ledger.editOfficial(edit), { ok: false, error: 'version_conflict' })
      assert.equal((await dir.readOfficial(slug, sha256Hex(mismatch)))?.content, mismatch)
      assert.deepEqual(ledger.getOfficial(ID, slug), initial.official)
      assert.equal(ledger.listCandidates(ID).length, 1)
    } finally {
      db.close()
    }
  })

  it('a deferred constraint failure at COMMIT restores the prior official revision and audit rows', async () => {
    const db = new Database(':memory:')
    try {
      ensureProjectMemoryLedger(db)
      const ledger = new ProjectMemoryLedger(db)
      const dir = new ProjectMemoryDir(ID)
      const slug = 'commit-error.md'
      const content = memoryBody('回滚')
      const initial = await ledger.createCandidate({ projectId: ID, slug, actor: 'agent:a', content })
      assert.ok(initial.ok && initial.official)
      db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE allowed (id INTEGER PRIMARY KEY);
        CREATE TABLE deferred_check (id INTEGER REFERENCES allowed(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER fail_commit AFTER UPDATE ON tb_project_memory_official
        BEGIN INSERT INTO deferred_check (id) VALUES (1); END;
      `)
      const edit = {
        projectId: ID, slug, actor: 'user:default', expectedVersion: initial.official.version,
        expectedSha256: initial.official.contentSha256, content: memoryBody('回滚', '新约定'),
      }
      await assert.rejects(ledger.editOfficial(edit), /FOREIGN KEY constraint failed/)
      assert.deepEqual(ledger.getOfficial(ID, slug), initial.official)
      assert.equal(ledger.listCandidates(ID).length, 1)
      assert.equal(db.prepare('SELECT * FROM tb_project_memory_event').all().length, 2)
      assert.equal((await dir.readOfficial(slug, edit.expectedSha256))?.content, content)
      db.prepare('INSERT INTO allowed VALUES (1)').run()
      const retried = await ledger.editOfficial(edit)
      assert.ok(retried.ok)
      assert.equal(retried.official.version, edit.expectedVersion + 1)
    } finally {
      db.close()
    }
  })

  it('creating a candidate promotes it in one step and audits both events', async () => {
    const db = new Database(':memory:')
    ensureProjectMemoryLedger(db)
    const ledger = new ProjectMemoryLedger(db)
    const created = await ledger.createCandidate({
      projectId: ID,
      slug: 'auto.md',
      content: memoryBody('自动', 'no human hop'),
      actor: 'agent:stage-implement',
      sourceAgent: 'stage-implement',
      sourceSession: 'sess-auto',
    })
    assert.equal(created.ok, true)
    if (!created.ok) return
    assert.equal(created.autoPromoted, true)
    assert.equal(created.candidate.status, 'promoted')

    // No promote() call anywhere above: the memory is already injectable.
    const official = ledger.listOfficial(ID)
    assert.deepEqual(
      official.map((r) => r.slug),
      ['auto.md'],
    )
    assert.equal(official[0]?.contentSha256, created.candidate.contentSha256)
    assert.equal(official[0]?.version, 1)

    const events = db
      .prepare(
        `SELECT action, actor FROM tb_project_memory_event WHERE project_id = ? AND slug = ?`,
      )
      .all(ID, 'auto.md') as Array<{ action: string; actor: string }>
    assert.deepEqual(
      events.map((e) => e.action).sort(),
      ['create_candidate', 'promote'],
    )
    assert.equal(events.find((e) => e.action === 'create_candidate')?.actor, 'agent:stage-implement')
    assert.equal(events.find((e) => e.action === 'promote')?.actor, AUTO_PROMOTE_ACTOR)
  })

  it('same-slug rewrite wins and leaves a conflict trail; promote stays idempotent', async () => {
    const db = new Database(':memory:')
    ensureProjectMemoryLedger(db)
    const ledger = new ProjectMemoryLedger(db)
    const a = await ledger.createCandidate({
      projectId: ID,
      slug: 'notes.md',
      content: memoryBody('约定', 'v1'),
      actor: 'agent:stage-implement',
      sourceAgent: 'stage-implement',
      sourceSession: 'sess-1',
    })
    assert.equal(a.ok, true)
    if (!a.ok) return
    assert.equal(a.official?.version, 1)

    // The old two-stage clients keep working: promote on a live candidate is a no-op.
    for (const expectedVersion of [a.candidate.version, 0]) {
      const again = await ledger.promote({
        projectId: ID,
        candidateId: a.candidate.id,
        expectedVersion,
        actor: 'user:default',
      })
      assert.equal(again.ok, true, JSON.stringify(again))
      if (again.ok) {
        assert.equal(again.idempotent, true)
        assert.equal(again.official.contentSha256, a.candidate.contentSha256)
      }
    }

    const b = await ledger.createCandidate({
      projectId: ID,
      slug: 'notes.md',
      content: memoryBody('约定', 'v2 different'),
      actor: 'agent:stage-design',
      sourceAgent: 'stage-design',
    })
    assert.equal(b.ok, true)
    if (!b.ok) return
    assert.equal(b.candidate.status, 'promoted')
    assert.notEqual(b.candidate.contentSha256, a.candidate.contentSha256)
    // Last writer wins, version chain continues, and the collision is still audited.
    const live = ledger.getOfficial(ID, 'notes.md')
    assert.equal(live?.contentSha256, b.candidate.contentSha256)
    assert.equal(live?.version, 2)
    const conflicts = db
      .prepare(
        `SELECT COUNT(*) AS n FROM tb_project_memory_event
         WHERE project_id = ? AND slug = ? AND action = 'conflict'`,
      )
      .get(ID, 'notes.md') as { n: number }
    assert.equal(conflicts.n, 1)

    const idem = await ledger.createCandidate({
      projectId: ID,
      slug: 'notes.md',
      content: memoryBody('约定', 'v2 different'),
      actor: 'agent:stage-design',
      idempotencyKey: 'auto:1:notes.md',
    })
    assert.equal(idem.ok, true)
    if (idem.ok) {
      assert.equal(idem.alreadyOfficial, true)
      assert.equal(ledger.getOfficial(ID, 'notes.md')?.version, 2)
    }
  })

  it('does not resurrect content the user deprecated', async () => {
    const db = new Database(':memory:')
    ensureProjectMemoryLedger(db)
    const ledger = new ProjectMemoryLedger(db)
    const pid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const body = memoryBody('撤销过的', 'stale fact')
    const first = await ledger.createCandidate({
      projectId: pid,
      slug: 'revoked.md',
      content: body,
      actor: 'agent:main',
    })
    assert.equal(first.ok, true)
    if (!first.ok || !first.official) return
    const dropped = ledger.deprecate({
      projectId: pid,
      slug: 'revoked.md',
      expectedVersion: first.official.version,
      actor: 'user:default',
    })
    assert.equal(dropped.ok, true)

    const retry = await ledger.createCandidate({
      projectId: pid,
      slug: 'revoked.md',
      content: body,
      actor: 'agent:main',
    })
    assert.equal(retry.ok, true)
    if (!retry.ok) return
    assert.equal(retry.autoPromoted, false)
    assert.equal(retry.candidate.status, 'pending')
    assert.equal(ledger.getOfficial(pid, 'revoked.md')?.deprecated, true)
    assert.equal(ledger.listOfficial(pid).length, 0)

    // Genuinely new content for the same slug is still allowed to take over.
    const revised = await ledger.createCandidate({
      projectId: pid,
      slug: 'revoked.md',
      content: memoryBody('撤销过的', 'fresh fact'),
      actor: 'agent:main',
    })
    assert.equal(revised.ok, true)
    if (revised.ok) assert.equal(revised.autoPromoted, true)
    assert.equal(ledger.listOfficial(pid).length, 1)
  })

  it('expired and deprecated official rows are not injectable', async () => {
    const db = new Database(':memory:')
    ensureProjectMemoryLedger(db)
    const ledger = new ProjectMemoryLedger(db)
    const dir = new ProjectMemoryDir(ID)
    const created = await ledger.createCandidate({
      projectId: ID,
      slug: 'old.md',
      content: '---\nname: old\ndescription: gone\ntype: project\nexpires: 2000-01-01\n---\n历史事实\n',
      actor: 'agent:main',
    })
    assert.equal(created.ok, true)
    if (!created.ok) return
    const promoted = await ledger.promote({
      projectId: ID,
      candidateId: created.candidate.id,
      expectedVersion: created.candidate.version,
      actor: 'user:default',
    })
    assert.equal(promoted.ok, true)
    if (!promoted.ok) return
    const expired = await dir.renderOfficialIndex(
      ledger.listOfficial(ID).map((r) => ({
        slug: r.slug,
        contentSha256: r.contentSha256,
        expires: r.expires,
        deprecated: r.deprecated,
      })),
      8000,
      80,
      { today: '2026-08-24' },
    )
    assert.equal(expired, null)

    const live = await ledger.createCandidate({
      projectId: ID,
      slug: 'live.md',
      content: memoryBody('live'),
      actor: 'agent:main',
    })
    assert.equal(live.ok, true)
    if (!live.ok) return
    const liveP = await ledger.promote({
      projectId: ID,
      candidateId: live.candidate.id,
      expectedVersion: live.candidate.version,
      actor: 'user:default',
    })
    assert.equal(liveP.ok, true)
    if (!liveP.ok) return
    const dep = ledger.deprecate({
      projectId: ID,
      slug: 'live.md',
      expectedVersion: liveP.official.version,
      actor: 'user:default',
    })
    assert.equal(dep.ok, true)
    const after = await dir.renderOfficialIndex(
      ledger.listOfficial(ID, { includeDeprecated: true }).map((r) => ({
        slug: r.slug,
        contentSha256: r.contentSha256,
        expires: r.expires,
        deprecated: r.deprecated,
      })),
    )
    assert.equal(after, null)
    assert.ok(officialManifestSha256(ledger.listOfficial(ID)).length === 64)
    assert.equal(sha256Hex('x').length, 64)
  })
})

describe('taskboard.db SQLite concurrency hardening (ProjectSkillLedger & ProjectMemoryLedger)', () => {
  it('openProjectSkillLedgerDb configures WAL + synchronous=NORMAL + busy_timeout=5000 and loadProjectSkillFileMap closes its readonly handle under write contention', () => {
    const db = openProjectSkillLedgerDb() as unknown as Database.Database
    try {
      assert.equal(db.pragma('busy_timeout', { simple: true }), 5000)
      assert.equal(db.pragma('journal_mode', { simple: true }), 'wal')
      assert.equal(db.pragma('synchronous', { simple: true }), 1)
      assert.equal(db.pragma('foreign_keys', { simple: true }), 1)

      const ledger = new ProjectSkillLedger(db)
      ledger.replaceActive(
        ID,
        [{ name: 'alpha-skill', files: [{ relativePath: 'SKILL.md', sha256: 'a'.repeat(64) }], treeSha256: 'b'.repeat(64) }],
        'user:test',
      )

      // Hold a write transaction on the writer handle while readonly loader reads under WAL.
      db.exec('BEGIN IMMEDIATE')
      try {
        const map = loadProjectSkillFileMap(ID)
        assert.equal(map.get('alpha-skill')?.get('SKILL.md'), 'a'.repeat(64))
      } finally {
        db.exec('COMMIT')
      }

      // After loadProjectSkillFileMap returns, its owned readonly handle is closed so TRUNCATE checkpoint is unblocked.
      const ckpt = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>
      assert.equal(ckpt[0]?.busy, 0)
    } finally {
      db.close()
    }
  })

  it('ProjectMemoryLedger reject/deprecate use atomic immediate transactions without SQLITE_BUSY', async () => {
    const db = openProjectSkillLedgerDb() as unknown as Database.Database
    try {
      ensureProjectMemoryLedger(db)
      const ledger = new ProjectMemoryLedger(db)
      const c1 = await ledger.createCandidate({
        projectId: ID,
        slug: 'tx-atomic.md',
        content: memoryBody('tx-atomic'),
        actor: 'agent:main',
      })
      assert.equal(c1.ok, true)
      if (!c1.ok || !c1.official) return
      const dep = ledger.deprecate({
        projectId: ID,
        slug: 'tx-atomic.md',
        expectedVersion: c1.official.version,
        actor: 'user:test',
      })
      assert.equal(dep.ok, true)
      const events = db
        .prepare("SELECT action FROM tb_project_memory_event WHERE project_id = ? AND slug = 'tx-atomic.md' ORDER BY rowid")
        .all(ID) as Array<{ action: string }>
      assert.ok(events.some((e) => e.action === 'deprecate'))
    } finally {
      db.close()
    }
  })
})

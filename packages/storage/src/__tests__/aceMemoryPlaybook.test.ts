import * as assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import Database from 'better-sqlite3'
import {
  computeMemoryAceRankDelta,
  computeMemoryAceScoreMultiplier,
  createDualTemporalMemoryStore,
  createMemoryDirForAgentDir,
  defaultOcp07MemoryDbPath,
  parseMemoryAceMeta,
  parseMemoryFrontmatter,
  upsertMemoryFrontmatterFields,
} from '../index.js'

const tempRoot = mkdtempSync(join(tmpdir(), 'oc-ace-storage-'))
after(() => rmSync(tempRoot, { recursive: true, force: true }))

describe('ACE Playbook frontmatter & MemoryDir integration', () => {
  it('parses ACE fields, scores ranking deltas/multipliers, and patches frontmatter without altering body', () => {
    const raw = [
      '---',
      'name: Deploy Playbook',
      'description: Blue-green cutover checklist',
      'type: project',
      'helpful_count: 3',
      'harmful_count: 1',
      '---',
      '# Exact Body',
      '',
      'Line 1 with special chars: `foo` & 中文.',
      'Line 2 preserved verbatim.',
      '',
    ].join('\n')

    const parsed = parseMemoryFrontmatter(raw)
    const ace = parseMemoryAceMeta(parsed.fm)
    assert.equal(ace.helpfulCount, 3)
    assert.equal(ace.harmfulCount, 1)
    assert.equal(ace.status, 'active')
    assert.ok(computeMemoryAceRankDelta(ace) > 0)
    assert.ok(computeMemoryAceScoreMultiplier(ace) > 1)

    const patched = upsertMemoryFrontmatterFields(raw, {
      helpful_count: 4,
      last_used_at: '2026-12-21T00:00:00.000Z',
      status: 'superseded',
      superseded_by: 'deploy-v2',
    })
    const reParsed = parseMemoryFrontmatter(patched)
    assert.equal(reParsed.body, parsed.body)
    const nextAce = parseMemoryAceMeta(reParsed.fm)
    assert.equal(nextAce.helpfulCount, 4)
    assert.equal(nextAce.status, 'superseded')
    assert.equal(nextAce.supersededBy, 'deploy-v2')
    assert.ok(computeMemoryAceRankDelta(nextAce) < -500)
    assert.ok(computeMemoryAceScoreMultiplier(nextAce) < 0.5)
  })

  it('MemoryDir.applyAceDelta enforces CAS, preserves body, and ranks readonly injection by ACE priority', async () => {
    const agentDir = join(tempRoot, 'agent-ace')
    const memDirPath = join(agentDir, 'memory')
    mkdirSync(memDirPath, { recursive: true })
    const mem = createMemoryDirForAgentDir(agentDir, 'main')

    const bodyKeep = 'Immutable technical evidence body.\nLine 2.\n'
    writeFileSync(
      join(memDirPath, 'old-bad.md'),
      `---\nname: Bad Rule\ndescription: Caused failures\ntype: feedback\nharmful_count: 4\nhelpful_count: 1\n---\n${bodyKeep}`,
    )
    writeFileSync(
      join(memDirPath, 'superseded-note.md'),
      `---\nname: Old Spec\ndescription: Replaced spec\ntype: project\nstatus: superseded\nsuperseded_by: good-rule\n---\n${bodyKeep}`,
    )
    writeFileSync(
      join(memDirPath, 'good-rule.md'),
      `---\nname: Proven Rule\ndescription: High hit rate\ntype: feedback\nhelpful_count: 5\n---\n${bodyKeep}`,
    )
    writeFileSync(
      join(agentDir, 'MEMORY.md'),
      [
        '<!-- oc-memdir-index v1 -->',
        '- [Bad Rule](memory/old-bad.md) — Caused failures',
        '- [Old Spec](memory/superseded-note.md) — Replaced spec',
        '- [Proven Rule](memory/good-rule.md) — High hit rate',
        '',
      ].join('\n'),
    )

    const injected = await mem.renderForInjectionReadonly(4096, 50)
    assert.ok(injected)
    const lines = injected.split('\n')
    assert.match(lines[0]!, /Proven Rule/)
    assert.match(lines[1]!, /Bad Rule/)
    assert.match(lines[2]!, /Old Spec/)

    // CAS update increments helpful_count and preserves body verbatim
    const before = await mem.read('good-rule.md')
    assert.ok(before)
    const res = await mem.applyAceDelta('good-rule.md', {
      deltaHelpful: 2,
      lastUsedAt: '2026-12-21T10:00:00.000Z',
      expectedVersion: before.version,
    })
    assert.equal(res.ok, true)
    if (res.ok) {
      assert.equal(res.ace?.helpfulCount, 7)
    }
    const afterRaw = readFileSync(join(memDirPath, 'good-rule.md'), 'utf8')
    assert.equal(parseMemoryFrontmatter(afterRaw).body, bodyKeep)

    // Stale CAS fails cleanly
    const stale = await mem.applyAceDelta('good-rule.md', {
      deltaHelpful: 1,
      expectedVersion: before.version,
    })
    assert.equal(stale.ok, false)

    // Forbidden target rejected
    const forbidden = await mem.applyAceDelta('user.md', { deltaHelpful: 1 })
    assert.equal(forbidden.ok, false)
  })

  it('exports defaultOcp07MemoryDbPath and handles backdated supersede safely', () => {
    assert.equal(defaultOcp07MemoryDbPath('/tmp/home'), '/tmp/home/ocp07-memory.db')
    const db = new Database(':memory:')
    try {
      const facts = createDualTemporalMemoryStore(db)
      const f1 = facts.assertFact({
        namespace: 'project:p1',
        entityKey: 'model',
        predicate: 'best',
        value: 'v1',
        validFrom: 200,
      })
      const f2 = facts.assertFact({
        namespace: 'project:p1',
        entityKey: 'model',
        predicate: 'best',
        value: 'v2',
        validFrom: 150,
      })
      const hist = facts.getHistory('project:p1', 'model', 'best')
      assert.equal(hist.length, 2)
      assert.equal(hist[0]!.factId, f1.factId)
      assert.equal(hist[0]!.supersededBy, f2.factId)
      assert.equal(hist[0]!.validTo, 200)
    } finally {
      db.close()
    }
  })
})

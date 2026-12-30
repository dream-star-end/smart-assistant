import * as assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import Database from 'better-sqlite3'

const TEST_HOME = mkdtempSync(join(tmpdir(), 'oc-membase-gw-'))
process.env.OPENCLAUDE_HOME = TEST_HOME
process.env.OC_PROJECT_CONTEXT = '1'
Reflect.deleteProperty(process.env, 'OPENCLAUDE_PLATFORM_PROMPTS_DIR')

const { installAssistantBoardPort } = await import('../taskboard/hostBindings.js')
installAssistantBoardPort()

const {
  PROJECT_SESSION_CORE_MEMORY_MAX_BYTES,
  PROJECT_WORLD_STATE_MAX_BYTES,
  SWARM_MEMORY_INDEX_MAX_BYTES,
  SWARM_PROJECT_MEMORY_MAX_BYTES,
  buildMemorySlot,
  buildProjectMemorySlot,
  isSwarmWorkerSessionKey,
  renderProjectWorldStateProjection,
} = await import('../promptSlots.js')
const { runSemanticConsolidation } = await import('../autoDreamSemanticConsolidator.js')
const {
  createDualTemporalMemoryStore,
  createWorldStateBlackboard,
  parseMemoryAceMeta,
  parseMemoryFrontmatter,
} = await import('@openclaude/storage')

after(() => rmSync(TEST_HOME, { recursive: true, force: true }))

function utf8(s: string): number {
  return Buffer.byteLength(s, 'utf8')
}

describe('Goal 2: Budgeted memory injection for swarm workers & project world-state projection', () => {
  it('caps swarm worker and project-session Core memory indexes with relevance ranking and search hints', async () => {
    const agentId = 'budget-swarm-agent'
    const root = join(TEST_HOME, 'agents', agentId)
    const memDir = join(root, 'memory')
    mkdirSync(memDir, { recursive: true })

    const rows: string[] = []
    for (let i = 0; i < 138; i++) {
      const file = `noise-${String(i).padStart(2, '0')}.md`
      const desc = `常规杂项记录编号${i}，用于填充历史索引体积测试预算上限裁剪行为`
      writeFileSync(
        join(memDir, file),
        `---\nname: 杂项${i}\ndescription: ${desc}\ntype: project\n---\nbody\n`,
      )
      rows.push(`- [杂项${i}](memory/${file}) — ${desc}`)
    }
    writeFileSync(
      join(memDir, 'target-quant.md'),
      '---\nname: 量化模型配置\ndescription: ONNX multilingual-e5-small q8 向量探活说明\ntype: project\n---\nbody\n',
    )
    rows.push(
      '- [量化模型配置](memory/target-quant.md) — ONNX multilingual-e5-small q8 向量探活说明',
    )
    writeFileSync(join(root, 'MEMORY.md'), `<!-- oc-memdir-index v1 -->\n${rows.join('\n')}\n`)

    assert.equal(SWARM_MEMORY_INDEX_MAX_BYTES, 8 * 1024)
    assert.equal(PROJECT_SESSION_CORE_MEMORY_MAX_BYTES, 16 * 1024)
    assert.equal(isSwarmWorkerSessionKey('agent:main:swarm:dm:abc_worker_r1'), true)
    assert.equal(isSwarmWorkerSessionKey('agent:main:webchat:dm:123'), false)

    // Swarm worker gets strict <= 8192B Core index and prioritizes relevant tail item!
    const swarmSlot = await buildMemorySlot({
      agentId,
      sessionKey: 'agent:main:swarm:dm:abc_worker_r1',
      taskQueryHint: '打通 ONNX multilingual-e5-small 量化模型探活',
    })
    const swarmIndex = swarmSlot.content.split('## 当前索引\n\n')[1] ?? ''
    assert.ok(utf8(swarmIndex) <= SWARM_MEMORY_INDEX_MAX_BYTES, `swarm bytes=${utf8(swarmIndex)}`)
    assert.match(swarmIndex, /量化模型配置/)
    assert.match(swarmIndex, /索引已截断/)
    assert.match(swarmIndex, /oc-memory core-search/)
    assert.match(swarmIndex, /oc-memory fact-query/)

    // Project-bound session has the same 16 KiB of Core space as ordinary sessions
    const projCoreSlot = await buildMemorySlot({
      agentId,
      sessionKey: 'agent:main:webchat:dm:s1',
      projectId: 'proj-alpha',
      projectInstructions: '聚焦 ONNX 量化模型配置',
    })
    const projCoreIndex = projCoreSlot.content.split('## 当前索引\n\n')[1] ?? ''
    assert.ok(
      utf8(projCoreIndex) <= PROJECT_SESSION_CORE_MEMORY_MAX_BYTES,
      `project-session core bytes=${utf8(projCoreIndex)}`,
    )
    assert.ok(utf8(projCoreIndex) > 8 * 1024, `expected project core index > 8 KiB, got ${utf8(projCoreIndex)}`)
    assert.match(projCoreIndex, /量化模型配置/)
    assert.match(projCoreIndex, /索引已截断/)
    assert.match(projCoreIndex, /oc-memory core-search/)
  })

  it('preserves full Core MEMORY.md index beyond the former swarm and project-session caps', async () => {
    const agentId = 'budget-raised-untruncated-agent'
    const root = join(TEST_HOME, 'agents', agentId)
    const memDir = join(root, 'memory')
    mkdirSync(memDir, { recursive: true })

    // Index between old 4 KiB and new 8 KiB swarm caps -> preserved intact for swarm workers
    const swarmRows: string[] = []
    for (let i = 0; i < 48; i++) {
      const file = `s-${String(i).padStart(2, '0')}.md`
      const desc = `蜂群核心记忆第${i}条说明，用于验证放宽至8KB后不再被提前截断`
      writeFileSync(join(memDir, file), `---\nname: 蜂群条目${i}\ndescription: ${desc}\ntype: project\n---\nbody\n`)
      swarmRows.push(`- [蜂群条目${i}](memory/${file}) — ${desc}`)
    }
    const swarmRaw = swarmRows.join('\n')
    assert.ok(utf8(swarmRaw) > 4 * 1024 && utf8(swarmRaw) < 8 * 1024, `swarmRaw bytes=${utf8(swarmRaw)}`)
    writeFileSync(join(root, 'MEMORY.md'), `<!-- oc-memdir-index v1 -->\n${swarmRaw}\n`)

    const swarmSlot = await buildMemorySlot({
      agentId,
      sessionKey: 'agent:main:swarm:dm:raised_worker_r1',
    })
    const swarmIndex = swarmSlot.content.split('## 当前索引\n\n')[1] ?? ''
    assert.doesNotMatch(swarmIndex, /索引已截断/)
    assert.match(swarmIndex, /蜂群条目47/)

    // Index between old 8 KiB and new 16 KiB project-session caps -> preserved intact in project sessions
    const projRows = [...swarmRows]
    for (let i = 48; i < 92; i++) {
      const file = `s-${String(i).padStart(2, '0')}.md`
      const desc = `项目会话核心记忆第${i}条说明，用于验证放宽至16KB后完整注入`
      writeFileSync(join(memDir, file), `---\nname: 项目条目${i}\ndescription: ${desc}\ntype: project\n---\nbody\n`)
      projRows.push(`- [项目条目${i}](memory/${file}) — ${desc}`)
    }
    const projRaw = projRows.join('\n')
    assert.ok(utf8(projRaw) > 8 * 1024 && utf8(projRaw) < 16 * 1024, `projRaw bytes=${utf8(projRaw)}`)
    writeFileSync(join(root, 'MEMORY.md'), `<!-- oc-memdir-index v1 -->\n${projRaw}\n`)

    const projCoreSlot = await buildMemorySlot({
      agentId,
      sessionKey: 'agent:main:webchat:dm:raised_s1',
      projectId: 'proj-raised',
    })
    const projCoreIndex = projCoreSlot.content.split('## 当前索引\n\n')[1] ?? ''
    assert.doesNotMatch(projCoreIndex, /索引已截断/)
    assert.match(projCoreIndex, /项目条目91/)
  })

  it('keeps the previous project rule until the replacement is both effective and known', () => {
    const dbPath = join(TEST_HOME, 'project-periods.db')
    const db = new Database(dbPath)
    const project = 'project:team'
    const scope = { namespace: project, entityKey: 'report', predicate: 'language' }
    const at = (nowMs: number) => renderProjectWorldStateProjection('team', { dbPath, nowMs })
    try {
      const facts = createDualTemporalMemoryStore(db)
      facts.assertFact({ ...scope, value: 'Chinese', validFrom: 1, recordedAt: 1 })
      facts.assertFact({ ...scope, value: 'English', validFrom: 10, recordedAt: 4 })
      const late = facts.assertFact({ ...scope, value: 'Japanese', validFrom: 14, recordedAt: 18 })
      facts.assertFact({ ...scope, namespace: 'project:other', value: 'Spanish', validFrom: 1, recordedAt: 1 })
      assert.match(at(9) ?? '', /Chinese/)
      assert.doesNotMatch(at(9) ?? '', /English|Japanese|Spanish/)
      assert.match(at(10) ?? '', /English/)
      assert.match(at(16) ?? '', /English/)
      assert.doesNotMatch(at(16) ?? '', /Chinese|Japanese|Spanish/)
      assert.match(at(18) ?? '', /Japanese/)
      assert.doesNotMatch(at(18) ?? '', /Chinese|English|Spanish/)
      assert.equal(facts.retractFact(project, late.factId, 21), true)
      assert.equal(at(18), null)
      assert.equal(at(23), null)
    } finally {
      db.close()
    }
  })

  it('reads a legacy facts database without DDL or inferring a missing snapshot', () => {
    const dbPath = join(TEST_HOME, 'legacy-project.db')
    const db = new Database(dbPath)
    try {
      db.exec(`
        CREATE TABLE ocp_memory_facts (
          factId TEXT, namespace TEXT, entityKey TEXT, predicate TEXT, valueJson TEXT,
          confidence REAL, sourceRef TEXT, validFrom INTEGER, validTo INTEGER, recordedAt INTEGER,
          supersededBy TEXT, retractedAt INTEGER
        );
        INSERT INTO ocp_memory_facts VALUES
          ('x','project:team','report','language','"Chinese"',1,NULL,1,10,1,'y',NULL),
          ('y','project:team','report','language','"English"',1,NULL,10,NULL,12,NULL,NULL);
      `)
      const at = (nowMs: number) => renderProjectWorldStateProjection('team', { dbPath, nowMs })
      assert.match(at(9) ?? '', /Chinese/)
      assert.equal(at(11), null)
      assert.match(at(12) ?? '', /English/)
      assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all(), [
        { name: 'ocp_memory_facts' },
      ])
    } finally {
      db.close()
    }
  })

  it('projects active WorldState + DualTemporal facts (split active vs falsified) and injects zero noise when empty', async () => {
    const dbPath = join(TEST_HOME, 'proj-world-test.db')
    const emptyProjId = '11111111-1111-4111-8111-111111111111'
    const activeProjId = '22222222-2222-4222-8222-222222222222'

    // Zero DB -> zero projection
    assert.equal(renderProjectWorldStateProjection(emptyProjId, { dbPath }), null)

    const db = new Database(dbPath)
    try {
      const board = createWorldStateBlackboard(db)
      const facts = createDualTemporalMemoryStore(db)
      board.compareAndSet({
        namespace: 'project',
        projectId: activeProjId,
        key: 'hypothesis:h1',
        expectedVersion: 0,
        value: { status: 'confirmed', note: 'Hybrid RRF improves CJK recall by 18%' },
        updatedBy: 'agent:main',
      })
      board.compareAndSet({
        namespace: 'project',
        projectId: activeProjId,
        key: 'falsified:h0',
        expectedVersion: 0,
        value: 'Full-index dump improves worker accuracy',
        updatedBy: 'agent:main',
      })
      facts.assertFact({
        namespace: `project:${activeProjId}`,
        entityKey: 'pipeline',
        predicate: 'active_backend',
        value: 'local-onnx-e5',
        sourceRef: 'eval:r2',
        validFrom: 1_000,
      })
      // Superseded old fact must NOT leak into active projection
      facts.assertFact({
        namespace: `project:${activeProjId}`,
        entityKey: 'pipeline',
        predicate: 'active_backend',
        value: 'local-onnx-e5-q8',
        sourceRef: 'eval:r3',
        validFrom: 2_000,
        supersedeExisting: true,
      })
    } finally {
      db.close()
    }

    // Empty project in populated DB still produces zero projection
    assert.equal(renderProjectWorldStateProjection(emptyProjId, { dbPath }), null)

    const projIndex = Array.from(
      { length: 78 },
      (_, i) => `- [项目条目${i}](memory/p${i}.md) — ${'项'.repeat(40)}`,
    ).join('\n')
    const slot = await buildProjectMemorySlot({
      agentId: 'main',
      sessionKey: 'agent:main:swarm:dm:worker_1',
      ocp07DbPath: dbPath,
      frozenProjectContext: {
        boardProjectId: activeProjId,
        bound: true,
        contextVersion: 1,
        assetsRevision: 0,
        assets: [],
        workspaceSpec: null,
        workspaceCwd: null,
        cwdSource: null,
        instructions: null,
        projectMdSha256: null,
        skills: [],
        skillManifestSha256: '0'.repeat(64),
        officialMemory: [],
        officialMemoryIndex: projIndex,
        officialMemoryManifestSha256: null,
      },
    })
    assert.ok(slot)
    const [beforeWorld, worldBlock] = slot.content.split('## 项目活跃世界状态（只读投影）')
    assert.ok(beforeWorld && worldBlock)
    const indexPart = beforeWorld.split('## 项目索引\n\n')[1]?.trim() ?? ''
    assert.ok(
      utf8(indexPart) <= SWARM_PROJECT_MEMORY_MAX_BYTES,
      `swarm project index bytes=${utf8(indexPart)}`,
    )
    assert.ok(utf8(indexPart) > 2 * 1024)
    assert.match(indexPart, /索引已截断/)
    const fullWorld = `## 项目活跃世界状态（只读投影）${worldBlock}`
    assert.ok(
      utf8(fullWorld) <= PROJECT_WORLD_STATE_MAX_BYTES,
      `world block bytes=${utf8(fullWorld)}`,
    )
    assert.match(fullWorld, /### 当前有效结论\/假设/)
    assert.match(fullWorld, /### 已证伪路径/)
    assert.match(fullWorld, /local-onnx-e5-q8/)
    assert.doesNotMatch(fullWorld, /"local-onnx-e5"/)
    assert.match(fullWorld, /Full-index dump improves worker accuracy/)
  })
})

describe('Goal 4: Auto-Dream ACE incremental Playbook consolidation', () => {
  it('accumulates ACE counters on merge and marks conflicting notes superseded in-place without body overwrite', async () => {
    const agentDir = join(TEST_HOME, 'ace-consolidate-agent')
    const memDir = join(agentDir, 'memory')
    const skillsDir = join(agentDir, 'skills')
    mkdirSync(memDir, { recursive: true })
    mkdirSync(skillsDir, { recursive: true })

    const oldBody = 'Historical staging deploy notes that must remain auditable verbatim.\n'
    writeFileSync(
      join(memDir, 'deploy-a.md'),
      '---\nname: Deploy A\ndescription: Docker deploy checklist part A\ntype: project\nhelpful_count: 3\nharmful_count: 1\n---\nRun docker build first.\n',
    )
    writeFileSync(
      join(memDir, 'deploy-b.md'),
      '---\nname: Deploy B\ndescription: Docker deploy checklist part B\ntype: project\nhelpful_count: 2\n---\nVerify /healthz after deploy.\n',
    )
    writeFileSync(
      join(memDir, 'deploy-legacy.md'),
      `---\nname: Deploy Legacy\ndescription: Old docker deploy script\ntype: project\nhelpful_count: 1\n---\n${oldBody}`,
    )

    const res = await runSemanticConsolidation({
      agentId: 'main',
      agentDir,
      skillsDir,
      force: true,
      nowMs: Date.UTC(2026, 11, 21, 12, 0, 0),
      runModel: async () =>
        JSON.stringify({
          merge_groups: [
            {
              targetSlug: 'deploy-unified',
              sourceSlugs: ['deploy-a', 'deploy-b'],
              mergedTitle: 'Deploy Unified',
              mergedDescription: 'Complete docker deploy checklist',
              mergedType: 'project',
              mergedContent: 'Run docker build first and verify /healthz after deploy.',
              reason: 'combine overlapping deploy notes',
            },
          ],
          archive_superseded: [
            {
              slug: 'deploy-legacy',
              supersededBy: 'deploy-unified',
              reason: 'replaced by deploy-unified',
            },
          ],
        }),
    })

    assert.equal(res.ran, true)
    assert.equal(res.mergedMemoryGroups, 1)
    assert.equal(res.supersededMemoriesMarked, 1)
    assert.equal(res.aceMemoriesUpdated, 1)

    // Merged note preserves accumulated ACE counts: helpful 3+2=5, harmful 1+0=1
    const unifiedRaw = readFileSync(join(memDir, 'deploy-unified.md'), 'utf8')
    const unifiedAce = parseMemoryAceMeta(parseMemoryFrontmatter(unifiedRaw).fm)
    assert.equal(unifiedAce.helpfulCount, 5)
    assert.equal(unifiedAce.harmfulCount, 1)
    assert.equal(unifiedAce.status, 'active')

    // Conflicting old note stays on disk with verbatim body + status: superseded + superseded_by
    assert.equal(existsSync(join(memDir, 'deploy-legacy.md')), true)
    const legacyRaw = readFileSync(join(memDir, 'deploy-legacy.md'), 'utf8')
    const legacyParsed = parseMemoryFrontmatter(legacyRaw)
    assert.equal(legacyParsed.body, oldBody)
    const legacyAce = parseMemoryAceMeta(legacyParsed.fm)
    assert.equal(legacyAce.status, 'superseded')
    assert.equal(legacyAce.supersededBy, 'deploy-unified')
  })
})

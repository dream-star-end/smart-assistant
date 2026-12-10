import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import * as contextArchive from '../contextArchive.js'
import type {
  ApplySemanticMemoryMergeInput,
  ApplySemanticMemoryMergeResult,
  ArchivedMemoryEntry,
  ArchivedSearchHit,
  ArchivedSkillEntry,
  ArchiveUserSkillGuard,
  MergedBatchArtifact,
  SemanticArchiveSuperseded,
  SemanticMemoryMergeGroup,
} from '../contextArchive.js'
import * as memoryArchiveMod from '../contextArchive/memoryArchive.js'
import * as semanticMergeMod from '../contextArchive/semanticMerge.js'
import * as sharedArchiveMod from '../contextArchive/shared.js'
import * as skillArchiveMod from '../contextArchive/skillArchive.js'
import * as skillStore from '../skillStore.js'
import type {
  SkillContent,
  SkillFileReadResult,
  SkillFrontmatter,
  SkillLayer,
  SkillMetadata,
  SkillSaveOptions,
  SkillScopeMode,
  SkillSearchResult,
  SkillSource,
  SkillStoreCompatOptions,
  SkillStoreOptions,
  SkillViewOptions,
} from '../skillStore.js'
import * as frontmatterCodecMod from '../skillStore/frontmatterCodec.js'
import * as skillScopeMod from '../skillStore/skillScope.js'
import * as skillStoreFsMod from '../skillStore/skillStoreFs.js'

describe('P2-1C storage vertical split export parity', () => {
  it('re-exports 100% of contextArchive public runtime symbols and types', () => {
    const expectedFunctions = [
      'applySemanticMemoryMerge',
      'archiveMemoryFiles',
      'archiveUserSkill',
      'isSkillScopeSuperset',
      'isSkillScopeVisibleToAgent',
      'listArchivedMemories',
      'listArchivedSkills',
      'resolveCompatLocalSkillStorageIdFromEnv',
      'resolveEffectiveSkillAgentScope',
      'restoreArchivedMemories',
      'restoreArchivedSkills',
      'searchArchivedMemories',
      'searchArchivedSkills',
    ].sort()

    assert.deepEqual(Object.keys(contextArchive).sort(), expectedFunctions)
    for (const fnName of expectedFunctions) {
      assert.equal(
        typeof (contextArchive as Record<string, unknown>)[fnName],
        'function',
        `expected ${fnName} to be a function`,
      )
    }

    // Type-level compile check for all 9 public types on contextArchive.ts
    const typeCheck: {
      mem?: ArchivedMemoryEntry
      merged?: MergedBatchArtifact
      skill?: ArchivedSkillEntry
      guard?: ArchiveUserSkillGuard
      group?: SemanticMemoryMergeGroup
      superseded?: SemanticArchiveSuperseded
      input?: ApplySemanticMemoryMergeInput
      result?: ApplySemanticMemoryMergeResult
      hit?: ArchivedSearchHit
    } = {}
    assert.ok(typeCheck)

    // Sub-modules expose cohesive vertical slices
    assert.equal(typeof sharedArchiveMod.verifySafeSubdirWithinRoot, 'function')
    assert.equal(typeof memoryArchiveMod.archiveMemoryFiles, 'function')
    assert.equal(typeof skillArchiveMod.archiveUserSkill, 'function')
    assert.equal(typeof semanticMergeMod.applySemanticMemoryMerge, 'function')
  })

  it('re-exports 100% of skillStore public runtime symbols and types', () => {
    const expectedKeys = [
      'MAX_SKILL_DESCRIPTION_LENGTH',
      'MAX_SKILL_FILE_READ_BYTES',
      'MAX_SKILL_HISTORY_VERSIONS',
      'MAX_SKILL_NAME_LENGTH',
      'SKILL_AGENT_SCOPE_FILE',
      'SKILL_BINARY_EXTENSIONS',
      'SKILL_BINARY_SNIFF_BYTES',
      'SKILL_PRIORITY_MAX',
      'SKILL_PRIORITY_MIN',
      'SkillStore',
      'buildAgentSkillStore',
      'buildRunSkillStore',
      'buildUserSkillStore',
      'formatFrontmatter',
      'isPlatformReservedSkillName',
      'normalizeSkillAgentScope',
      'normalizeSkillPriority',
      'parseFrontmatter',
      'pruneSkillHistoryDir',
      'resolveBaselineSkillsDirFromEnv',
      'resolveDefaultAgentId',
      'searchSkillMetadata',
      'validateSkillAgentScope',
      'validateSkillName',
    ].sort()

    assert.deepEqual(Object.keys(skillStore).sort(), expectedKeys)
    assert.equal(skillStore.MAX_SKILL_NAME_LENGTH, 64)
    assert.equal(skillStore.MAX_SKILL_DESCRIPTION_LENGTH, 1024)
    assert.equal(skillStore.MAX_SKILL_HISTORY_VERSIONS, 5)
    assert.equal(skillStore.SKILL_PRIORITY_MIN, -100)
    assert.equal(skillStore.SKILL_PRIORITY_MAX, 100)
    assert.equal(skillStore.SKILL_AGENT_SCOPE_FILE, '.openclaude-agent-scope.json')
    assert.ok(skillStore.SKILL_BINARY_EXTENSIONS.has('.png'))

    // Type-level compile check for all 12 public types on skillStore.ts
    const typeCheck: {
      fileRead?: SkillFileReadResult
      fm?: SkillFrontmatter
      source?: SkillSource
      layer?: SkillLayer
      meta?: SkillMetadata
      content?: SkillContent
      viewOpts?: SkillViewOptions
      scopeMode?: SkillScopeMode
      saveOpts?: SkillSaveOptions
      searchRes?: SkillSearchResult
      compatOpts?: SkillStoreCompatOptions
      storeOpts?: SkillStoreOptions
    } = {}
    assert.ok(typeCheck)

    assert.equal(typeof frontmatterCodecMod.parseFrontmatter, 'function')
    assert.equal(typeof skillScopeMod.normalizeSkillAgentScope, 'function')
    assert.equal(typeof skillStoreFsMod.SkillStore, 'function')
  })

  it('preserves pure helper semantics across skillStore and contextArchive splits', async () => {
    // Frontmatter codec round-trip & priority clamping
    const formatted = skillStore.formatFrontmatter({
      name: 'split-check',
      description: 'Validates vertical split codec',
      version: '1.2.3',
      tags: ['storage', 'p2'],
      related_skills: ['other-skill'],
    })
    const parsed = skillStore.parseFrontmatter(`${formatted}\n\n# Body text\n`)
    assert.equal(parsed.meta.name, 'split-check')
    assert.equal(parsed.meta.description, 'Validates vertical split codec')
    assert.equal(parsed.meta.version, '1.2.3')
    assert.deepEqual(parsed.meta.tags, ['storage', 'p2'])
    assert.deepEqual(parsed.meta.related_skills, ['other-skill'])
    assert.equal(parsed.body.trim(), '# Body text')

    assert.equal(skillStore.normalizeSkillPriority(250), 100)
    assert.equal(skillStore.normalizeSkillPriority(-250), -100)
    assert.equal(skillStore.normalizeSkillPriority('42'), 42)
    assert.equal(skillStore.normalizeSkillPriority('invalid'), undefined)

    assert.deepEqual(skillStore.validateSkillName('good-skill-1'), { ok: true })
    assert.equal(skillStore.validateSkillName('Bad_Name').ok, false)

    // Scope normalization & visibility helpers
    assert.deepEqual(skillStore.normalizeSkillAgentScope([]), [])
    assert.deepEqual(skillStore.normalizeSkillAgentScope(['research', 'research', 'main']), [
      'research',
      'main',
    ])
    assert.deepEqual(skillStore.validateSkillAgentScope(['main', 'coder']), {
      ok: true,
      agentIds: ['main', 'coder'],
    })

    assert.equal(contextArchive.isSkillScopeSuperset(['main', 'coder'], ['coder']), true)
    assert.equal(contextArchive.isSkillScopeSuperset(['main'], ['main', 'coder']), false)
    assert.equal(
      contextArchive.isSkillScopeVisibleToAgent(['legacy-writer'], 'writer', 'legacy-writer'),
      true,
    )
    assert.equal(contextArchive.isSkillScopeVisibleToAgent(['main'], 'writer'), false)

    // Metadata search
    const hits = skillStore.searchSkillMetadata(
      [
        {
          name: 'split-check',
          description: 'Validates vertical split codec',
          tags: ['storage'],
          path: '/tmp/split-check',
          source: 'user',
          layer: 'shared',
          writable: true,
          agentIds: ['main'],
        },
      ],
      'split-check',
    )
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.name, 'split-check')

    // End-to-end memory archive -> search -> restore cycle through split facade
    const tempAgentDir = await mkdtemp(join(tmpdir(), 'oc-split-archive-'))
    try {
      const memDir = join(tempAgentDir, 'memory')
      await mkdir(memDir, { recursive: true })
      await writeFile(
        join(memDir, 'topic-alpha.md'),
        '---\nname: Alpha Note\ndescription: Split test note\ntype: project\n---\nUniquePayloadToken987\n',
        'utf8',
      )
      const archRes = await contextArchive.archiveMemoryFiles(tempAgentDir, ['topic-alpha.md'], {
        reason: 'unit_test',
        batchId: 'batch-unit-1',
      })
      assert.equal(archRes.archived.length, 1)

      const listed = await contextArchive.listArchivedMemories(tempAgentDir)
      assert.equal(listed.length, 1)
      assert.equal(listed[0]?.file, 'topic-alpha.md')

      const searchHits = await contextArchive.searchArchivedMemories(
        tempAgentDir,
        'UniquePayloadToken987',
      )
      assert.equal(searchHits.length, 1)
      assert.equal(searchHits[0]?.target, 'topic-alpha.md')

      const restored = await contextArchive.restoreArchivedMemories(tempAgentDir, {
        batchId: 'batch-unit-1',
      })
      assert.equal(restored.restored.length, 1)
    } finally {
      await rm(tempAgentDir, { recursive: true, force: true })
    }
  })
})

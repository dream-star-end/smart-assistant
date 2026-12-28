/**
 * B7: one loadFrozenProjectContext; slots + persist consume the same object.
 * Run: npx tsx --test packages/gateway/src/__tests__/frozenProjectContext.test.ts
 */
import * as assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'oc-frozen-pc-'))
process.env.OPENCLAUDE_HOME = home
process.env.OC_PROJECT_CONTEXT = '1'
const { installProjectInspection } = await import('../projectContextPreview.js')

const {
  commitProjectSkillOverlay,
  frozenProjectDigests,
  loadFrozenProjectContext,
  writeProjectInstructions,
} = await import('@openclaude/storage')
const { readProjectPromptSlots, buildPromptContext, buildProjectSlot, buildProjectMemorySlot, buildSkillsSlot } =
  await import('../promptSlots.js')
installProjectInspection(readProjectPromptSlots)
const { persistRunContextSnapshot, createRunContextDescriptor } = await import('../runContextPersist.js')
const { getTaskboardDb } = await import('../taskboard/db/index.js')
const { installAssistantBoardPort } = await import('../taskboard/hostBindings.js')
installAssistantBoardPort()
const { createProject } = await import('../taskboard/db/projects.js')
const { ProjectMemoryLedger } = await import('@openclaude/storage')

describe('single frozen project context', () => {
  it('mutating after freeze does not change current slots or snapshot', async () => {
    const db = getTaskboardDb()
    const project = createProject(db, { key: 'FRZ', name: 'frozen' })
    const first = await writeProjectInstructions(project.id, 'old-ins', 0)
    assert.equal(first.ok, true)
    const src = join(home, 'skill-src', 'frz-skill')
    mkdirSync(src, { recursive: true })
    writeFileSync(join(src, 'SKILL.md'), '---\nname: frz-skill\ndescription: frozen-skill\n---\nold-skill\n')
    const overlay = await commitProjectSkillOverlay(project.id, ['frz-skill'], first.ok ? first.snapshot.version : 0, {
      sourceFor: () => src,
      db,
    })
    assert.equal(overlay.ok, true)
    const cand = await new ProjectMemoryLedger(db).createCandidate({
      projectId: project.id,
      slug: 'notes.md',
      content: '---\nname: n\ndescription: d\ntype: project\n---\nold-mem\n',
      actor: 'agent:x',
    })
    assert.equal(cand.ok, true)
    if (cand.ok) {
      await new ProjectMemoryLedger(db).promote({
        projectId: project.id,
        candidateId: cand.candidate.id,
        expectedVersion: cand.candidate.version,
        actor: 'user:default',
      })
    }

    const frozen = await loadFrozenProjectContext({
      boardProjectId: project.id,
      assets: [{ id: 'a1', name: 'old.png' } as never],
      assetsRevision: 11,
      db,
    })
    assert.equal(frozen.instructions, 'old-ins')
    assert.ok(frozen.skills.some((s) => s.name === 'frz-skill'))
    assert.ok(frozen.officialMemory.some((m) => m.slug === 'notes.md'))

    await writeProjectInstructions(project.id, 'new-ins', frozen.contextVersion)
    writeFileSync(join(src, 'SKILL.md'), '---\nname: frz-skill\ndescription: new\n---\nnew-skill\n')
    const live = await loadFrozenProjectContext({ boardProjectId: project.id, db })
    const restage = await commitProjectSkillOverlay(project.id, ['frz-skill'], live.contextVersion, {
      sourceFor: () => src,
      db,
    })
    assert.equal(restage.ok, true)

    const ctx = {
      agentId: 'main',
      projectId: project.id,
      projectContext: {
        boardProjectId: project.id,
        chatProjectId: null,
        name: 'frozen',
        instructions: frozen.instructions,
        assets: frozen.assets,
        assetsRevision: frozen.assetsRevision,
        bound: true as const,
      },
      frozenProjectContext: frozen,
    }
    const projectSlot = await buildProjectSlot(ctx)
    assert.match(projectSlot?.content ?? '', /old-ins/)
    assert.doesNotMatch(projectSlot?.content ?? '', /new-ins/)
    const skillSlot = await buildSkillsSlot(ctx)
    assert.match(skillSlot?.content ?? '', /frozen-skill/)
    const memSlot = await buildProjectMemorySlot(ctx)
    assert.ok(memSlot)
    const liveSlot = await buildProjectMemorySlot({ agentId: 'main', projectId: project.id })
    assert.match(liveSlot?.content ?? '', /memory\/notes\.md/)
    const { buildProjectMemorySlotWithLedger } = await import('../promptSlotIdentityAndMemory.js')
    let reads = 0
    const fromFreeze = await buildProjectMemorySlotWithLedger(ctx, async () => { reads++; return [] })
    assert.equal(reads, 0)
    assert.deepEqual(fromFreeze, memSlot)

    const built = await buildPromptContext(ctx)
    assert.equal(built.frozenProjectContext?.contextVersion, frozen.contextVersion)
    assert.equal(built.frozenProjectContext?.projectMdSha256, frozen.projectMdSha256)

    const persisted = await persistRunContextSnapshot({
      descriptor: createRunContextDescriptor({
        runId: 'freeze-run',
        boardProjectId: project.id,
        channel: 'taskboard',
        agentId: 'main',
        sessionKey: 'sk',
        persistSnapshot: true,
      }),
      applied: built.applied,
      promptContentSha256: built.contentSha256,
      cwd: home,
      frozen: frozenProjectDigests(frozen),
    })
    assert.equal(persisted.wrote, true)
    assert.equal(persisted.contextVersion, frozen.contextVersion)

    const next = await loadFrozenProjectContext({ boardProjectId: project.id, db })
    assert.equal(next.instructions, 'new-ins')
    assert.notEqual(next.contextVersion, frozen.contextVersion)
  })

  it('stage prompt and PROJECT slot consume the same frozen snapshot', async () => {
    const db = getTaskboardDb()
    const project = createProject(db, { key: 'SFZ', name: 'single-freeze' })
    const first = await writeProjectInstructions(project.id, 'freeze-v1', 0)
    assert.equal(first.ok, true)
    const frozen = await loadFrozenProjectContext({ boardProjectId: project.id, db })
    await writeProjectInstructions(project.id, 'freeze-v2', frozen.contextVersion)
    const { formatStageProjectContext } = await import('../taskboard/patrol.js')
    const { renderPrompt } = await import('../taskboard/promptRender.js')
    const block = formatStageProjectContext(frozen)
    assert.match(block ?? '', /freeze-v1/)
    assert.doesNotMatch(block ?? '', /freeze-v2/)
    const { prompt } = renderPrompt({
      template: '单 {{ticket.identifier}}',
      ticket: { identifier: 'SFZ-1', title: 't', body: 'b' },
      stage: { name: '复现确认', exitChecklist: 'x' },
      projectContextText: block,
    })
    assert.match(prompt, /freeze-v1/)
    assert.doesNotMatch(prompt, /freeze-v2/)
    const slot = await buildProjectSlot({
      agentId: 'stage-triage',
      projectId: project.id,
      frozenProjectContext: frozen,
      projectContext: {
        boardProjectId: project.id,
        chatProjectId: null,
        name: 'single-freeze',
        instructions: frozen.instructions,
        assets: [],
        assetsRevision: 0,
        bound: true,
      },
    })
    assert.match(slot?.content ?? '', /freeze-v1/)
    assert.doesNotMatch(slot?.content ?? '', /freeze-v2/)
  })

  it('new bind: master instructions + pinned assets freeze once after resolve', async () => {
    const db = getTaskboardDb()
    const project = createProject(db, { key: 'MST', name: 'master-first' })
    const pinned = {
      id: 'asset-pin-1',
      projectId: project.id,
      source: 'upload' as const,
      sessionId: null,
      name: 'pin.png',
      url: null,
      containerPath: '/home/agent/.openclaude/generated/pin.png',
      mime: 'image/png',
      sizeBytes: 12,
      digest: null,
      excerpt: 'pinned-excerpt',
      pinned: true,
      createdAt: 1,
      updatedAt: 1,
    }
    const prevUrl = process.env.OPENCLAUDE_V3_MASTER_BASE_URL
    const prevTok = process.env.OPENCLAUDE_V3_CONTAINER_TOKEN
    process.env.OPENCLAUDE_V3_MASTER_BASE_URL = 'http://127.0.0.1:9'
    process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'test-token'
    try {
      const { freezeStageProjectContext } = await import('../taskboard/patrol.js')
      const { frozen, projectContextText } = await freezeStageProjectContext({
        boardProjectId: project.id,
        db,
        env: process.env,
        fetcher: (async () => ({
          statusCode: 200,
          body: {
            text: async () =>
              JSON.stringify({
                boardProjectId: project.id,
                name: 'master-first',
                instructions: 'from-master-only',
                pinnedAssets: [pinned],
                assetsRevision: 7,
              }),
          },
        })) as never,
      })
      assert.equal(frozen.instructions, 'from-master-only')
      assert.equal(frozen.assetsRevision, 7)
      assert.equal(frozen.assets.length, 1)
      assert.equal(frozen.assets[0]?.name, 'pin.png')
      assert.match(projectContextText ?? '', /from-master-only/)

      const slot = await buildProjectSlot({
        agentId: 'stage-triage',
        projectId: project.id,
        frozenProjectContext: frozen,
        projectContext: {
          boardProjectId: project.id,
          chatProjectId: null,
          name: 'master-first',
          instructions: 'should-not-win',
          assets: [],
          assetsRevision: 0,
          bound: true,
        },
      })
      assert.match(slot?.content ?? '', /from-master-only/)
      assert.match(slot?.content ?? '', /pin\.png/)
      assert.match(slot?.content ?? '', /pinned-excerpt/)

      await writeProjectInstructions(project.id, 'later-local-v2', frozen.contextVersion)
      const built = await buildPromptContext({
        agentId: 'stage-triage',
        projectId: project.id,
        frozenProjectContext: frozen,
      })
      assert.equal(built.frozenProjectContext?.projectMdSha256, frozen.projectMdSha256)
      assert.equal(built.frozenProjectContext?.assetsRevision, 7)
      const laterSlot = await buildProjectSlot({
        agentId: 'stage-triage',
        projectId: project.id,
        frozenProjectContext: frozen,
      })
      assert.match(laterSlot?.content ?? '', /from-master-only/)
      assert.doesNotMatch(laterSlot?.content ?? '', /later-local-v2/)
      assert.match(laterSlot?.content ?? '', /pin\.png/)
    } finally {
      if (prevUrl === undefined) delete process.env.OPENCLAUDE_V3_MASTER_BASE_URL
      else process.env.OPENCLAUDE_V3_MASTER_BASE_URL = prevUrl
      if (prevTok === undefined) delete process.env.OPENCLAUDE_V3_CONTAINER_TOKEN
      else process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = prevTok
    }
  })
})

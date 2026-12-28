import * as assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('project prompts read and freeze the same ledger with or without a host', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'oc-project-prompt-'))
  process.env.OPENCLAUDE_HOME = home
  process.env.OC_PROJECT_CONTEXT = '1'
  Reflect.deleteProperty(process.env, 'OPENCLAUDE_PLATFORM_PROMPTS_DIR')
  Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL')
  Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_CONTAINER_TOKEN')

  const storage = await import('@openclaude/storage')
  const { ProjectMemoryLedger, frozenProjectDigests, loadFrozenProjectContext, paths } = storage
  const schema = await import('@openclaude/storage/project-board-schema')
  assert.equal(storage.ensureProjectMemoryLedger, schema.ensureProjectMemoryLedger)
  assert.equal(storage.ensureProjectSkillLedger, schema.ensureProjectSkillLedger)
  assert.equal(storage.parseProjectWorkspace, schema.parseProjectWorkspace)
  const { resolveOptionalGatewayPort } = await import('../gatewayTypes.js')
  const { buildProjectMemorySlot, buildPromptContext } = await import('../promptSlots.js')
  assert.equal(existsSync(paths.taskboardDb), false)

  const { closeTaskboardDb, createProject, getTaskboardDb } = await import(
    '../taskboard/db/index.js'
  )
  t.after(() => {
    closeTaskboardDb()
    rmSync(home, { recursive: true, force: true })
  })
  const { projectPromptDb } = await import('../projectContextRuntime.js')
  assert.equal(existsSync(paths.taskboardDb), false)
  const db = getTaskboardDb()
  assert.equal(await projectPromptDb(), db)
  const { id } = createProject(db, { key: 'PRM', name: 'prompt' })
  const projectContext = {
    boardProjectId: id,
    chatProjectId: null,
    name: 'prompt',
    instructions: null,
    assets: [],
    assetsRevision: 3,
    bound: true,
  }
  const ctx = { agentId: 'main', projectId: id, projectContext }
  const before = await loadFrozenProjectContext({ ...projectContext, db })
  const note = await new ProjectMemoryLedger(db).createCandidate({
    projectId: id,
    slug: 'rules.md',
    content:
      '---\nname: Rules\ndescription: Project rules\ntype: project\n---\nUse metric units.\n',
    actor: 'agent:main',
  })
  assert.equal(note.ok, true)
  const expected = await loadFrozenProjectContext({ ...projectContext, db })
  assert.match(expected.officialMemoryIndex ?? '', /memory\/rules\.md/)

  async function readPrompt() {
    closeTaskboardDb()
    const live = await buildProjectMemorySlot(ctx)
    assert.notEqual(getTaskboardDb(), db)
    assert.equal(await projectPromptDb(), getTaskboardDb())
    assert.match(live?.content ?? '', /memory\/rules\.md/)
    closeTaskboardDb()
    const built = await buildPromptContext(ctx)
    assert.match(built.content, /memory\/rules\.md/)
    assert.deepEqual(built.frozenProjectContext, frozenProjectDigests(expected))
    const frozen = await buildPromptContext({ ...ctx, frozenProjectContext: before })
    assert.doesNotMatch(frozen.content, /memory\/rules\.md/)
    assert.deepEqual(frozen.frozenProjectContext, frozenProjectDigests(before))
    return { live, content: built.content, frozen: frozen.content }
  }

  assert.equal(resolveOptionalGatewayPort('projectBoard'), undefined)
  const standalone = await readPrompt()
  const { installAssistantBoardPort } = await import('../taskboard/hostBindings.js')
  installAssistantBoardPort()
  assert.ok(resolveOptionalGatewayPort('projectBoard'))
  assert.deepEqual(await readPrompt(), standalone)
})

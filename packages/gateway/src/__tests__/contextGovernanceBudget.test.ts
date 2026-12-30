import * as assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createDualTemporalMemoryStore, createWorldStateBlackboard } from '@openclaude/storage'
import Database from 'better-sqlite3'
import { cc5RemotePrompt, cc5ToolNamingNotice, compileCc5ToolCatalog } from '../cc5ToolCatalog.js'
import { buildProjectMemorySlotWithLedger } from '../promptSlotIdentityAndMemory.js'
import {
  CURSOR_SKILLS_COMPACT,
  PROJECT_ASSETS_END,
  PROJECT_ASSETS_START,
  PROMPT_TOTAL_MAX_BYTES,
  SEPARATOR,
  enforceGlobalPromptBudget,
} from '../promptSlotTypesAndBudget.js'

const header = '# PROJECT MEMORY\n项目约束'
const index = Array.from(
  { length: 62 },
  (_, i) => `- [样例主题${i}](memory/topic${i}.md) — ${'x'.repeat(58)}`,
).join('\n')
const state = '## 项目世界状态\n### 当前有效结论/假设\n- NEW-VALID\n### 已证伪路径\n- OLD-INVALID'
const memory = `${header}\n\n## 项目索引\n\n${index}\n\n${state}`
const project = (content: string) => ({ name: 'PROJECT_MEMORY', content })
const pressure = (size: number) => [{ name: 'AGENTS', content: 'x'.repeat(size) }, project(memory)]
const bytes = (slots: { content: string }[]) => Buffer.byteLength(slots.map(s => s.content).join(SEPARATOR))

test('C03: 80 KiB is a degradation target: cut the index, not the rules or either state', () => {
  assert.equal(PROMPT_TOTAL_MAX_BYTES, 80 * 1024)
  const exact = PROMPT_TOTAL_MAX_BYTES - bytes(pressure(0))
  assert.equal(bytes(pressure(exact)), PROMPT_TOTAL_MAX_BYTES)
  assert.deepEqual(enforceGlobalPromptBudget(pressure(46_300), -1, PROMPT_TOTAL_MAX_BYTES).degradedSteps, [])
  for (const [size, steps] of [
    [exact, []],
    [exact + 1, ['project_memory_half']],
    [exact + 695, ['project_memory_half']],
    [PROMPT_TOTAL_MAX_BYTES - 2_200, ['project_memory_half', 'project_memory_dropped']],
    [PROMPT_TOTAL_MAX_BYTES + 700, ['project_memory_half', 'project_memory_dropped', 'protected_over_budget']],
  ] as const) {
    const slots = pressure(size)
    const result = enforceGlobalPromptBudget(slots, -1, PROMPT_TOTAL_MAX_BYTES)
    assert.deepEqual(result.degradedSteps, steps)
    assert.equal(bytes(result.slots) > PROMPT_TOTAL_MAX_BYTES, size > PROMPT_TOTAL_MAX_BYTES)
    assert.deepEqual(result.slots[0], slots[0])
    const text = result.slots[1]!.content
    assert.ok(text.startsWith(header) && text.endsWith(state))
    if (steps.length === 0) assert.equal(text, memory)
    if (steps.length === 1) assert.match(text, /索引已截断.*oc-memory project-search/)
    if (steps.length > 1) assert.equal(text, `${header}\n\n${state}`)
    assert.equal(slots[1]!.content, memory)
  }
})

test('C03: missing index, inline references and independent following headings are not index text', () => {
  const noIndex = project(`${header}（参见 ## 项目索引）\n\n${state}`)
  const result = enforceGlobalPromptBudget([noIndex], 0, 1)
  assert.deepEqual(result.slots, [noIndex])
  assert.deepEqual(result.degradedSteps, ['protected_over_budget'])
  const tail = `### 当前有效结论/假设\r\n- 结论🪴\r\n## 后续约束\r\n保留\r\n`
  const small = project(`${header}\r\n## 项目索引\r\n- 小索引\r\n${tail}`)
  const dropped = enforceGlobalPromptBudget([small], 0, 1)
  assert.equal(dropped.staticCount, 0)
  assert.deepEqual(dropped.degradedSteps, ['project_memory_dropped', 'protected_over_budget'])
  assert.equal(dropped.slots[0]!.content, `${header}\n\n${tail}`)
})

test('C03: the actual bound-project projection retains sources, rejected paths and read-only lookup', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-context-budget-'))
  const previous = process.env.OC_PROJECT_CONTEXT
  t.after(() => {
    if (previous === undefined) Reflect.deleteProperty(process.env, 'OC_PROJECT_CONTEXT')
    else process.env.OC_PROJECT_CONTEXT = previous
    rmSync(dir, { recursive: true, force: true })
  })
  process.env.OC_PROJECT_CONTEXT = '1'
  const dbPath = join(dir, 'project.db')
  const db = new Database(dbPath)
  const boardProjectId = '22222222-2222-4222-8222-222222222222'
  try {
    const board = createWorldStateBlackboard(db)
    board.compareAndSet({
      namespace: 'project', projectId: boardProjectId, key: 'falsified:old', expectedVersion: 0,
      value: 'OLD-INVALID', updatedBy: 'agent:main',
    })
    const facts = createDualTemporalMemoryStore(db)
    for (const [id, value] of [[boardProjectId, 'NEW-VALID'], ['other', 'NOT-OURS']] as const) {
      facts.assertFact({
        namespace: `project:${id}`, entityKey: 'orders', predicate: 'price', value,
        sourceRef: 'ticket:1719', validFrom: 1_000,
      })
    }
  } finally {
    db.close()
  }
  const build = (officialMemoryIndex: string | null) =>
    buildProjectMemorySlotWithLedger({
      agentId: 'main',
      ocp07DbPath: dbPath,
      frozenProjectContext: {
        boardProjectId, officialMemoryIndex, bound: true, contextVersion: 1, assetsRevision: 0,
        assets: [], workspaceSpec: null, workspaceCwd: null, cwdSource: null, instructions: null,
        projectMdSha256: null, skills: [], skillManifestSha256: '0'.repeat(64),
        officialMemory: [], officialMemoryManifestSha256: null,
      },
    }, async () => assert.fail('frozen index must not re-read the ledger'))
  const withIndex = await build(index)
  const withoutIndex = await build(null)
  assert.ok(withIndex && withoutIndex)
  assert.match(withIndex.content, /## 项目索引/)
  const [out] = enforceGlobalPromptBudget([withIndex], -1, 1).slots
  assert.deepEqual(out, withoutIndex)
  assert.match(out!.content, /### 当前有效结论\/假设[\s\S]*NEW-VALID \(ticket:1719\)/)
  assert.match(out!.content, /### 已证伪路径[\s\S]*world:falsified:old v1\] OLD-INVALID/)
  assert.match(out!.content, /oc-memory fact-history/)
  assert.doesNotMatch(out!.content, /NOT-OURS/)
})

const skills = { name: 'SKILLS', content: `# Skills\n\n${'s'.repeat(2_000)}` }
const assets = {
  name: 'PROJECT',
  content: `# PROJECT INSTRUCTIONS\nKEEP\n${PROJECT_ASSETS_START}\n${'p'.repeat(2_000)}\n${PROJECT_ASSETS_END}\nAFTER`,
}
const all = ['skill_search', 'skill_view', 'project_search']
const remote = (text: string, room: number, available: string[]) => {
  const catalog = compileCc5ToolCatalog(['Bash', ...available.map(n => `mcp__openclaude-memory__${n}`)]
    .map(name => ({ name, description: name, inputSchema: { type: 'object' } })))
  const suffix = `\n\n${cc5ToolNamingNotice(catalog, '/workspace')}`
  const limit = Buffer.byteLength(suffix) + room
  const output = cc5RemotePrompt(text, catalog, '/workspace', limit)
  assert.ok(output.endsWith(suffix) && Buffer.byteLength(output) <= limit)
  return output.slice(0, -suffix.length)
}

test('C03: remote re-fit keeps state on both passes and with no adjacent slots', () => {
  for (const prefix of ['', `# Platform capabilities\nRULE${SEPARATOR}`]) {
    const half = remote(prefix + memory, 4_000, [])
    assert.ok(half.startsWith(prefix + header) && half.endsWith(state))
    assert.match(half, /## 项目索引/)
    assert.equal(remote(prefix + memory, 500, []), `${prefix}${header}\n\n${state}`)
  }
})

test('C04: local and remote compact hints follow the current tool set, including revocation and recovery', () => {
  const slots = [skills, assets]
  for (const names of [all, [], ['skill_view'], ['skill_search'], ['project_search'], all]) {
    const result = enforceGlobalPromptBudget(slots, -1, 600, names)
    assert.deepEqual(result.degradedSteps, ['skills_l0', 'project_assets_compact'])
    const local = result.slots.map(s => s.content).join(SEPARATOR)
    const wire = remote(slots.map(s => s.content).join(SEPARATOR), 600, names)
    for (const text of [local, wire]) {
      assert.match(text, /KEEP[\s\S]*AFTER/)
      for (const name of all) assert.equal(text.includes(name), names.includes(name), text)
    }
  }
  assert.equal(enforceGlobalPromptBudget(slots, -1, 600).slots[0]!.content, CURSOR_SKILLS_COMPACT)
})

test('C03 + C04: rollback reproduces the original lossy trim and unconditional tool hints', (t) => {
  const previous = process.env.OC_CONTEXT_GOVERNANCE
  t.after(() => {
    if (previous === undefined) Reflect.deleteProperty(process.env, 'OC_CONTEXT_GOVERNANCE')
    else process.env.OC_CONTEXT_GOVERNANCE = previous
  })
  process.env.OC_CONTEXT_GOVERNANCE = 'projectState=off,toolClaims=off'
  const old = enforceGlobalPromptBudget(pressure(46_300), -1, 52_000)
  assert.equal(bytes(old.slots), 49_477)
  assert.doesNotMatch(old.slots[1]!.content, /NEW-VALID|OLD-INVALID/)
  const hints = enforceGlobalPromptBudget([skills, assets], -1, 600, [])
  assert.equal(hints.slots[0]!.content, CURSOR_SKILLS_COMPACT)
  assert.match(hints.slots[1]!.content, /project_search/)
})

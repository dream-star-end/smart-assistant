import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, test } from 'node:test'
import type { PromptSlotContext } from '../promptSlots.js'

const home = mkdtempSync(join(tmpdir(), 'oc-guide-'))
process.env.OPENCLAUDE_HOME = home
process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
delete process.env.OPENCLAUDE_PLATFORM_PROMPTS_DIR
delete process.env.OPENCLAUDE_V3_MASTER_BASE_URL
delete process.env.OPENCLAUDE_V3_CONTAINER_TOKEN
delete process.env.OC_CONTEXT_GOVERNANCE
const { buildAgentsSlot, buildPromptContext, PLATFORM_MCP_TOOL_NAMES, _platformPromptFallbacks } =
  await import('../promptSlots.js')
const { _internals: bundle } = await import('../promptPlatformBundle.js')

afterEach(() => {
  delete process.env.OC_CONTEXT_GOVERNANCE
  delete process.env.OPENCLAUDE_PLATFORM_PROMPTS_DIR
  process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
  bundle.resetForTests()
})
after(() => rmSync(home, { recursive: true, force: true }))

const progressive: PromptSlotContext = {
  agentId: 'main',
  provider: 'codex-native',
  model: 'gpt-6.3-astra',
  cacheLayout: 'static-first',
  availableMcpTools: [...PLATFORM_MCP_TOOL_NAMES],
  userRole: 'user',
  projectContext: null,
  delegateModelCatalog: null,
  deferCollaborators: () => {},
  deferSkills: () => {},
}

for (const channel of ['webchat', 'wechat']) {
  test(`compactGuide: ${channel} drops only four examples in the final prompt`, async () => {
    const ctx = { ...progressive, sessionKey: `agent:main:${channel}:dm:guide` }
    const original = await buildPromptContext(ctx)
    process.env.OC_CONTEXT_GOVERNANCE = 'compactGuide=on'
    const compact = await buildPromptContext(ctx)
    let expected = original.content
    for (const example of [
      '（DAG 画布/图/视频/配音/配乐/音效/字幕/导出）',
      '图生加 `--image <图片路径>`，',
      '(goal, agentId?, model?, context?, effort?, allowSelf?)',
      ' → `click/fill/press`',
    ]) {
      assert.ok(expected.includes(example))
      expected = expected.replace(example, '')
    }
    assert.equal(compact.content, expected)
    const before = original.applied.find((slot) => slot.name === 'AGENTS')!
    const after = compact.applied.find((slot) => slot.name === 'AGENTS')!
    assert.equal(before.bytes - after.bytes, Buffer.byteLength(original.content) - Buffer.byteLength(expected))
    assert.notEqual(before.meta?.static_sha256, after.meta?.static_sha256)
    assert.equal(compact.content.includes('微信通道操作技能'), channel === 'wechat')
    for (const kept of [
      'system_proposal', 'present_task_approval', 'request_user_input', 'browser_handoff',
      'skill_view("browser")', 'skill_view("media-studio")', 'oc-muse --help', 'delivery=conversation',
      '禁重发或转 H3', 'MUSE_VIDEO_REGION_BLOCKED', 'OC_COLLABORATORS_FILE', 'allowSelf: true',
      '工具或成员出现在列表中不代表委派授权', 'oc-archive recall', 'generated/', 'scansci-pdf',
    ]) assert.ok(compact.content.includes(kept), kept)
    process.env.OC_CONTEXT_GOVERNANCE = 'compactGuide=off'
    assert.equal((await buildPromptContext(ctx)).content, original.content)
  })
}

test('incomplete tools, evaluation, non-progressive or non-personal launches keep their guide', async () => {
  const original = await buildAgentsSlot(progressive)
  process.env.OC_CONTEXT_GOVERNANCE = 'compactGuide=on'
  for (const change of [
    { provider: 'ccb' }, { model: 'gpt-6.2-sol' }, { cacheLayout: 'legacy' },
    { deferCollaborators: undefined }, { deferSkills: undefined }, { skillEvalExclude: 'browser' },
    { availableMcpTools: undefined }, { availableMcpTools: ['skill_search', 'delegate_task'] },
  ] satisfies Partial<PromptSlotContext>[]) {
    const ctx = { ...progressive, ...change }
    const slot = await buildAgentsSlot(ctx)
    assert.ok(slot.content.includes('`click/fill/press`'))
  }
  process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '0'
  assert.deepEqual(await buildAgentsSlot(progressive), original)
})

test('a newer platform bundle is never edited, even if all known examples still occur', async () => {
  const source = _platformPromptFallbacks.PLATFORM_CAPABILITIES_FALLBACK + '\n# 新版规则\n'
  writeFileSync(join(home, 'platform-capabilities.md'), source)
  writeFileSync(join(home, 'memory-instructions.md'), '{{MEMORY_DIR}} {{MEMORY_MD}} {{USER_MD}}')
  writeFileSync(join(home, 'codex-preamble.md'), 'codex')
  writeFileSync(join(home, 'cursor-preamble.md'), 'cursor')
  process.env.OPENCLAUDE_PLATFORM_PROMPTS_DIR = home
  bundle.resetForTests()
  const original = await buildAgentsSlot(progressive)
  assert.match(original.content, /新版规则/)
  process.env.OC_CONTEXT_GOVERNANCE = 'compactGuide=on'
  assert.deepEqual(await buildAgentsSlot(progressive), original)
})

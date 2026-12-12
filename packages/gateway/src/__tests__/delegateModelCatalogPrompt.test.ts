import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DELEGATE_MODEL_SECTION_HEADING,
  DELEGATE_MODEL_SECTION_UNAVAILABLE,
  expandCursorPatterns,
  parseCursorSlug,
  renderCursorFamilies,
  renderDelegateModelSection,
  suggestDelegateModels,
} from '../delegateModelCatalogPrompt.js'
import { decideLocalExecution } from '../localExecution.js'
import { parseCatalogResponse } from '../modelCatalogClient.js'
import { buildAgentsSlot } from '../promptSlots.js'
import { _internals as _platformPromptInternals } from '../platformPrompts.js'

// 真实投影里 cursor 家族的形状(2026-09 LKG):fable 没有 -fast、gemini 只有 low/medium/high、
// grok/opus 有全档位 + -fast、sonnet 全档位无 -fast。压缩必须逐个还原,不能拼出不存在的组合。
const renderAllModels: typeof renderDelegateModelSection = input =>
  renderDelegateModelSection(input, { OC_SELFHOST_ENGINE_LOCAL_TURNS: '1' })

const CURSOR_REAL = [
  'cursor-gemini-3.8-flash-high', 'cursor-gemini-3.8-flash-low', 'cursor-gemini-3.8-flash-medium',
  'cursor-grok-4.6-high', 'cursor-grok-4.6-high-fast', 'cursor-grok-4.6-low', 'cursor-grok-4.6-low-fast',
  'cursor-grok-4.6-medium', 'cursor-grok-4.6-medium-fast', 'cursor-grok-4.6-xhigh', 'cursor-grok-4.6-xhigh-fast',
  'cursor-opus-4.8-high', 'cursor-opus-4.8-high-fast', 'cursor-opus-4.8-low', 'cursor-opus-4.8-low-fast',
  'cursor-opus-4.8-max', 'cursor-opus-4.8-max-fast', 'cursor-opus-4.8-medium', 'cursor-opus-4.8-medium-fast',
  'cursor-opus-4.8-xhigh', 'cursor-opus-4.8-xhigh-fast',
  'cursor-opus-5-high', 'cursor-opus-5-high-fast', 'cursor-opus-5-low', 'cursor-opus-5-low-fast',
  'cursor-opus-5-max', 'cursor-opus-5-max-fast', 'cursor-opus-5-medium', 'cursor-opus-5-medium-fast',
  'cursor-opus-5-xhigh', 'cursor-opus-5-xhigh-fast',
  'cursor-fable-5.1-high', 'cursor-fable-5.1-low', 'cursor-fable-5.1-max', 'cursor-fable-5.1-medium', 'cursor-fable-5.1-xhigh',
  'cursor-sonnet-5-high', 'cursor-sonnet-5-low', 'cursor-sonnet-5-max', 'cursor-sonnet-5-medium', 'cursor-sonnet-5-xhigh',
]

const mk = (
  ids: readonly string[],
  engine: 'ccb' | 'codex' | 'grok' | 'cursor' | 'antigravity',
  available = true,
) => ids.map((modelId) => ({ modelId, engine, available }))

describe('parseCursorSlug', () => {
  it('拆出 family / effort / fast', () => {
    assert.deepEqual(parseCursorSlug('cursor-opus-5-high-fast'), { family: 'cursor-opus-5', effort: 'high', fast: true })
    assert.deepEqual(parseCursorSlug('cursor-fable-5.1-xhigh'), { family: 'cursor-fable-5.1', effort: 'xhigh', fast: false })
  })
  it('非 cursor / 未知档位 → null(原样列出,不进压缩)', () => {
    assert.equal(parseCursorSlug('gpt-6-astra'), null)
    assert.equal(parseCursorSlug('cursor-foo-ultra'), null)
    assert.equal(parseCursorSlug('cursor-high'), null)
  })
})

describe('renderCursorFamilies:压缩后展开必须与输入集合逐个相等', () => {
  it('真实 41 个 cursor slug 往返无损', () => {
    const patterns = renderCursorFamilies(CURSOR_REAL)
    const expanded = expandCursorPatterns(patterns).sort()
    assert.deepEqual(expanded, [...CURSOR_REAL].sort())
  })
  it('fable 无 -fast、gemini 缺 xhigh/max:不会拼出不存在的组合', () => {
    const patterns = renderCursorFamilies(CURSOR_REAL)
    const joined = patterns.join('\n')
    assert.match(joined, /^cursor-fable-5\.1-\{low,medium,high,xhigh,max\}$/m)
    assert.doesNotMatch(joined, /cursor-fable-5\.1-\{[^}]*\}\[-fast\]/)
    assert.match(joined, /^cursor-gemini-3\.8-flash-\{low,medium,high\}$/m)
    assert.match(joined, /^cursor-opus-5-\{low,medium,high,xhigh,max\}\[-fast\]$/m)
    assert.match(joined, /^cursor-grok-4\.6-\{low,medium,high,xhigh\}\[-fast\]$/m)
    const expanded = new Set(expandCursorPatterns(patterns))
    assert.ok(!expanded.has('cursor-fable-5.1-high-fast'))
    assert.ok(!expanded.has('cursor-gemini-3.8-flash-max'))
    assert.ok(!expanded.has('cursor-grok-4.6-max'))
  })
  it('plain 与 fast 档位集不同 → 分两行精确列出', () => {
    const patterns = renderCursorFamilies(['cursor-x-1-low', 'cursor-x-1-high', 'cursor-x-1-high-fast'])
    assert.deepEqual(patterns, ['cursor-x-1-{low,high}', 'cursor-x-1-high-fast'])
    assert.deepEqual(expandCursorPatterns(patterns).sort(), ['cursor-x-1-high', 'cursor-x-1-high-fast', 'cursor-x-1-low'])
  })
  it('解析不出的 cursor slug 原样附在末尾', () => {
    const patterns = renderCursorFamilies(['cursor-weird', 'cursor-opus-5-high'])
    assert.deepEqual(patterns, ['cursor-opus-5-high', 'cursor-weird'])
  })
})

describe('renderDelegateModelSection', () => {
  const models = [
    ...mk(['deepseek-v4-flash', 'MiniMax-M4', 'glm-5.3-zai', 'kimi-k3'], 'ccb'),
    ...mk(['gpt-6-astra', 'gpt-5.6-sol'], 'codex'),
    ...mk(['deepseek-v4-pro'], 'ccb', false), // 不可用:不得出现
    ...mk(['grok-build'], 'grok'),
    ...mk(['antigravity-gemini-4-neon', 'antigravity-claude-sonnet-5.5'], 'antigravity'),
    ...mk(CURSOR_REAL, 'cursor'),
  ]
  it('按 engine 分组、只列四大家族 available、不含易变投影戳与在线缓存态、声明服务端重校验', () => {
    const s = renderAllModels({ models, projectionRevision: 'rev-42', verifiedAt: 1 })
    assert.ok(s.startsWith(DELEGATE_MODEL_SECTION_HEADING))
    assert.doesNotMatch(s, /rev-42|已在线核验|仅本地缓存/)
    assert.match(s, /服务端仍会重新校验/)
    assert.match(s, /Gemini \/ GPT \/ MiniMax \/ DeepSeek \/ Kimi/)
    assert.match(s, /DELEGATE_MODEL_FAMILY_NOT_ALLOWED/)
    assert.match(s, /^- CCB: `MiniMax-M4`, `deepseek-v4-flash`, `kimi-k3`$/m)
    assert.match(s, /^- Codex: `gpt-5\.6-sol`, `gpt-6-astra`$/m)
    assert.match(s, /^- Antigravity: `antigravity-gemini-4-neon`$/m)
    assert.match(s, /^- Cursor: `cursor-gemini-3\.8-flash-\{low,medium,high\}`$/m)
    for (const forbidden of [
      'deepseek-v4-pro',
      'grok-build',
      'glm-5.3-zai',
      'antigravity-claude-sonnet-5.5',
      'cursor-grok-4.6',
      'cursor-fable-5.1',
      'cursor-opus-5',
      'cursor-sonnet-5',
    ]) {
      assert.ok(!s.includes(forbidden), `非四大家族或不可用型号不得列出: ${forbidden}`)
    }
  })
  it('verifiedAt / projectionRevision 变化不改变渲染字节（缓存前缀稳定）', () => {
    const online = renderAllModels({ models, projectionRevision: 'rev-1', verifiedAt: 100 })
    const cached = renderAllModels({ models, projectionRevision: 'rev-2', verifiedAt: 0 })
    assert.equal(online, cached)
  })
  it('投影为空 → 明确提示不要填 model', () => {
    const s = renderAllModels({ models: [], projectionRevision: 'r', verifiedAt: 1 })
    assert.match(s, /没有可用型号;委派时不要填 `model`/)
  })
  it('整段 token 预算:真实规模投影 < 900 字符', () => {
    const s = renderAllModels({ models, projectionRevision: 'rev-42', verifiedAt: 1 })
    assert.ok(s.length < 900, `section too long: ${s.length}`)
  })
})

describe('suggestDelegateModels(DELEGATE_MODEL_UNKNOWN 自愈候选)', () => {
  const pool = [
    ...mk(['gpt-6-astra', 'gpt-6-astra-1m', 'gpt-5.6-sol', 'qwen3.8-max'], 'codex'),
    ...mk(['glm-5.3-zai', 'kimi-k3'], 'ccb'),
    ...mk(['gpt-6-secret'], 'codex', false),
  ]
  it("'gpt-6' → 前缀命中 gpt-6-astra / gpt-6-astra-1m,不含不可用型号", () => {
    const s = suggestDelegateModels('gpt-6', pool)
    assert.deepEqual(s.slice(0, 2), ['gpt-6-astra', 'gpt-6-astra-1m'])
    assert.ok(!s.includes('gpt-6-secret'))
  })
  it('拼写小错 → 编辑距离命中', () => {
    assert.deepEqual(suggestDelegateModels('kimi-k4', pool), ['kimi-k3'])
    assert.deepEqual(suggestDelegateModels('glm-5.3-zai ', pool)[0], 'glm-5.3-zai')
  })
  it('完全不相关 → 空数组(调用方引导看列表)', () => {
    assert.deepEqual(suggestDelegateModels('claude-opus-9', pool), [])
    assert.deepEqual(suggestDelegateModels('', pool), [])
  })
  it('最多 limit 个', () => {
    assert.equal(suggestDelegateModels('gpt', pool, 2).length, 2)
  })
})

describe('buildAgentsSlot 注入「委派可用型号」', () => {
  it('ctx 注入投影 → 段出现在 slot 里', async () => {
    const savedExempt = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
    try {
      const slot = await buildAgentsSlot({
        agentId: 'main',
        model: 'glm-5.3-zai',
        delegateModelCatalog: {
          models: [
            ...mk(['deepseek-v4-flash'], 'ccb'),
            ...mk(['gpt-6-astra'], 'codex'),
            ...mk(['cursor-grok-4.6-high'], 'cursor'),
          ],
          projectionRevision: 'p1',
          verifiedAt: 5,
        },
      })
      assert.match(slot.content, /## 委派可用型号/)
      assert.match(slot.content, /- CCB: `deepseek-v4-flash`/)
      const section = slot.content.slice(slot.content.indexOf(DELEGATE_MODEL_SECTION_HEADING))
        .split(/\n## /)[0]
      assert.match(section, /- Codex: `gpt-6-astra`/)
      assert.doesNotMatch(section, /- Cursor:/)
    } finally {
      if (savedExempt !== undefined) process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = savedExempt
    }
  })
  it('无投影(null)→ 提示行而非静默消失', async () => {
    const slot = await buildAgentsSlot({ agentId: 'main', model: 'glm-5.3-zai', delegateModelCatalog: null })
    assert.ok(slot.content.includes(DELEGATE_MODEL_SECTION_UNAVAILABLE))
  })
  it('false → 整段不注入', async () => {
    const slot = await buildAgentsSlot({ agentId: 'main', model: 'glm-5.3-zai', delegateModelCatalog: false })
    assert.doesNotMatch(slot.content, /## 委派可用型号/)
  })
  it('静态契约四条 + 最小示例随 platform-capabilities 进入 slot', async () => {
    // 容器里 OPENCLAUDE_PLATFORM_PROMPTS_DIR 指向已部署(旧)bundle;这里断言的是源码 fallback。
    const saved = process.env.OPENCLAUDE_PLATFORM_PROMPTS_DIR
    delete process.env.OPENCLAUDE_PLATFORM_PROMPTS_DIR
    _platformPromptInternals.resetForTests()
    try {
      const slot = await buildAgentsSlot({ agentId: 'main', model: 'glm-5.3-zai', delegateModelCatalog: false })
      assertStaticContract(slot.content)
      assert.match(slot.content, /仅在当前运行模式与用户授权允许时委派/)
      assert.match(slot.content, /工具或成员出现在列表中不代表委派授权/)
      assert.doesNotMatch(slot.content, /按收益机会式委派|时主动委派/)
    } finally {
      if (saved !== undefined) process.env.OPENCLAUDE_PLATFORM_PROMPTS_DIR = saved
      _platformPromptInternals.resetForTests()
    }
  })
})

function assertStaticContract(content: string): void {
  assert.match(content, /委派参数契约/)
  assert.match(content, /唯一必填字段是 `goal`/)
  assert.match(content, /`agentId` 是平台成员 id/)
  assert.match(content, /allowSelf: true/)
  assert.match(content, /`gpt-6\.3` 不是 `gpt-6\.3-astra`/)
  assert.match(content, /delegate_task\(\{ goal: "\.\.\.", agentId: "coding-assistant" \}\)/)
}


describe('commercial delegation catalog matches billed execution', () => {
  const models = [
    { modelId: 'deepseek-v4-flash', engine: 'ccb' as const, available: true },
    { modelId: 'MiniMax-M4', engine: 'ccb' as const, available: true },
    { modelId: 'grok-build', engine: 'grok' as const, available: true },
    { modelId: 'gpt-6-astra', engine: 'codex' as const, available: true },
    { modelId: 'antigravity-gemini-4-neon', engine: 'antigravity' as const, available: true },
    { modelId: 'cursor-gemini-3.8-flash-high', engine: 'cursor' as const, available: true },
    { modelId: 'zcode-glm-5.3', engine: 'zcode' as const, available: true },
    { modelId: 'glm-5.3-flash-go', engine: 'ccb' as const, available: true },
    { modelId: 'antigravity-claude-sonnet-5.5', engine: 'antigravity' as const, available: true },
    { modelId: 'antigravity-gpt-oss-120b', engine: 'antigravity' as const, available: true },
  ]
  const input = { models, projectionRevision: 'contract', verifiedAt: 1 }
  it('every advertised commercial slug passes billed_delegate local preflight (including Antigravity Gemini & MiniMax-M4)', () => {
    const text = renderDelegateModelSection(input, {})
    const catalog = parseCatalogResponse({ projection_revision: 'contract', security_epoch: '1',
      models: models.map(m => ({ model_id: m.modelId, display_name: m.modelId,
        engine: m.engine, provider_id: m.engine, context_window: 200000,
        supported_efforts: [], supports_vision: false, capability_zero: false, supports_thinking: false })) })
    const advertised = [...text.matchAll(/^- [^:]+: (.+)$/gm)]
      .flatMap(line => [...line[1].matchAll(/`([^`]+)`/g)].map(match => match[1]))
    assert.deepEqual(advertised, [
      'MiniMax-M4',
      'deepseek-v4-flash',
      'gpt-6-astra',
      'antigravity-gemini-4-neon',
    ])
    for (const model of advertised) {
      assert.doesNotThrow(() => decideLocalExecution({ view: catalog, agent: { id: 'member' },
        model, kind: 'billed_delegate', env: {} }))
    }
    assert.ok(!text.includes('cursor-gemini-3.8-flash-high'))
    assert.throws(
      () => decideLocalExecution({ view: catalog, agent: { id: 'member' },
        model: 'cursor-gemini-3.8-flash-high', kind: 'billed_delegate', env: {} }),
      (err: unknown) => (err as { code?: string })?.code === 'DELEGATE_CODEX_UNSUPPORTED',
    )
    for (const forbidden of [
      'grok-build',
      'zcode-glm-5.3',
      'glm-5.3-flash-go',
      'antigravity-claude-sonnet-5.5',
      'antigravity-gpt-oss-120b',
    ]) {
      assert.ok(!text.includes(forbidden), forbidden)
      assert.throws(
        () => decideLocalExecution({ view: catalog, agent: { id: 'member' },
          model: forbidden, kind: 'billed_delegate', env: {} }),
        (err: unknown) => (err as { code?: string })?.code === 'DELEGATE_MODEL_FAMILY_NOT_ALLOWED',
      )
    }
    assert.match(text, /DELEGATE_MODEL_FAMILY_NOT_ALLOWED/)
    assert.match(text, /DELEGATE_CODEX_UNSUPPORTED/)
  })
  it('selfhost exemption retains 4-family engines (including MiniMax-M4 & cursor-gemini) while excluding retired Grok and non-4-family models', () => {
    const text = renderDelegateModelSection(input, { OC_SELFHOST_ENGINE_LOCAL_TURNS: '1' })
    for (const allowed of [
      'MiniMax-M4',
      'deepseek-v4-flash',
      'gpt-6-astra',
      'antigravity-gemini-4-neon',
      'cursor-gemini-3.8-flash-high',
    ]) {
      assert.ok(text.includes(allowed), allowed)
    }
    for (const forbidden of [
      'grok-build',
      'zcode-glm-5.3',
      'glm-5.3-flash-go',
      'antigravity-claude-sonnet-5.5',
      'antigravity-gpt-oss-120b',
    ]) {
      assert.ok(!text.includes(forbidden), `selfhost must still hide non-4-family / retired Grok: ${forbidden}`)
    }
  })
})

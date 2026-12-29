// Mechanical two-hop discovery & anti-truncation benchmark (OCV5-1610).
// Verifies that without pre-stuffing the legacy 29KB ui.md into the system prompt,
// an agent given ONLY the resident INTELLIGENT_UI_PROMPT can discover and load all
// on-demand references via both `oc-system skill ...` and `ccb-baseline/skills/*/SKILL.md`,
// with every document <= 6,144 UTF-8 bytes, core primitives in the first 70 lines,
// and zero over-suppressive / misleading gating copy.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  INTELLIGENT_UI_PROMPT,
  TASKBOARD_UI_PROMPT,
  buildIntelligentUiPrompt,
} from '../../packages/commercial/src/intelligentUi/index.ts'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../..')
const ocSystemPy = join(
  repoRoot,
  'packages/commercial/agent-sandbox/platform-runtime/bin/oc-system.py',
)
const ccbSkillsDir = join(
  repoRoot,
  'packages/commercial/agent-sandbox/ccb-baseline/skills',
)

const MAX_ON_DEMAND_DOC_BYTES = 6_000
const MAX_RESIDENT_IUI_PROMPT_BYTES = 1_100
const MAX_RESIDENT_IUI_SLOT_BYTES = 1_420

const FORBIDDEN_MISLEADING_PHRASES = [
  '仅 Web 聊天明确启用 openui 时',
  '仅在明确启用 openui 时',
  '普通文字优先',
  '技术问答、审批、只读分享不用',
  '尽量少用',
  '非必要不用',
  '只读分享不用',
  '任务看板/只读分享/审批不用',
  '只读分享与审批不用',
]

const CORE_16_UI_COMPONENTS = [
  'table',
  'chart',
  'stats',
  'progress',
  'kv',
  'compare',
  'steps',
  'timeline',
  'tabs',
  'choice',
  'form',
  'draft',
  'callout',
  'runbook',
  'deliverables',
  'citations',
]

function runOcSystemSkill(...topics) {
  const res = spawnSync('python3', [ocSystemPy, 'skill', ...topics], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 10_000,
  })
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  }
}

function firstLines(text, count = 70) {
  return text.replaceAll('\r\n', '\n').split('\n').slice(0, count).join('\n')
}

function assertNoForbiddenCopy(label, text) {
  for (const phrase of FORBIDDEN_MISLEADING_PHRASES) {
    assert.equal(
      text.includes(phrase),
      false,
      `${label} must not contain misleading/over-suppressive phrase: ${JSON.stringify(phrase)}`,
    )
  }
}

test('Hop 1: resident INTELLIGENT_UI_PROMPT stays compact (no 29KB pre-stuffing) and exposes two-hop pointers + inline openui grammar', () => {
  const promptBytes = Buffer.byteLength(INTELLIGENT_UI_PROMPT, 'utf8')
  const fullSlot = buildIntelligentUiPrompt({ componentsEnabled: true, predictionEnabled: true })
  assert.ok(fullSlot, 'full INTELLIGENT_UI slot must be non-null when enabled')
  const slotBytes = Buffer.byteLength(fullSlot, 'utf8')

  assert.ok(
    promptBytes <= MAX_RESIDENT_IUI_PROMPT_BYTES,
    `INTELLIGENT_UI_PROMPT=${promptBytes}B exceeds ${MAX_RESIDENT_IUI_PROMPT_BYTES}B`,
  )
  assert.ok(
    slotBytes <= MAX_RESIDENT_IUI_SLOT_BYTES,
    `INTELLIGENT_UI slot=${slotBytes}B exceeds ${MAX_RESIDENT_IUI_SLOT_BYTES}B`,
  )

  for (const comp of CORE_16_UI_COMPONENTS) {
    assert.match(TASKBOARD_UI_PROMPT, new RegExp(`\\b${comp}\\b`), `TASKBOARD_UI_PROMPT missing ${comp}`)
  }
  for (const prim of ['Experiment', 'Diagram', 'Slider', 'Bars', 'Trend', 'CompareTrend', 'Scene3D', 'Science']) {
    assert.match(INTELLIGENT_UI_PROMPT, new RegExp(`\\b${prim}\\b`), `INTELLIGENT_UI_PROMPT missing ${prim}`)
  }
  assert.ok(INTELLIGENT_UI_PROMPT.includes('root = Col([...])'))
  assert.match(INTELLIGENT_UI_PROMPT, /\$x\s*=/)
  assert.match(TASKBOARD_UI_PROMPT, /2-3行进度回执[^\n]*`callout`[^\n]*`steps`[^\n]*勿套`table`/)
  assert.match(TASKBOARD_UI_PROMPT, /不重复手写同内容 Markdown 表格/)
  assert.match(INTELLIGENT_UI_PROMPT, /灵敏度估算\(成本\/配额\/并发容量\/预算\)、多维方案交互权衡[^\n]*优先直出 `openui`/)
  assert.match(INTELLIGENT_UI_PROMPT, /静态盘点不硬套/)
  assert.match(INTELLIGENT_UI_PROMPT, /默认态快照/)

  // Extract advertised skill_view("...") and oc-system skill <topic> pointers directly from Hop 1 text
  const skillViews = [...INTELLIGENT_UI_PROMPT.matchAll(/skill_view\("([^"]+)"\)/g)].map((m) => m[1])
  assert.deepEqual(skillViews, ['intelligent-ui', 'openui'])

  const cliTopics = [...INTELLIGENT_UI_PROMPT.matchAll(/oc-system\s+skill\s+([a-z0-9-]+)/g)].map((m) => m[1])
  assert.deepEqual(cliTopics, ['ui', 'openui'])

  assertNoForbiddenCopy('INTELLIGENT_UI_PROMPT', INTELLIGENT_UI_PROMPT)
})

test('Hop 2A: real oc-system skill CLI resolves ui/openui/openui-visual/openui-science (and subtopic aliases) within <=6,000B & first-70-line budgets', () => {
  assert.equal(existsSync(ocSystemPy), true, `missing ${ocSystemPy}`)

  const specs = [
    {
      args: ['ui'],
      aliases: [],
      head70Tokens: [
        ...CORE_16_UI_COMPONENTS,
        '按形态选型',
        '2–3 行简短状态/进度回执优先用短句、`callout` 或 `steps`',
        '不在正文重复手写同内容 Markdown 表格',
        '普通静态盘点/排障验收用静态 `ui`，不硬套 `openui`',
        '并发容量',
        '多维方案权衡',
        '默认态静态快照',
        'root = Col(',
        'Experiment',
        'Slider',
        'openui-visual',
        'openui-science',
      ],
    },
    {
      args: ['openui'],
      aliases: [['ui', 'openui']],
      head70Tokens: [
        '不仅限于数学/科研绘图',
        '成本测算',
        '多维方案对比',
        '评测指标权衡',
        '普通静态盘点、排障验收与状态回执用静态 `ui`，不硬套 `openui`',
        '并发容量',
        '默认初始态静态快照',
        '峰值并发',
        'QPS',
        'root = Col(',
        'Experiment',
        'Slider',
        'Outcome',
        'Bars',
        'Trend',
        'Breakdown',
        'CompareTrend',
        'Walkthrough',
        'Playback',
        'Scenario',
      ],
    },
    {
      args: ['openui-visual'],
      aliases: [['ui', 'visual'], ['ui', 'openui-visual']],
      head70Tokens: ['Diagram', 'DragDiagram', 'Timeline', 'Scene3D', 'MediaCanvas', 'VisualSheet', 'Cinema', 'Lab'],
    },
    {
      args: ['openui-science'],
      aliases: [['ui', 'science'], ['ui', 'openui-science']],
      head70Tokens: ['Science', 'ScienceBoard', 'vlbi', 'heatmap', 'surface', 'generated/', 'oc-science'],
    },
  ]

  for (const spec of specs) {
    const label = `oc-system skill ${spec.args.join(' ')}`
    const res = runOcSystemSkill(...spec.args)
    assert.equal(res.status, 0, `${label} exited ${res.status}: ${res.stderr}`)

    const bytes = Buffer.byteLength(res.stdout, 'utf8')
    assert.ok(bytes > 500 && bytes <= MAX_ON_DEMAND_DOC_BYTES, `${label} bytes=${bytes} must be in (500, ${MAX_ON_DEMAND_DOC_BYTES}]`)
    assertNoForbiddenCopy(label, res.stdout)

    const head70 = firstLines(res.stdout, 70)
    for (const token of spec.head70Tokens) {
      assert.equal(head70.includes(token), true, `${label} first 70 lines missing core token: ${token}`)
    }

    for (const aliasArgs of spec.aliases) {
      const aliasRes = runOcSystemSkill(...aliasArgs)
      assert.equal(aliasRes.status, 0, `alias ${aliasArgs.join(' ')} failed: ${aliasRes.stderr}`)
      assert.equal(aliasRes.stdout, res.stdout, `alias ${aliasArgs.join(' ')} output diverged from ${label}`)
    }
  }

  // Invalid subtopics fail closed
  assert.notEqual(runOcSystemSkill('ui', 'unknown-subtopic').status, 0)
  assert.notEqual(runOcSystemSkill('tasks', 'openui').status, 0)
})

test('Hop 2B: SkillStore ccb-baseline/skills/{intelligent-ui,openui}/SKILL.md satisfy <=6,000B, frontmatter, first-70-line coverage, and clean copy', () => {
  const skillSpecs = [
    {
      name: 'intelligent-ui',
      head70Tokens: [
        ...CORE_16_UI_COMPONENTS,
        '按形态选型',
        '2–3 行简短状态/进度回执优先用短句、`callout` 或 `steps`',
        '不在正文重复手写同内容 Markdown 表格',
        '普通静态盘点/排障验收用静态 `ui`，不硬套 `openui`',
        '并发容量',
        '多维方案权衡',
        '默认态静态快照',
        'root = Col(',
        'Experiment',
        'Slider',
        'skill_view("openui")',
      ],
    },
    {
      name: 'openui',
      head70Tokens: [
        '不仅限于数学/科研绘图',
        '成本测算',
        '多维方案对比',
        '评测指标权衡',
        '普通静态盘点、排障验收与状态回执用静态 `ui`，不硬套 `openui`',
        '并发容量',
        '默认初始态静态快照',
        '峰值并发',
        'QPS',
        'root = Col(',
        'Experiment',
        'Slider',
        'Outcome',
        'CompareTrend',
        'Diagram',
        'Scene3D',
        'Science',
        'ScienceBoard',
      ],
    },
  ]

  for (const spec of skillSpecs) {
    const filePath = join(ccbSkillsDir, spec.name, 'SKILL.md')
    assert.equal(existsSync(filePath), true, `missing baseline skill: ${filePath}`)
    const content = readFileSync(filePath, 'utf8')
    const bytes = Buffer.byteLength(content, 'utf8')
    assert.ok(
      bytes > 500 && bytes <= MAX_ON_DEMAND_DOC_BYTES,
      `${spec.name}/SKILL.md bytes=${bytes} must be in (500, ${MAX_ON_DEMAND_DOC_BYTES}]`,
    )
    assert.match(content, new RegExp(`^---\\r?\\n[\\s\\S]*?name:\\s*${spec.name}\\b[\\s\\S]*?tags:\\s*\\[[^\\]]+\\][\\s\\S]*?---\\r?\\n`))
    assertNoForbiddenCopy(`${spec.name}/SKILL.md`, content)

    const head70 = firstLines(content, 70)
    for (const token of spec.head70Tokens) {
      assert.equal(head70.includes(token), true, `${spec.name}/SKILL.md first 70 lines missing core token: ${token}`)
    }
  }
})

/**
 * teamMode.ts —— 团队模式两策略(审议 / 执行)纯逻辑单测。
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/teamMode.test.ts
 */
import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { type LocalCatalogView, parseCatalogResponse } from '../modelCatalogClient.js'
import {
  DELIBERATION_PANEL_PREFERENCE,
  REVIEW_DRAFT_MAX_CHARS,
  buildTeamPreamble,
  buildTeamReviewContext,
  extractArtifactPaths,
  formatReviewEvidence,
  modelFamily,
  parseTeamReviewMode,
  pickDeliberationPanel,
  pickReviewerModel,
} from '../teamMode.js'

function row(model_id: string, engine: string, available = true): Record<string, unknown> {
  return {
    model_id,
    display_name: model_id,
    engine,
    provider_id: engine,
    context_window: 128000,
    supported_efforts: ['low', 'medium', 'high'],
    supports_vision: false,
    capability_zero: false,
    supports_thinking: false,
    default_effort: 'medium',
    available,
  }
}

function view(models: Array<Record<string, unknown>>): LocalCatalogView {
  return parseCatalogResponse({ models, projection_revision: 'p1', security_epoch: '1' })
}

const FULL = view([
  row('glm-5.3-zai', 'ccb'),
  row('gpt-6.3-astra', 'codex'),
  row('gpt-6.2-astra', 'codex'),
  row('gpt-6.2-sol', 'codex'),
  row('gpt-6-astra', 'codex'),
  row('gpt-5.6-sol', 'codex'),
  row('gpt-5.6-terra', 'codex'),
  row('antigravity-gemini-4-neon', 'antigravity'),
  row('antigravity-gemini-4-carbon', 'antigravity'),
  row('grok-build', 'grok'),
  row('MiniMax-M4', 'ccb'),
  row('deepseek-v4-pro', 'ccb'),
  row('deepseek-v4-flash', 'ccb'),
  row('kimi-k3', 'ccb'),
  row('MiniMax-M3', 'ccb'),
  row('cursor-grok-4.6-high', 'cursor'),
  row('glm-5.3', 'ccb', false),
])

describe('modelFamily', () => {
  it('同家族归并、跨家族区分（委托 protocol resolveCanonicalModelFamily）', () => {
    assert.equal(modelFamily('gpt-5.6-sol'), modelFamily('gpt-5.6-terra'))
    assert.equal(modelFamily('deepseek-v4-pro'), modelFamily('deepseek-v4-flash'))
    assert.notEqual(modelFamily('glm-5.3-zai'), modelFamily('grok-build'))
    assert.equal(modelFamily('cursor-grok-4.6-high'), 'xai')
    assert.equal(modelFamily('box-api-claude-opus-5-5'), 'anthropic')
    assert.equal(modelFamily('antigravity-gpt-oss-120b'), 'gpt_oss')
    assert.equal(modelFamily('cursor-auto'), 'cursor_auto')
    // 认不出的按自身当独立家族
    assert.equal(modelFamily('some-new-model'), 'some-new-model')
  })
})

describe('pickDeliberationPanel', () => {
  it('默认 3 个不同四大家族强档(反重力优先 + GPT + MiniMax-M4),排除队长型号所在家族,排除 cursor 与退役 Grok', () => {
    const panel = pickDeliberationPanel(FULL, { excludeModel: 'glm-5.3-zai' })
    assert.equal(panel.length, 3)
    const fams = new Set(panel.map((p) => p.family))
    assert.equal(fams.size, 3)
    assert.ok(!fams.has('zhipu'), '非四大家族不进 panel')
    assert.ok(!fams.has('xai'), '退役 Grok 不进 panel')
    assert.ok(!panel.some((p) => p.engine === 'cursor'))
    assert.deepEqual(
      panel.map((p) => p.modelId),
      ['antigravity-gemini-4-neon', 'gpt-6.3-astra', 'MiniMax-M4'],
    )
  })

  it('requireLocalEngines(商业生产非豁免)可选用全部商业可委派四大家族引擎(codex/antigravity/ccb)并排除 cursor 与退役 Grok', () => {
    const panel = pickDeliberationPanel(FULL, {
      excludeModel: 'gpt-6.3-astra',
      requireLocalEngines: true,
    })
    assert.ok(!panel.some((p) => p.engine === 'cursor'))
    assert.deepEqual(
      panel.map((p) => p.modelId),
      ['antigravity-gemini-4-neon', 'MiniMax-M4', 'deepseek-v4-flash'],
    )
  })

  it('投影不够多样时返回能凑到的(不抛),且绝不补入非允许家族模型', () => {
    const small = view([
      row('glm-5.3-zai', 'ccb'),
      row('qwen3.7-plus-go', 'ccb'),
      row('deepseek-v4-flash', 'ccb'),
    ])
    const panel = pickDeliberationPanel(small, { excludeModel: 'glm-5.3-zai' })
    assert.deepEqual(
      panel.map((p) => p.modelId),
      ['deepseek-v4-flash'],
    )
    assert.deepEqual(pickDeliberationPanel(view([]), {}), [])
  })

  it('DELIBERATION_PANEL_PREFERENCE 收紧为反重力优先的四大家族强档优先池 (OCV5-1090)', () => {
    assert.deepEqual([...DELIBERATION_PANEL_PREFERENCE], [
      'antigravity-gemini-4-neon',
      'antigravity-gemini-4-carbon',
      'gpt-6.3-astra',
      'gpt-6.2-sol',
      'MiniMax-M4',
      'deepseek-v4-flash',
    ])
  })
})

describe('pickReviewerModel', () => {
  it('审查员 ≠ 队长家族且限定四大家族;审议时还避开 panel 成员', () => {
    assert.equal(pickReviewerModel(FULL, { leaderModel: 'glm-5.3-zai' }), 'antigravity-gemini-4-neon')
    assert.equal(
      pickReviewerModel(FULL, {
        leaderModel: 'glm-5.3-zai',
        avoidModels: ['antigravity-gemini-4-neon', 'gpt-6.2-astra', 'MiniMax-M4'],
      }),
      'deepseek-v4-flash',
    )
    // 商业模式 requireLocalEngines 同样能跨 codex/antigravity/ccb 选审查员
    assert.equal(
      pickReviewerModel(FULL, {
        leaderModel: 'gpt-6.2-astra',
        requireLocalEngines: true,
      }),
      'antigravity-gemini-4-neon',
    )
    // 队长就是 sol → 审查员不能是 openai 家族(terra 也不行)
    const r = pickReviewerModel(FULL, { leaderModel: 'gpt-5.6-sol' })
    assert.ok(r && modelFamily(r) !== 'openai')
  })

  it('同时存在 gpt-6.3-astra、gpt-6.2-astra 与 gpt-6-astra 时审议/审查优先选择 gpt-6.3-astra', () => {
    const with63 = view([
      row('glm-5.3-zai', 'ccb'),
      row('gpt-6-astra', 'codex'),
      row('gpt-6.2-astra', 'codex'),
      row('gpt-6.3-astra', 'codex'),
      row('grok-build', 'grok'),
      row('deepseek-v4-flash', 'ccb'),
    ])
    const panel = pickDeliberationPanel(with63, { excludeModel: 'glm-5.3-zai' })
    assert.equal(panel[0]?.modelId, 'gpt-6.3-astra')
    assert.equal(pickReviewerModel(with63, { leaderModel: 'glm-5.3-zai' }), 'gpt-6.3-astra')
  })

  it('家族全被占时退化为只避开精确型号;彻底选不出(或只剩非四大家族)→ undefined', () => {
    const only = view([row('gpt-6.2-astra', 'codex'), row('gpt-6.2-sol', 'codex')])
    // 只剩同家族两款四大家族模型:严格轮选不出,宽松轮选到另一款(不是队长本尊即可)
    assert.equal(pickReviewerModel(only, { leaderModel: 'gpt-6.2-astra' }), 'gpt-6.2-sol')
    assert.equal(
      pickReviewerModel(view([row('glm-5.3-zai', 'ccb'), row('glm-5.2', 'ccb')]), {
        leaderModel: 'glm-5.3-zai',
      }),
      undefined,
    )
  })
})

describe('review evidence + templates', () => {
  it('extractArtifactPaths 抓 generated 路径并去重', () => {
    const txt =
      '报告在 `/home/agent/.openclaude/generated/a.md`,数据 /home/agent/.openclaude/generated/b.csv 。再提一次 /home/agent/.openclaude/generated/a.md'
    assert.deepEqual(extractArtifactPaths(txt), [
      '/home/agent/.openclaude/generated/a.md',
      '/home/agent/.openclaude/generated/b.csv',
    ])
    assert.deepEqual(extractArtifactPaths(undefined), [])
  })

  it('formatReviewEvidence 剔除审查员自身行、标注型号与产物', () => {
    const s = formatReviewEvidence([
      {
        runId: 'r1',
        agentId: 'coding-assistant',
        model: 'grok-build',
        goal: '修 bug',
        status: 'ok',
        resultSummary: '改好了,见 /home/agent/.openclaude/generated/fix.diff',
      },
      {
        runId: 'r2',
        agentId: 'hidden-reviewer',
        goal: '审查',
        status: 'ok',
        resultSummary: 'VERDICT: PASS',
      },
      { runId: 'r3', agentId: 'main', model: 'gpt-5.6-sol', goal: '答题', status: 'timeout' },
    ])
    assert.match(s, /成员 1:`coding-assistant`\(型号 grok-build\) · 状态 ok · runId r1/)
    assert.match(s, /产物文件:\n- \/home\/agent\/\.openclaude\/generated\/fix\.diff/)
    assert.doesNotMatch(s, /hidden-reviewer/)
    assert.match(s, /成员 2:`main`\(型号 gpt-5\.6-sol\) · 状态 timeout/)
    assert.match(s, /回传:\(无文本\)/)
    assert.match(formatReviewEvidence([]), /没有委派成员/)
  })

  it('execution 模板带证据与验收纪律;draft 超长显式标注截断', () => {
    const ctx = buildTeamReviewContext({
      mode: 'execution',
      userTask: '把登录 bug 修了',
      leaderDraft: 'x'.repeat(REVIEW_DRAFT_MAX_CHARS + 10),
      evidence: [
        {
          runId: 'r1',
          agentId: 'coding-assistant',
          goal: '修',
          status: 'ok',
          resultSummary: '测试通过',
        },
      ],
    })
    assert.match(ctx, /【验收任务】/)
    assert.match(ctx, /不要盲审/)
    assert.match(ctx, /## 本轮成员委派证据/)
    assert.match(ctx, /把登录 bug 修了/)
    assert.match(ctx, /已截断,原文 \d+ 字/)
    assert.match(ctx, /VERDICT: PASS/)
  })

  it('deliberation 模板是五段 analyst 任务书', () => {
    const ctx = buildTeamReviewContext({
      mode: 'deliberation',
      userTask: '碳税利弊',
      leaderDraft: '草稿',
      evidence: [
        {
          runId: 'a',
          agentId: 'main',
          model: 'gpt-5.6-sol',
          goal: '碳税利弊',
          status: 'ok',
          resultSummary: 'A 说',
        },
        {
          runId: 'b',
          agentId: 'main',
          model: 'grok-build',
          goal: '碳税利弊',
          status: 'ok',
          resultSummary: 'B 说',
        },
      ],
    })
    assert.match(ctx, /【审议对比任务】/)
    for (const k of ['共识', '矛盾', '部分覆盖', '独有洞见', '盲点'])
      assert.match(ctx, new RegExp(`\\*\\*${k}\\*\\*`))
    assert.match(ctx, /只比较,不合并,不自己重答/)
    assert.match(ctx, /## 成员各自的回答\(panel\)/)
    assert.match(ctx, /型号 gpt-5\.6-sol/)
    assert.match(ctx, /型号 grok-build/)
  })

  it('parseTeamReviewMode 非法回落 execution', () => {
    assert.equal(parseTeamReviewMode('deliberation'), 'deliberation')
    assert.equal(parseTeamReviewMode('execution'), 'execution')
    assert.equal(parseTeamReviewMode('nope'), 'execution')
    assert.equal(parseTeamReviewMode(undefined), 'execution')
  })
})

describe('buildTeamPreamble', () => {
  const panel = pickDeliberationPanel(FULL, { excludeModel: 'glm-5.3-zai' })
  const base = {
    members: [{ id: 'coding-assistant', displayName: '编程助手', model: 'glm-5.3-zai' } as never],
    memberHint: () => ' — 能力: 写代码',
    autoModelToken: '__auto__',
    panel,
    leaderModel: 'glm-5.3-zai',
  }

  it('CCB/Codex 版:分类规则 + panel + delegate_tasks 示例 + 两种 mode 送审 + 成本预告', () => {
    const p = buildTeamPreamble({ ...base, cursorEngine: false })
    assert.match(p, /## 第一步:分类/)
    assert.match(p, /审议类/)
    assert.match(p, /执行类/)
    assert.match(p, /`antigravity-gemini-4-neon`（google）/)
    assert.match(p, /`gpt-6\.3-astra`（openai）/)
    assert.match(p, /delegate_tasks\(\{ tasks: \[\{ model: "antigravity-gemini-4-neon", goal: "<同一个问题>" \}/)
    assert.match(p, /request_review\(draft, mode="deliberation"\)/)
    assert.match(p, /request_review\(draft, mode="execution"\)/)
    assert.match(p, /约为单模型直答的 5 倍/)
    assert.match(p, /`coding-assistant`（编程助手） \[glm-5.3-zai, 继承全局\] — 能力: 写代码/)
    assert.match(p, /resumeSessionKey/)
    assert.doesNotMatch(p, /oc-memory/)
  })

  it('Cursor 版:走 oc-memory CLI,panel 用 --allow-self --model', () => {
    const p = buildTeamPreamble({ ...base, cursorEngine: true })
    assert.match(p, /oc-memory delegate --allow-self --model gpt-6\.3-astra --goal "<同一个问题>"/)
    assert.match(p, /oc-memory request-review --mode deliberation --draft/)
    assert.doesNotMatch(p, /delegate_tasks\(/)
  })

  it('panel 不足两家族 → 审议不可用文案,执行策略照常', () => {
    const p = buildTeamPreamble({ ...base, panel: panel.slice(0, 1), cursorEngine: false })
    assert.match(p, /审议策略不可用/)
    assert.match(p, /## 执行类 → 执行策略/)
  })

  it('收紧审议触发:行程、清单等单一交付物请求排除出审议类并划入简单/执行类', () => {
    for (const cursorEngine of [false, true]) {
      const p = buildTeamPreamble({ ...base, cursorEngine })
      const deliberationLine = p.split('\n').find((line) => line.startsWith('- **审议类**:'))
      const executionLine = p.split('\n').find((line) => line.startsWith('- **执行类**:'))
      const simpleLine = p.split('\n').find((line) => line.startsWith('- **简单类**:'))
      assert.ok(deliberationLine, '审议类分类行存在')
      assert.ok(executionLine, '执行类分类行存在')
      assert.ok(simpleLine, '简单类分类行存在')
      assert.match(deliberationLine, /排除.*行程规划、各类清单.*单一交付物请求/)
      assert.match(deliberationLine, /除非用户明确要求多方案对比或多视角评估,否则一律不走审议/)
      assert.match(executionLine, /需要联网查证、工具执行或跨领域分工的单一交付物/)
      assert.match(simpleLine, /无需工具查证或文件产出的常规单一交付物.*两日游行程.*清单.*直接回答交付,不组队、不送审/)
    }
  })

  it('执行策略文案不强绑 CCB 专属 TodoWrite/Read 工具名', () => {
    const p = buildTeamPreamble({ ...base, cursorEngine: false })
    assert.doesNotMatch(p, /\bTodoWrite\b/)
    assert.match(p, /复杂任务先列拆解计划/)
    assert.match(p, /读取回传路径文件（如 `Read`\/`read_file`）/)
  })
})

describe('OCV5-882 Antigravity & Box family grouping', () => {
  it('modelFamily 正确归并 Antigravity 与 Box 模型到 google/anthropic/openai', () => {
    for (const id of [
      'antigravity-gemini-4-carbon',
      'antigravity-gemini-4-hydrogen',
      'antigravity-gemini-4-neon',
      'antigravity-orchestrator-carbon',
      'antigravity-orchestrator-neon',
      'gemini-3-pro',
    ]) {
      assert.equal(modelFamily(id), 'google', id)
    }
    for (const id of [
      'antigravity-claude-opus-5.5',
      'antigravity-claude-sonnet-5.5',
      'box-claude-opus-5-5',
    ]) {
      assert.equal(modelFamily(id), 'anthropic', id)
    }
    for (const id of ['box-gpt-6-astra-pro', 'gpt-6.2-astra']) {
      assert.equal(modelFamily(id), 'openai', id)
    }
  })

  it('pickDeliberationPanel 绝不把两款 Gemini 4 当跨家族,且只选中四大家族强档代表(排除 Claude 与退役 Grok)', () => {
    const modern = view([
      row('antigravity-gemini-4-neon', 'antigravity'),
      row('antigravity-gemini-4-carbon', 'antigravity'),
      row('antigravity-gemini-4-hydrogen', 'antigravity'),
      row('antigravity-orchestrator-neon', 'antigravity'),
      row('box-claude-opus-5-5', 'ccb'),
      row('gpt-6.3-astra', 'codex'),
      row('MiniMax-M4', 'ccb'),
      row('grok-build', 'grok'),
      row('deepseek-v4-flash', 'ccb'),
    ])
    const panelForGpt = pickDeliberationPanel(modern, { excludeModel: 'gpt-6.3-astra' })
    assert.deepEqual(
      panelForGpt.map((p) => p.modelId),
      ['antigravity-gemini-4-neon', 'MiniMax-M4', 'deepseek-v4-flash'],
    )
    assert.equal(panelForGpt.filter((p) => p.family === 'google').length, 1)

    const panelForGemini = pickDeliberationPanel(modern, {
      excludeModel: 'antigravity-gemini-4-carbon',
    })
    assert.deepEqual(
      panelForGemini.map((p) => p.modelId),
      ['gpt-6.3-astra', 'MiniMax-M4', 'deepseek-v4-flash'],
    )
    assert.equal(
      panelForGemini.some((p) => p.family === 'google' || p.family === 'anthropic' || p.family === 'xai'),
      false,
      'Gemini 队长时 panel 不得塞入 google、anthropic 或已退役 xai 成员',
    )
  })

  it('pickReviewerModel 绝不让 Gemini 审 Gemini,且排除非四大家族 Claude', () => {
    const modern = view([
      row('antigravity-gemini-4-neon', 'antigravity'),
      row('antigravity-gemini-4-carbon', 'antigravity'),
      row('antigravity-orchestrator-neon', 'antigravity'),
      row('box-claude-opus-5-5', 'ccb'),
      row('box-gpt-6-astra-pro', 'codex'),
      row('deepseek-v4-flash', 'ccb'),
    ])
    const r1 = pickReviewerModel(modern, { leaderModel: 'antigravity-gemini-4-neon' })
    assert.equal(r1, 'deepseek-v4-flash')
    assert.notEqual(modelFamily(r1!), 'google')
    assert.notEqual(modelFamily(r1!), 'anthropic')

    const r2 = pickReviewerModel(modern, {
      leaderModel: 'antigravity-gemini-4-carbon',
      avoidModels: ['deepseek-v4-flash'],
    })
    assert.equal(r2, 'box-gpt-6-astra-pro')
    assert.notEqual(modelFamily(r2!), 'google')
  })
})

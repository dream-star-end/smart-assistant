import * as assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { buildLegacyRollingCheckpointSummary, buildRollingCheckpointSummary } from '../sessionCheckpointAnchors.js'
import { buildRollingCheckpointPayload } from '../session/historyContext.js'
import { buildModelSwitchCheckpointHandoff } from '../session/modelSwitchCheckpointHandoff.js'
import type { AgentSession } from '../sessionTypes.js'

const u = (text: string) => ({ role: 'user', text })
const a = (text: string) => ({ role: 'assistant', text })
const paired = (...texts: string[]) => texts.flatMap((text, i) => [u(text), a(`已记下第${i + 1}轮交代。`)])
const tail = paired('帮我列下今天的工作。', '列出哪些任务还没有交接。', '汇总所有工单数量。')
const noise = (n: number) => paired(...Array.from({ length: n }, (_, i) =>
  `最终决定：先把第${100 + i}批售后工单移交给甲组，再由项目负责人复核，转交财务部门后归档。`))
const correction = (n: number) => [
  ...paired('延续订单复核工作。', '最终决定：蓝山项目以含税价为准。'),
  ...noise(n), ...paired('最终决定：蓝山项目改为未税净价，以本次为准。'), ...tail,
]
const run = (...middle: unknown[]) => buildRollingCheckpointSummary([u('处理待办。'), ...middle, ...tail]).summary

describe('OCV5-1719 checkpoint decision retention', () => {
  const original = process.env.OC_CONTEXT_GOVERNANCE
  beforeEach(() => { process.env.OC_CONTEXT_GOVERNANCE = 'decisions=on' })
  afterEach(() => {
    if (original === undefined) delete process.env.OC_CONTEXT_GOVERNANCE
    else process.env.OC_CONTEXT_GOVERNANCE = original
  })

  it('reproduces the real 16-turn loss with the feature off, without changing legacy mode', () => {
    const rows = correction(10)
    const baseline = buildLegacyRollingCheckpointSummary(rows)
    process.env.OC_CONTEXT_GOVERNANCE = 'decisions=off'
    const { summary } = buildRollingCheckpointSummary(rows)
    assert.match(summary, /蓝山项目以含税价/)
    assert.doesNotMatch(summary, /未税净价/)
    assert.deepEqual(buildLegacyRollingCheckpointSummary(rows), baseline)
  })

  for (const n of [0, 9, 10, 12, 20]) {
    it(`keeps the revision and its source, not a stale value, across ${n + 6} turns`, () => {
      const rows = correction(n)
      const result = buildRollingCheckpointSummary(rows)
      assert.match(result.summary, new RegExp(`U${n + 3}.*替代 U2.*蓝山项目改为未税净价`))
      assert.doesNotMatch(result.summary, /含税价/)
      assert.ok(result.summary.length <= 8000)
      assert.equal(result.afterBytes, Buffer.byteLength(result.summary))
      assert.deepEqual(buildRollingCheckpointSummary(rows), result)
    })
  }

  it('does not evict a correction for even newer, unrelated decisions', () => {
    const summary = run(u('柏林项目预算为 500 元。'), u('柏林项目预算改为 700 元。'), ...noise(60))
    assert.match(summary, /柏林项目预算改为 700 元/)
    assert.doesNotMatch(summary, /500 元/)
  })

  it('does not let assistant redline echoes evict user redlines or a corrected value', () => {
    const summary = run(u('不要发布。'), u('甲项目预算为100元。'), u('甲项目预算改为200元。'),
      ...Array.from({ length: 100 }, (_, n) => a(`批次${n}严禁写入，请保持只读。`)))
    assert.match(summary, /不要发布/)
    assert.match(summary, /甲项目预算改为200元/)
    assert.doesNotMatch(summary, /甲项目预算为100元/)
  })

  it('keeps exact object scope, separate fields, and the last of three revisions in chronological order', () => {
    const summary = run(...paired(
      '甲区蓝山项目预算为100元。', '乙区蓝山项目预算为200元。', '甲区蓝山项目预算改为300元。',
      '甲区蓝山项目端口为8080。', '甲区蓝山项目预算改为400元。', '甲区蓝山项目预算改为500元。',
      '甲区蓝山项目预算下周改为900元。',
    ))
    assert.match(summary, /乙区蓝山项目预算为200元[\s\S]*端口为8080[\s\S]*预算改为500元[\s\S]*下周改为900元/)
    assert.doesNotMatch(summary, /(?:100|300|400)元/)
  })

  it('keeps equal-authority conflicts explicit and never treats a question as a revision', () => {
    const summary = run(...paired('甲项目预算为100元。', '甲项目预算为200元。', '甲项目预算改为300元吗？'))
    assert.match(summary, /冲突.*确认/)
    assert.match(summary, /100元[\s\S]*200元/)
    assert.doesNotMatch(summary, /替代 U/)
  })

  it('a withdrawal never reinstates a previously superseded value, even with no other source', () => {
    const summary = run(...paired('甲项目预算为80元。', '甲项目预算改为90元。', '撤回甲项目预算。', '撤销。'), ...noise(40))
    assert.match(summary, /撤回甲项目预算/)
    assert.match(summary, /撤销。/)
    assert.doesNotMatch(summary, /(?:80|90)元/)
    assert.match(summary, /不恢复旧值/)
  })

  it('withdrawing a different field or explicitly retired value does not cancel the current value', () => {
    const summary = run(...paired('甲项目预算为80元。', '甲项目预算改为90元。', '撤销甲项目预算审批。', '撤回甲项目预算80元。'))
    assert.match(summary, /甲项目预算改为90元/)
    assert.match(summary, /撤销甲项目预算审批/)
    assert.match(summary, /撤回甲项目预算80元/)
  })

  it('does not infer replacement from unrelated instructions, assistant/tool echoes or quoted replies', () => {
    const summary = run(
      u('甲项目预算为500元。'), u('乙项目预算改为300元。'),
      a('决定甲项目预算改为999元。'), { role: 'tool', output: '决定甲项目预算改为888元。' },
      { ...u('这段是反例。'), _replyTo: { messageId: 'm1', role: 'assistant', text: '甲项目预算改为777元。' } },
    )
    assert.match(summary, /甲项目预算为500元/)
    assert.match(summary, /乙项目预算改为300元/)
    assert.doesNotMatch(summary, /(?:999|888|777)元/)
  })

  it('preserves redlines and prior side effects as attributed evidence, not a new instruction', () => {
    const summary = run(u('不要发布。'), a('已发送对账单，回执 INV-231。'),
      { role: 'tool', toolName: 'transfer', output: '付款已提交，但响应超时。RAW_PRIVATE_NOISE' }, ...noise(35))
    assert.match(summary, /U2.*不要发布/)
    assert.match(summary, /A2.*已发送对账单，回执 INV-231/)
    assert.match(summary, /T2.*核实/)
    assert.match(summary, /勿重复/)
    assert.doesNotMatch(summary, /RAW_PRIVATE_NOISE/)
  })

  it('keeps the original order across clipped first and recent rows; flags unsafe excerpts', () => {
    const rows = [
      u('背景。'.repeat(400) + '甲项目预算为10元。'), u('甲项目预算改为20元。'), ...tail,
      u('细节。'.repeat(400) + '甲项目预算改为30元。' + '😀'.repeat(500) + '禁止执行转账。'),
    ]
    const { summary } = buildRollingCheckpointSummary(rows)
    assert.match(summary, /U6.*替代 U2.*预算改为30元/)
    assert.doesNotMatch(summary, /(?:10|20)元/)
    assert.match(summary, /截断.*回查.*禁止执行转账/)
    assert.doesNotMatch(summary, /[\ud800-\udfff]/u)
    assert.ok(summary.length <= 8000)
  })

  it('retains a prior revocation on a second checkpoint without promoting history to a fresh user decision', () => {
    const first = run(u('发送前必须确认。'), u('撤销外发授权。'), a('已支付订单 ORD-170。'), ...noise(30))
    const payload = buildRollingCheckpointPayload(first, '乙项目预算改为200元。')
    assert.equal(typeof payload, 'string')
    for (const source of [a(first), u(payload as string)]) {
      const second = run(source, ...noise(25))
      assert.match(second, /历史.*U3.*撤销外发授权/)
      assert.match(second, /历史.*A3.*已支付订单 ORD-170/)
      assert.doesNotMatch(second, /\[U2[^\]]*\] .*撤销外发授权/)
      if (source.role === 'user') assert.match(second, /U2.*乙项目预算改为200元/)
    }
  })

  it('the model-switch fallback carries the corrected checkpoint, not just a unit-only projection', async () => {
    const artifact = await buildModelSwitchCheckpointHandoff(
      { sessionKey: 'test:context-retention' } as AgentSession, 'antigravity',
      { loadHistoryMessages: async () => correction(20) },
    )
    assert.equal(artifact?.source, 'checkpoint_reset')
    assert.match(artifact?.summaryText ?? '', /蓝山项目改为未税净价/)
    assert.doesNotMatch(artifact?.summaryText ?? '', /含税价/)
  })
})

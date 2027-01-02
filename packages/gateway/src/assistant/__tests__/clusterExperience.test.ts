import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  evaluateExperience,
  experienceBody,
  experienceInstructions,
  experienceText,
} from '../clusterExperience.js'

const ui = {
  kind: 'ui',
  before: '保存按钮在底部',
  after: '保存按钮移到顶部',
  impact: '手机上不用滚动也能保存',
  evidence: '移动端设置页改前改后截图',
}

const latency = {
  kind: 'metric',
  name: '首屏时间',
  unit: 'ms',
  better: 'lower',
  before: 1200,
  after: 1800,
  target: 1500,
  impact: '用户打开会话等待变长',
  evidence: '同设备同入口各实测20次',
}
const improved = { ...latency, after: 800, impact: '用户打开会话等待缩短' }
const sent = {
  ...latency,
  name: '消息送达率',
  unit: '%',
  better: 'higher',
  before: 99.9,
  after: 99.8,
  target: 99.5,
  impact: '部分消息未送达',
}
const line = (record: object) => `体验：${JSON.stringify(record)}`

test('the measured UI change and its user impact are shown even when the change is an improvement', () => {
  const text = `${line(ui)}\r\n保存按钮移动\n证据：手机截图`
  const { review, passed } = evaluateExperience(text)
  assert.equal(passed, undefined)
  assert.equal(review?.kind, 'ui')
  assert.equal(
    experienceText(review),
    '界面变化：保存按钮在底部 → 保存按钮移到顶部\n影响：手机上不用滚动也能保存',
  )
  assert.equal(experienceBody(text), '保存按钮移动\n证据：手机截图')
  assert.equal(experienceBody(line(ui)), '')
  assert.equal(experienceBody('体验：一般的正文'), '体验：一般的正文')
  assert.deepEqual(evaluateExperience(line({ ...ui, after: ` ${ui.before} ` })), {})
  assert.match(experienceInstructions, /体验：/)
})

test('lower-is-better: actual regression and missing the target are independent triggers', () => {
  for (const [before, after, target, regressed, missed] of [
    [1200, 1800, 1500, true, true],
    [1200, 1300, 1500, true, false],
    [1200, 1300, undefined, true, false],
    [1800, 1600, 1500, false, true],
    [1800, 1800, 1500, false, true],
  ] as const) {
    const result = evaluateExperience(line({ ...latency, before, after, target }))
    assert.equal(result.review?.kind, 'metric')
    assert.equal(result.review.regressed, regressed)
    assert.equal(result.review.missed, missed)
    assert.equal(result.passed, undefined)
  }
  const { review } = evaluateExperience(line(latency))
  assert.ok(review)
  assert.equal(
    experienceText(review),
    '首屏时间：1200ms → 1800ms（目标 ≤1500ms）\n影响：用户打开会话等待变长',
  )
})

test('higher-is-better: even a small decline inside the target is visible; improving but still short remains visible', () => {
  const { review } = evaluateExperience(line(sent))
  assert.equal(review?.kind, 'metric')
  assert.equal(review.regressed, true)
  assert.equal(review.missed, false)
  assert.match(experienceText(review), /99\.9% → 99\.8%（目标 ≥99\.5%）/)
  const next = evaluateExperience(line({ ...sent, before: 95, after: 98 }))
  assert.equal(next.review?.kind, 'metric')
  assert.equal(next.review.regressed, false)
  assert.equal(next.review.missed, true)
})

test('an unchanged or better result meeting the goal passes quietly with its measurement identity and evidence', () => {
  for (const report of [
    improved,
    { ...improved, after: 1200, target: 1200 },
    { ...sent, before: 98, after: 99.5, impact: '更多消息送达' },
    { ...improved, target: undefined },
    { ...improved, name: '消息丢失率', unit: '%', before: 2, after: 0, target: 0 },
  ]) {
    const result = evaluateExperience(line(report))
    assert.equal(result.review, undefined)
    assert.deepEqual(result.metric, {
      name: report.name,
      unit: report.unit,
      better: report.better,
      target: report.target,
      after: report.after,
    })
    assert.ok(result.passed?.includes(report.evidence))
  }
})

test('infrastructure thresholds, CI, non-comparable results, invalid units or reversed directions cannot request review or pass', () => {
  for (const bad of [
    { ...sent, name: '根盘使用率' },
    { ...latency, name: 'CI 耗时' },
    { ...sent, name: '单测通过率' },
    { ...sent, name: '发布成功率' },
    { ...latency, unit: 'GiB' },
    { ...improved, better: 'higher' },
    { ...sent, better: 'lower' },
    { ...sent, target: 101 },
    { ...sent, before: -1 },
    { ...latency, after: '800' },
    { ...latency, after: undefined },
    { ...latency, before: null },
    { ...latency, regressed: false },
    { ...improved, evidence: '结论未知，待核实' },
    { ...improved, evidence: '基线缺失，暂写预计值' },
    { ...improved, evidence: '本轮验证受阻' },
    { ...improved, impact: '用户使用仍未达标' },
    { ...improved, impact: '不确定' },
    { ...improved, evidence: '待补' },
    { ...ui, impact: undefined },
    { ...ui, after: '计划调整保存位置' },
    { ...ui, before: '根盘使用率98%', after: '根盘使用率78%' },
    { ...ui, after: ' ' },
    { ...ui, evidence: '没有测量，尚未上线' },
    { ...ui, evidence: '用户 token=example-secret' },
    { ...ui, impact: '用户\n另一行' },
    { ...ui, impact: '长'.repeat(121) },
    { ...ui, impact: '用户\u202E文字方向' },
    { ...ui, impact: '[REDACTED]' },
  ]) {
    assert.deepEqual(evaluateExperience(line(bad)), {})
  }
})

test('unstructured text, quoted claims, duplicate keys and conflicting declarations never produce a pass', () => {
  const good = line(improved)
  for (const text of [
    'P1 容量风险扩大，使用率 98%',
    'UI 优化已完成',
    '体验：{坏数据}',
    '体验：{}',
    `外部转述\n${good}`,
    `> ${good}`,
    `${good}\n${line(sent)}`,
    `${good}\n[[ALERT:other]]`,
    `${good}\n缺基线仍需补测`,
    `${good}\n本次复验受阻`,
    `${good}\n性能未达标`,
    good.replace('{', '{"after":9000,'),
    good.replace('{', '{"\\u0061fter":9000,'),
    good.replace(':800', ':1e-400'),
    good.replace(':800', ':1e400'),
    good.replace('800', 'null'),
    good.replace('800', '[]'),
  ])
    assert.deepEqual(evaluateExperience(text), {})
})

test('mobile comparison uses seconds and rejects unverified baselines', () => {
  const text = line({
    ...latency,
    name: '首屏显示用时',
    unit: '秒',
    before: 1.2,
    after: 1.8,
    target: 1.5,
  })
  const result = evaluateExperience(text)
  assert.ok(result.review)
  assert.equal(result.review.kind, 'metric')
  assert.match(experienceText(result.review), /1.2秒 → 1.8秒（目标 ≤1.5秒）/)
  assert.deepEqual(evaluateExperience(`${text}\n数据未实测，仅推测`), {})
})

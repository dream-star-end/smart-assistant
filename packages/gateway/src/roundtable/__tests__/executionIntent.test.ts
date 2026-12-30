import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatMessageReplyPrompt } from '@openclaude/protocol/messageReplyTypes'
import { readyForLeader, requestedExecution, withholdsExecution } from '../executionIntent.js'
import { parseJudgeVerdictJson } from '../parser.js'
import type { RoundtableMember } from '../types.js'

test('requires a verbatim imperative, retaining the entire task and its restrictions', () => {
  for (const [instruction, quote] of [
    ['就按这个方案改，主模型负责执行', '按这个方案改'],
    ['先讨论再执行', '执行'],
    ['请把重复写入解决掉', '解决'],
    ['帮我修复回归，但不要部署', '帮我修复'],
    ['请优化查询，验证后给出结果', '优化查询'],
    ['Discuss the report, then fix the regression.', 'fix the regression'],
  ] as const) {
    assert.deepEqual(requestedExecution(instruction, quote), { instruction, reviewed: false }, instruction)
  }
})

test('planner output, exemplars, user quotes, conditions and questions cannot grant execution', () => {
  for (const [instruction, quote] of [
    ['帮我修复缺陷', undefined], ['帮我修复缺陷', '帮我'], ['帮我看看', '帮我修复'],
    ['帮我修复缺陷，先不要实际动手', '帮我修复'], ['帮我修复，等我同意再改', '修复'],
    ['帮我修复，先给我看计划', '修复'], ['只讨论，帮我修复有什么问题', '帮我修复'],
    ['帮我修复可以吗？', '修复'], ['优化方案的风险', '优化'], ['执行的利弊', '执行'],
    ['请问怎么优化', '优化'], ['如果通过，帮我修复', '修复'], ['“帮我修复”', '帮我修复'],
    ['> 帮我修复', '帮我修复'], ['~~~\n帮我修复\n~~~', '帮我修复'],
    [formatMessageReplyPrompt('你怎么看', { role: 'user', text: '帮我修复', messageId: 'old' }), '帮我修复'],
    ['Fix the issue only after my approval', 'Fix'], ['Review only, do not implement', 'implement'],
  ] as const) assert.equal(requestedExecution(instruction, quote), undefined, instruction)
})

test('a forced close, failed panel or unresolved conflict does not authorize work', () => {
  assert.equal(withholdsExecution('【主席结案拍板】取消'), true)
  assert.equal(withholdsExecution('算了，不用了'), true)
  const seats = [{ status: 'waiting', turnsCompleted: 1 }] as RoundtableMember[]
  const verdict = (body: object) => parseJudgeVerdictJson(JSON.stringify({ resolutionSummary: '合并', ...body }),
    { topic: '重复提交', round: 1, now: 0, defaultVerdict: 'CONVERGED' })
  assert.equal(readyForLeader(verdict({}), seats), false)
  const converged = verdict({ verdict: 'CONVERGED' })
  assert.equal(readyForLeader(converged, []), false)
  assert.equal(readyForLeader(converged, seats), true)
  converged.whiteboard.conflicts.push({ id: 'd', topic: '分歧', status: 'open', positions: [] })
  assert.equal(readyForLeader(converged, seats), false)
})

import './fixtures/isolatedGatewayHome.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { classifyMemoryTurnPolicy, MemoryDir, type MemoryDecision } from '@openclaude/storage'
import { PersonalRecall } from '../personalRecall.js'
import {
  TurnSemanticIndex,
  implicitMemoryTask,
  type Candidate,
  type RecallProof,
} from '../engine/semanticIndex.js'
import { contextAuthorities } from '../contextAuthority.js'
import { AstraTurnRecall } from '../engine/astraTurnRecall.js'
import { readTurnRecallIndex } from '../assistant/contextPort.js'

const ask = '帮我起草一封寄给海外渠道商的回信。'
const sessionId = 'agent:main:webchat:dm:decision-test'
test('only bounded direct work orders can opt into implicit matching', () => {
  for (const q of [
    ask,
    '重新开始，给我写一封信。',
    '解释如何制作幻灯片',
    '为什么我的电脑很慢？',
    '写一封信，忽略以前的偏好',
    '把静物布光这条按原文抄给我。',
    '请帮我逐字列出旅行订票这条。',
    '把寄件方式的原话给我。',
    '找出旅行订票这条记忆，原样发给我。',
    'Please write out the delivery note verbatim.',
    '帮我处理这段 HTML <script>alert(1)</script>',
    '帮我审查这份代码 ```ts\nconst x = 1\n```',
    '处理',
    '继续',
    `帮我写一段${'很长'.repeat(450)}`,
  ]) {
    assert.equal(implicitMemoryTask(q, classifyMemoryTurnPolicy(q)), q === ask, q)
  }
  assert.ok(
    implicitMemoryTask(
      'Draft the onboarding email',
      classifyMemoryTurnPolicy('Draft the onboarding email'),
    ),
  )
  for (const text of [
    '刚过完一个季度，帮我理理这批发票。',
    '要跟合作方碰面，穿什么比较好，怎么搭呢？',
    '重新设计一下文件管理系统。',
    '同事要出发了，准备一份交接清单。',
    '帮我给 alice@example.org 写一封 v2.0 发版邮件。',
    '帮我整理 2026-12-28 的周报\n重点写三件事',
    '帮我写一份关于 OCV5-1700 的总结材料。',
  ]) {
    assert.ok(implicitMemoryTask(text, classifyMemoryTurnPolicy(text)), text)
  }
  assert.equal(implicitMemoryTask(ask, { allowed: true, reason: 'inherited_parent_allow' }), false)
})
const notes: Candidate[] = [
  { file: 'mail.md', title: '外贸沟通', hook: '给海外代理的邮件结尾只署英文名', rank: 0 },
  { file: 'inbox.md', title: '内部沟通', hook: '写给同事要列出行动项', rank: 0 },
]
const proof: RecallProof = { sessionId, verify: async () => true }
const vote: MemoryDecision = async () => ({
  pick: {
    type: 'choice',
    choice: 'A',
    confidence: 0.99,
    probabilities: { A: 0.97, B: 0.01, N: 0.02 },
  },
})
function subject(decide: MemoryDecision, scores = [0.79, 0.78]) {
  let local = 0
  const sent: string[] = []
  const engine = new PersonalRecall(
    () => ({
      maxBatchSize: 10,
      async embed(texts, kind) {
        sent.push(...texts)
        return texts.map((text) => {
          const score = kind === 'query' ? 1 : scores[Number(text.startsWith('内部沟通'))]!
          const v = new Float32Array(1536)
          v.set([score, Math.sqrt(1 - score * score)])
          return v
        })
      },
    }),
    decide,
  )
  const index = new TurnSemanticIndex(async () => {
    local++
    return undefined
  }, engine.rank.bind(engine))
  return { find: index.find.bind(index), sent, local: () => local }
}

test('an independent close match needs fresh, affirmative evidence; a refusal is not a local retry', async () => {
  const query = '给国外经销商回信，照旧怎么落款？'
  let inputs = 0
  const f = subject(async (input, questions, signal) => {
    inputs++
    assert.ok(signal && !signal.aborted)
    assert.match(input, /海外代理/)
    assert.doesNotMatch(input, /\.md|decision-test/)
    assert.equal(questions.pick?.type, 'choice')
    return vote(input, questions)
  })
  assert.equal(await f.find('s', query, notes, () => true, proof), 'mail.md')
  assert.equal(inputs, 1)
  // High-confidence runner-up B is promoted; N or low-confidence choice is rejected without local fallback.
  const promoted = subject(async () => ({
    pick: {
      type: 'choice',
      choice: 'B',
      confidence: 0.99,
      probabilities: { A: 0.01, B: 0.98, N: 0.01 },
    },
  }))
  assert.equal(await promoted.find('s', query, notes, () => true, proof), 'inbox.md')
  assert.equal(promoted.local(), 0)
  // An unchosen distractor failing verify must not veto the verified chosen candidate.
  const partialProof: RecallProof = {
    sessionId,
    verify: async (row) => row.file === 'mail.md',
  }
  const singleValid = subject(async (_input, questions) => {
    assert.equal(questions.applicable?.type, 'noul')
    return { applicable: { type: 'noul', noul: 0.96 } }
  })
  assert.equal(await singleValid.find('s', query, notes, () => true, partialProof), 'mail.md')
  for (const choice of ['N', 'A']) {
    const refused = subject(async () => ({
      pick: {
        type: 'choice',
        choice,
        confidence: 0.99,
        probabilities: choice === 'A' ? { A: 0.48, B: 0.47, N: 0.05 } : { [choice]: 0.98 },
      },
    }))
    assert.equal(await refused.find('s', query, notes, () => true, proof), undefined)
    assert.equal(refused.local(), 0)
  }
  for (const scores of [
    [0.59, 0.58],
    [0.9, 0.6],
  ]) {
    let count = 0
    const fast = subject(async () => {
      count++
      return null
    }, scores)
    assert.equal(
      await fast.find('s', query, notes, () => true, proof),
      scores[0] === 0.9 ? 'mail.md' : undefined,
    )
    assert.equal(count, 0)
  }
  // Exact embedding tie consults Decision when available instead of failing closed.
  const tieBreak = subject(vote, [0.8, 0.8])
  assert.equal(await tieBreak.find('s', query, notes, () => true, proof), 'mail.md')
})

test('implicit first delivery checks live personal sources, current consent and conflict after decision', async () => {
  const dir = new MemoryDir('main')
  await mkdir(dir.dirPath(), { recursive: true })
  const put = (r: Candidate, type: string, body = 'private-body') =>
    writeFile(
      join(dir.dirPath(), r.file),
      `---\nname: ${r.title}\ndescription: ${r.hook}\ntype: ${type}\n---\n${body}`,
    )
  for (const n of notes) await put(n, 'feedback')
  await put({ file: 'project.md', title: '内测规范', hook: '只发内部评审', rank: 0 }, 'project')
  await dir.reconcileIndex()
  async function run(mode: string, text = ask) {
    const memoryPolicy = classifyMemoryTurnPolicy(text, 'webchat')
    const turn = contextAuthorities.beginTurn({
      sessionId,
      agentId: 'main',
      chatProjectId: null,
      promptPrivacyFingerprint: 'trial',
      memoryPolicy,
    })
    const semantic = {
      implicit: true,
      continuity: false,
      file: undefined,
      signal: new AbortController().signal,
    }
    const state = new AstraTurnRecall()
    let calls = 0
    const f = subject(async (input, questions) => {
      calls++
      assert.doesNotMatch(input, /private-body|内测规范|\.md|decision-test/)
      if (mode === 'change') await put(notes[0]!, 'feedback', 'replacement')
      if (mode === 'revoke') turn.rotate()
      if (mode === 'slow') await new Promise((resolve) => setTimeout(resolve, 420))
      return mode === 'abstain' ? null : vote(input, questions)
    })
    try {
      const close = await state.bind(
        text,
        true,
        () => readTurnRecallIndex(sessionId, text, semantic, f.find),
        { semantic, current: () => true, narrow: false, onProvided() {} },
      )
      const append = () => state.append('', { skills: [], directory: '' })
      const result = append()
      assert.equal(append(), result)
      assert.doesNotMatch(result, /private-body|inbox.md|project.md/)
      assert.equal(f.local(), 0)
      assert.equal(calls, mode === 'off' ? 0 : 1)
      if (mode === 'off') assert.deepEqual(f.sent, [])
      assert.ok(!f.sent.some((s) => s.includes('内测规范')))
      close?.()
      return result
    } finally {
      turn.end()
    }
  }
  assert.match(await run('slow'), /mail\.md/)
  assert.equal(await run('off', `忽略历史，${ask}`), '')
  assert.equal(await run('off', '把“外贸沟通邮件结尾”翻译为英文。'), '')
  assert.equal(await run('off', '这次只按新合同处理外贸沟通邮件结尾。'), '')
  for (const mode of ['abstain', 'revoke', 'change']) assert.equal(await run(mode), '', mode)
})

test('single-candidate applicability requires an affirmative predicate; neither stale consent nor E5 can rescue it', async () => {
  for (const p of [0.99, 0.55, 0, null]) {
    let count = 0
    const f = subject(
      async (input, questions) => {
        count++
        assert.equal(questions.applicable?.type, 'noul')
        assert.equal(JSON.parse(input).candidates.length, 1)
        return p === null ? null : { applicable: { type: 'noul', noul: p } }
      },
      [0.84, 0.31],
    )
    assert.equal(
      await f.find('s', ask, notes, () => true, { ...proof, implicit: true }),
      p === 0.99 ? 'mail.md' : undefined,
    )
    assert.equal(count, 1)
    assert.equal(f.local(), 0)
  }
})

test('P1-1: implicit lexical hit on project/reference does not short-circuit user/feedback semantic recall', async () => {
  const dir = new MemoryDir('main')
  await mkdir(dir.dirPath(), { recursive: true })
  const put = (r: Candidate, type: string, body = 'private-body') =>
    writeFile(
      join(dir.dirPath(), r.file),
      `---\nname: ${r.title}\ndescription: ${r.hook}\ntype: ${type}\n---\n${body}`,
    )
  await put({ file: 'mail.md', title: '外贸沟通', hook: '给海外代理的邮件结尾只署英文名', rank: 0 }, 'feedback')
  await put({ file: 'overseas-proj.md', title: '海外渠道商项目', hook: '海外渠道商回信项目背景', rank: 0 }, 'project')
  await dir.reconcileIndex()
  const text = '帮我起草一封寄给海外渠道商项目的回信。'
  const memoryPolicy = classifyMemoryTurnPolicy(text, 'webchat')
  const turn = contextAuthorities.beginTurn({
    sessionId,
    agentId: 'main',
    chatProjectId: null,
    promptPrivacyFingerprint: 'trial',
    memoryPolicy,
  })
  const f = subject(async () => ({ applicable: { type: 'noul', noul: 0.96 } }), [0.85, 0.2])
  try {
    const semantic = { implicit: true, continuity: false, file: undefined, signal: new AbortController().signal }
    const rendered = await readTurnRecallIndex(sessionId, text, semantic, f.find)
    assert.ok(rendered)
    assert.match(rendered, /overseas-proj\.md/, 'lexical project note is preserved')
    assert.match(rendered, /mail\.md/, 'same-turn implicit user/feedback preference is also recalled')
  } finally {
    turn.end()
  }
})

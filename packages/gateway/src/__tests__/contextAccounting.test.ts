import './helpers/subprocessRunnerSpawnEnvIsolate.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, test } from 'node:test'
import { estimateModelHistoryTokens } from '@openclaude/protocol'
import { assemblyLedger, launchLedger, promptAmounts, promptPrefix } from '../contracts/contextAccounting.js'
import { PROMPT_SESSION_CONTEXT_MARKER as marker } from '../contracts/platformPrompt.js'
import { mapProjectIndex } from '../contracts/promptBudgetSections.js'
import { buildAntigravityPromptInputsKey, buildAntigravitySlotHashes } from '../engine/antigravityPromptState.js'
import { buildResumedEnvelopeInputsKey, buildResumedEnvelopeSlotHashes } from '../engine/resumedEnvelopeDedup.js'
import { applyPromptFreeze } from '../promptFreeze.js'
import { contextFeature } from '../settings/contextGovernance.js'

const saved = process.env.OC_CONTEXT_GOVERNANCE
afterEach(() => {
  if (saved == null) delete process.env.OC_CONTEXT_GOVERNANCE
  else process.env.OC_CONTEXT_GOVERNANCE = saved
})
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const bytes = (s: string) => Buffer.byteLength(s)

test('ambiguity restores each baseline independently and cannot opt in a trial', () => {
  const env = { OC_CONTEXT_GOVERNANCE: 'all=on,decisions=off,compactGuide=on,toolReplay=on,toolReplay=on,projectState=off=off' }
  assert.equal(contextFeature('toolReplay', env), false)
  assert.equal(contextFeature('projectState', env), true)
  assert.equal(contextFeature('recallFill', env), false)
  assert.equal(contextFeature('decisions', env), false)
  assert.equal(contextFeature('compactGuide', env), true)
  assert.equal(contextFeature('compactGuide', { OC_CONTEXT_GOVERNANCE: 'compactGuide=on,' + 'x'.repeat(513) }), false)
})

test('assembly and launch reconcile multibyte framing, cleanup, freeze and adapter deltas without bodies', () => {
  const prefix = '静态😀'
  const chosen = prefix + marker + '私有'
  const fresh = chosen + '新'
  const raw = fresh + '删'
  const delivered = '导语' + chosen
  const a = assemblyLedger(bytes(raw) + 120, bytes(raw), [{ bytes: bytes(prefix) }, { bytes: bytes('私有新删') }], fresh, 8)
  const b = launchLedger(fresh, chosen, delivered)
  assert.equal(a.slotBytes + a.framingBytes + a.cleanupDeltaBytes, b.freshBytes)
  assert.equal(a.framingBytes, bytes(marker))
  assert.equal(a.cleanupDeltaBytes, -3)
  assert.equal(a.overBudgetBytes, bytes(fresh) - 8)
  assert.equal(b.selectedBytes + b.adapterDeltaBytes, b.launchBytes)
  assert.equal(b.launchTokensEstimate, estimateModelHistoryTokens(delivered))
  assert.equal(promptAmounts(delivered).totalBytes, b.launchBytes)
  assert.equal(a.staticPrefixSha256, sha(prefix))
  assert.deepEqual(promptPrefix(chosen), promptPrefix(fresh))
  for (const bad of [prefix, marker + chosen, chosen + marker, marker]) assert.deepEqual(promptPrefix(bad), {})
  assert.doesNotMatch(JSON.stringify([a, b]), /静态|私有|导语/)
})

function build(index: string, state: string, user = 'u', tools = 'read') {
  const project = '# Rules\n## 项目索引\n' + index + '\n## 项目世界状态\n' + state
  const content = [project, user, tools].join('\n')
  const applied = [
    { name: 'PROJECT_MEMORY', bytes: bytes(project), sha256: sha(project),
      meta: { state_sha256: sha(mapProjectIndex(project, () => '')) } },
    { name: 'USER', bytes: bytes(user), sha256: sha(user) },
    { name: 'TOOLS', bytes: bytes(tools), sha256: sha(tools) },
  ]
  return { content, contentSha256: sha(content), applied }
}

test('enforced freeze keeps index churn, refreshes authority, and rolls back independently', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ctx-freeze-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const apply = (fresh: ReturnType<typeof build>) => applyPromptFreeze({
    home, sessionKey: 'agent:eval:webchat:dm:ctx-ledger', mode: 'enforce', inputsKey: sha('intent'), fresh,
  })
  process.env.OC_CONTEXT_GOVERNANCE = 'freezeRefresh=on'
  const first = build('one', 'valid')
  assert.equal(apply(first).decision, 'fresh_first')
  assert.equal(apply(build('two', 'valid')).chosen.content, first.content)
  for (const next of [build('two', 'withdrawn'), build('two', 'withdrawn', 'v'), build('two', 'withdrawn', 'v', '')]) {
    const result = apply(next)
    assert.equal(result.decision, 'fresh_inputs')
    assert.equal(result.chosen.content, next.content)
  }
  process.env.OC_CONTEXT_GOVERNANCE = 'freezeRefresh=off'
  assert.equal(apply(first).decision, 'fresh_inputs')
  assert.equal(apply(build('two', 'withdrawn')).decision, 'reuse')
})

test('native resume keys react to project state and tool revocation but not a reordered flat index', () => {
  const inspect = (index: string, state: string, tools = ['read']) => {
    const args = { agentId: 'eval', engine: 'grok' as const, preamble: 'engine', cwd: '/', cwdSource: 'default',
      availableMcpTools: tools, applied: build(index, state).applied }
    const ag = buildAntigravitySlotHashes(args)
    const resumed = buildResumedEnvelopeSlotHashes(args)
    assert.ok(ag.PROJECT_STATE && ag.PROJECT_STATE === resumed.PROJECT_STATE)
    return [buildAntigravityPromptInputsKey(args), buildResumedEnvelopeInputsKey(args)]
  }
  const before = inspect('one', 'valid')
  assert.deepEqual(inspect('two', 'valid'), before)
  for (const after of [inspect('one', 'revoked'), inspect('one', 'valid', [])]) {
    after.forEach((key, i) => assert.notEqual(key, before[i]))
  }
})

test('skill revocation invalidates freezes and resume keys, hotness order alone does not', t => {
  const home = mkdtempSync(join(tmpdir(), 'ctx-skill-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  process.env.OC_CONTEXT_GOVERNANCE = 'freezeRefresh=on'
  function inspect(rendered: string, membership: string) {
    const applied = [{ name: 'SKILLS', bytes: bytes(rendered), sha256: sha(rendered), meta: { authority_sha256: sha(membership) } }]
    const args = { engine: 'grok' as const, agentId: 'eval', cwd: '/', cwdSource: 'default',
      availableMcpTools: ['skill_view'], preamble: 'engine', applied }
    const { chosen } = applyPromptFreeze({
      home, sessionKey: 'agent:eval:webchat:dm:skills', mode: 'enforce', inputsKey: sha('intent'),
      fresh: { content: rendered, contentSha256: sha(rendered), applied },
    })
    return [chosen.content, buildAntigravityPromptInputsKey(args), buildResumedEnvelopeInputsKey(args)]
  }
  const before = inspect('a b', 'ab')
  assert.deepEqual(inspect('b a', 'ab'), before)
  const after = inspect('b', 'b')
  assert.equal(after[0], 'b')
  after.forEach((v, i) => assert.notEqual(v, before[i]))
})

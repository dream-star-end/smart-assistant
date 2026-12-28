import assert from 'node:assert/strict'
import test from 'node:test'
import { buildEngineMatrix, observeContent } from './engine-matrix.mjs'

const matrix = await buildEngineMatrix()
const expected = ['ccb', 'codex', 'grok', 'antigravity', 'pi', 'zcode']
const phases = ['first', 'repeat', 'bound', 'detached', 'noMcp', 'degraded']

test('C10: complete offline matrix, no fixture contents or identities in JSON', () => {
  assert.deepEqual(matrix.rows.map(row => row.engine), expected)
  assert.equal(matrix.modelRuns, 0)
  assert.equal(matrix.scope, 'offline-platform-assembly-only')
  assert.doesNotMatch(JSON.stringify(matrix),
    /eval-main|oc-ctx-static|oc-v3\.|MATRIX_ANCHOR|coding-assistant|matrix-brief|web-context|xlsx-analysis|\/home\/|## |agent:|127\.0\.0\.1/)
})

test('guide references are neither skill catalog entries nor collaborator rows', () => {
  const prose = observeContent('skill_view("web-context") delegate_task({agentId:"coding-assistant"})', [], [])
  assert.equal(prose.skillExample, false)
  assert.equal(prose.directoryExample, false)
})

test('claim detector rejects resurrected tool names in final text, not substrings', () => {
  const text = 'skill_search(query) skill_view(name) not_skill_save'
  const tools = ['skill_view', 'skill_search', 'skill_save']
  assert.equal(observeContent(text, tools, ['skill_search']).unavailableClaims, 1)
  assert.equal(observeContent(text, tools, []).unavailableClaims, 2)
})

for (const { engine, registered, off, on, delta } of matrix.rows) {
  const astra = engine === 'codex'
  const split = astra || engine === 'ccb'
  test(`${engine}: final slot contracts and forced no-MCP fallback`, () => {
    for (const arm of [off, on]) {
      assert.ok(registered > 0 && arm.first.claims > 0)
      for (const phase of phases) {
        const row = arm[phase]
        assert.ok(row.resident, phase)
        assert.deepEqual(row.ask, [split ? 'native-' + engine : 'options'], phase)
        assert.equal(row.unavailableClaims, 0, phase)
        assert.ok(row.bytes > 0 && row.tokensEstimate > 0 && row.agentsBytes > 0 && row.skillsBytes > 0)
      }
      assert.equal(arm.noMcp.claims, 0)
      assert.equal(arm.noMcp.deferredSkills, 0)
      assert.equal(arm.noMcp.deferredDirectory, false)
      assert.equal(arm.noMcp.staticBytes !== null, engine === 'ccb')
      assert.equal(arm.noMcp.skillExample, true)
      assert.equal(arm.noMcp.directoryExample, true)
      if (engine === 'ccb') assert.equal(arm.degraded.boundary, 'fresh_first')
      assert.equal(arm.degraded.skillExample, false)
      assert.ok(arm.degraded.skillsBytes < arm.noMcp.skillsBytes)
      assert.ok(arm.degraded.bytes < arm.noMcp.bytes)
      assert.equal(arm.noMcp.bytes - arm.degraded.bytes, arm.noMcp.skillsBytes - arm.degraded.skillsBytes)
    }
  })
  test(`${engine}: repeat, binding and revocation at the actual assembly boundary`, () => {
    for (const arm of [off, on]) {
      assert.ok(arm.repeatIdentical && arm.detachedRestored)
      assert.equal(arm.first.staticBytes !== null, split)
      assert.equal(arm.projectPrefixStable, split ? true : null)
      for (const phase of phases) {
        const row = arm[phase]
        assert.equal(row.projectRule, phase === 'bound')
        assert.equal(row.projectNote, phase === 'bound')
        assert.equal(row.projectSkill, !astra && phase === 'bound')
        assert.equal(row.deferredProject, astra && phase === 'bound')
      }
      if (engine === 'ccb') {
        assert.equal(arm.first.boundary, 'fresh_first')
        assert.equal(arm.repeat.boundary, 'reuse')
        assert.equal(arm.bound.boundary, 'fresh_inputs')
        assert.equal(arm.detached.boundary, 'fresh_inputs')
      } else if (astra) {
        assert.equal(arm.first.boundary, 'first')
        assert.equal(arm.repeat.boundary, 'same-key')
        assert.equal(arm.bound.boundary, 'changed-key')
        assert.equal(arm.detached.boundary, 'changed-key')
        assert.equal(arm.noMcp.boundary, 'non-progressive')
        assert.ok(arm.first.deferredSkills > 0 && arm.first.deferredDirectory && arm.first.directoryPointer)
        assert.ok(!arm.first.inlineIndex && !arm.first.skillExample && !arm.first.directoryExample)
        assert.ok(arm.first.turnSkill && arm.first.turnExpert)
        assert.ok(!arm.repeat.turnSkill && !arm.repeat.turnExpert)
        assert.ok(arm.bound.turnProject && !arm.detached.turnProject)
      } else if (engine === 'pi') {
        assert.equal(arm.piHashStable, true)
      } else {
        const ag = engine === 'antigravity'
        assert.equal(arm.first.boundary, ag ? 'fresh_conversation' : 'fresh_session')
        assert.equal(arm.repeat.boundary, ag ? 'db_missing_or_unsafe' : 'elided/compacted_since_injection')
        assert.equal(arm.bound.boundary, 'inputs_changed')
        assert.equal(arm.noMcp.boundary, 'inputs_changed')
      }
    }
  })
  test(`${engine}: compactGuide must only shorten progressive Astra AGENTS`, () => {
    for (const phase of phases) {
      const d = delta[phase]
      const active = astra && phase !== 'noMcp' && phase !== 'degraded'
      assert.deepEqual(d.changedSlots, active ? ['AGENTS'] : [], phase)
      assert.equal(d.identical, !active, phase)
      assert.equal(d.bytes, on[phase].agentsBytes - off[phase].agentsBytes, phase)
      if (active) assert.ok(d.bytes < 0, phase)
    }
  })
}

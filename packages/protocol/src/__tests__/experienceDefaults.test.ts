import assert from 'node:assert/strict'
import { it } from 'node:test'
import { COMPOSER_DRAFT_BYTES, EXPERIENCE_DEFAULTS as defaults } from '../experienceDefaults.js'

it('code budgets expose unique stable ids, units and positive integer limits', () => {
  const seen = new Set<string>()
  for (const item of Object.values(defaults)) {
    assert.match(item.id, /^[a-z][a-z0-9_.-]{1,120}$/)
    assert.ok(!seen.has(item.id), item.id)
    seen.add(item.id)
    assert.ok(item.label.trim() && item.description.trim() && item.unit.trim(), item.id)
    assert.ok(Number.isSafeInteger(item.value) && item.value > 0, item.id)
  }
  assert.equal(defaults.composerDraftBytes.value, COMPOSER_DRAFT_BYTES)
  assert.equal(defaults.composerDraftBytes.scope, 'web')
  assert.equal(defaults.projectMemoryBytes.unit, 'B')
  assert.equal(defaults.documentChars.unit, '字符')
  assert.equal(defaults.pdfPages.unit, '页')
})

it('soft thresholds and per-tool defaults stay inside their own ceilings', () => {
  for (const [target, ceiling] of [
    [defaults.soulSoftBytes, defaults.soulBytes],
    [defaults.grepDefault, defaults.grepMax],
    [defaults.globDefault, defaults.globMax],
  ] as const) {
    assert.equal(target.unit, ceiling.unit)
    assert.ok(target.value <= ceiling.value, target.id)
  }
})

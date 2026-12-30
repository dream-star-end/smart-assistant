import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { RuntimeConfigWirePayload } from '../configContracts.js'
import {
  EXPERIENCE_BUDGET_WIRE,
  encodeExperienceBudgetReport,
  parseExperienceBudgetReport,
} from '../experienceBudgetWire.js'
import { EXPERIENCE_RUNTIME_KEYS } from '../experienceBudgets.js'
import { EXPERIENCE_DEFAULTS } from '../experienceDefaults.js'
import { EXPERIENCE_POLICY } from '../experiencePolicy.js'

function payload(runtime: Record<string, unknown>): RuntimeConfigWirePayload {
  return {
    schema_version: 1,
    config_epoch: '81',
    revision: 'f0123456789abcde',
    issued_at: '2026-12-30T04:00:00.000Z',
    features: { notIncluded: true },
    runtime,
  }
}

test('observation is a small allowlisted projection of the previously loaded gateway package and snapshot', () => {
  const policy = EXPERIENCE_POLICY.bashWarn
  const header = encodeExperienceBudgetReport(payload({
    [policy.wireKey]: policy.max,
    [EXPERIENCE_RUNTIME_KEYS.delegate_max_concurrent]: 2,
    [EXPERIENCE_RUNTIME_KEYS.delegate_review_reserved_slots]: 5,
    [EXPERIENCE_RUNTIME_KEYS.delegate_max_per_parent]: 4,
    [EXPERIENCE_RUNTIME_KEYS.delegate_queue_wait_ms]: 45_000,
    [EXPERIENCE_DEFAULTS.projectMemoryBytes.id]: 1, // cannot override the compiled defaults
    OTHER_SETTING: 'notIncluded',
    secret: 987654321,
  }))
  assert.ok(header && header.length <= EXPERIENCE_BUDGET_WIRE.maxBytes)
  assert.doesNotMatch(header, /OTHER_SETTING|notIncluded|secret|987654321|OC_EXPERIENCE|OPENCLAUDE_/)
  const report = parseExperienceBudgetReport(header)
  assert.ok(report)
  assert.equal(report.values[policy.id], policy.max)
  assert.equal(report.values.delegate_max_concurrent, 2)
  assert.equal(report.values.delegate_review_reserved_slots, 1)
  assert.equal(report.values.delegate_max_per_parent, 4)
  assert.equal(report.values.delegate_queue_wait_ms, 45_000)
  for (const item of Object.values(EXPERIENCE_DEFAULTS)) {
    assert.equal(report.values[item.id], item.scope === 'gateway' ? item.value : undefined)
  }
  const fallback = parseExperienceBudgetReport(encodeExperienceBudgetReport(payload({
    [policy.wireKey]: policy.max + 1,
    [EXPERIENCE_RUNTIME_KEYS.delegate_review_reserved_slots]: 5,
  })))
  assert.equal(fallback?.values[policy.id], policy.value)
  assert.equal(fallback?.values.delegate_review_reserved_slots, undefined)
})

test('malformed, unbounded and non-numeric fields do not reach the admin view', () => {
  const prefix = 'v1;81;f0123456789abcde;'
  const key = EXPERIENCE_POLICY.toolWarn.id
  for (const invalid of ['', '__proto__=1', 'unknown=1', `${key}=100;uid=1`, `${key}=100;${key}=200`,
    `${key}=1e3`, `${key}=2.5`, `${key}=-1`, `${key}=9007199254740992`, `${key}=0,1`,
    `${key}=${'1'.repeat(EXPERIENCE_BUDGET_WIRE.maxBytes)}`]) {
    assert.equal(parseExperienceBudgetReport(prefix + invalid), null)
  }
  assert.equal(parseExperienceBudgetReport(['duplicate']), null)
  assert.equal(parseExperienceBudgetReport(`v2;81;f0123456789abcde;${key}=20`), null)
  assert.equal(encodeExperienceBudgetReport({ ...payload({}), revision: 'not-a-digest' }), null)
  assert.equal(encodeExperienceBudgetReport({ ...payload({}), config_epoch: '81\r\nX-Injected: bad' }), null)
})

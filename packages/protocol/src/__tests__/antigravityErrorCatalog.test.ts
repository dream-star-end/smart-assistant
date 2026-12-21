import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { getUserError } from '../userErrorCatalog.js'

describe('Antigravity error catalog contract', () => {
  test('Antigravity admission failure is actionable instead of the generic execution copy', () => {
    const e = getUserError('ANTIGRAVITY_UNAVAILABLE')
    assert.equal(e.code, 'antigravity_unavailable')
    assert.equal(e.category, 'model')
    assert.equal(e.retryable, false)
    assert.ok(e.actions.includes('switch_model'))
    assert.match(e.message, /切换其他模型/)
    assert.doesNotMatch(e.message, /这次操作未能完成/)
  })
})

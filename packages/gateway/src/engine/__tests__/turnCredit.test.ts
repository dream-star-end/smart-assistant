import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTurnPricing } from '../turnPricing.js'
import { CreditBudgetGuard, runningCostFenForUsage } from '../turnCredit.js'
import * as compat from '../../creditExhaustion.js'
import { _setPlatformPricingLookupForTests, lookupPlatformPricing } from '../../execEnv/catalogPricing.js'
import { turnPricing } from '../../subprocessSpawnConfig.js'

const pricing = {
  inputPerMtok: '100',
  outputPerMtok: '1000',
  cacheReadPerMtok: '10',
  cacheWritePerMtok: '0',
  multiplier: '1.000',
}

test('legacy budget entry and the adapters share the live price binding and guard', async () => {
  assert.equal(compat.CreditBudgetGuard, CreditBudgetGuard)
  assert.equal(compat.runningCostFenForUsage, runningCostFenForUsage)
  assert.equal(lookupPlatformPricing, turnPricing.lookupPlatformPricing)
  _setPlatformPricingLookupForTests(async id => id === 'known' ? pricing : null)
  try {
    const usage = { inputTokens: 1_000_000, outputTokens: 0 }
    assert.equal(await runningCostFenForUsage({ modelId: 'known', usage }), 100n)
    assert.equal(await runningCostFenForUsage({ modelId: 'missing', usage }), null)
  } finally {
    _setPlatformPricingLookupForTests(null)
  }
})

test('a replaced catalog controls alias resolution and refreshes the agent multiplier independently', async () => {
  let current = {
    configured: false,
    async getView() {
      return {
        canonicalize: (id: string) => id === 'alias' ? 'known' : id,
        resolve: (id: string) => id === 'known' ? { pricing } : null,
      }
    },
    async lookupAgentCostMultiplier(id: string) {
      return id === 'agent' ? '1.250' : null
    },
  }
  const prices = createTurnPricing(() => current)
  assert.equal(await prices.lookupPlatformPricing('alias'), null)
  assert.equal(await prices.lookupAgentMultiplier('agent'), null)
  current = { ...current, configured: true }
  assert.deepEqual(await prices.lookupPlatformPricing('alias'), pricing)
  assert.equal(await prices.lookupPlatformPricing('unknown'), null)
  assert.equal(await prices.lookupAgentMultiplier(' agent '), '1.250')
  current = { ...current, async getView() { throw new Error('catalog unavailable') } }
  assert.equal(await prices.lookupPlatformPricing('alias'), null)
  assert.equal(await prices.lookupAgentMultiplier('agent'), '1.250')
})

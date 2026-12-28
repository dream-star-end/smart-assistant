import assert from 'node:assert/strict'
import { test } from 'node:test'
import { seedDefaultConnectors } from '../declarativeSeed.js'

test('an unwired default seed rejects before using any database method', async () => {
  let lookups = 0
  const pool = { query: () => { lookups++; throw new Error('unexpected query') } }
  // Exercise an untyped / compiled entrypoint missing its mandatory dependency.
  await assert.rejects(Reflect.apply(seedDefaultConnectors, undefined, [pool]), {
    name: 'AssertionError',
    message: 'default connector seed requires a marketplace reviewer',
  })
  assert.equal(lookups, 0)
})

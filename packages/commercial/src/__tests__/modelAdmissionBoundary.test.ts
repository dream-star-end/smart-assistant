import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as http from '../http/proxy/modelAuthorityGate.js'
import * as native from '../providers/modelRequestAuthority.js'
import * as capability from '../providers/modelCapability.js'
import { CatalogUnknownError, UnknownCapabilitySchemaError } from '../billing/modelCatalog.js'

test('both ingress paths use a single catalog fence, error identity and history', () => {
  assert.deepEqual(Object.keys(http).sort(), Object.keys(native).sort())
  for (const key of Object.keys(http) as Array<keyof typeof http>) {
    assert.equal(http[key], native[key], key)
  }
  assert.equal(CatalogUnknownError, capability.CatalogUnknownError)
  assert.equal(UnknownCapabilitySchemaError, capability.UnknownCapabilitySchemaError)
  const source = { assertFresh: async () => { throw new CatalogUnknownError() } }
  assert.equal(http.getOrCreateRecoveryHistory(source), native.getOrCreateRecoveryHistory(source))
  assert.notEqual(http.getOrCreateRecoveryHistory(source), native.getOrCreateRecoveryHistory({ ...source }))
})

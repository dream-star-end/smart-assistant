import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomBytes } from 'node:crypto'
import * as connector from '../connectors/spec/signer.js'
import * as shared from '../plugins/contracts/signatures.js'
import * as store from '../connectors/store.js'
import * as connection from '../crypto/connectionIdentity.js'
import { createMediaResultTicket, verifyMediaResultTicket } from '../media-generation/http.js'
import { computeEnvMapDigest, deriveEdgeEnvKey, deriveSiteDbEnvKey } from '../sites/envCrypto.js'
import { hashSitePassword, verifySitePassword } from '../sites/types.js'
import { verifySitePasswordAsync } from '../sites/edgeServer.js'

test('connector and plugin entrypoints preserve identity and bind different record versions', () => {
  assert.equal(connector.signLegacyConnectorContract, shared.signLegacyConnectorContract)
  assert.equal(connector.verifyPluginContractV2, shared.verifyPluginContractV2)
  assert.equal(store.computeAccountKey, connection.computeAccountKey)
  assert.equal(store.connectionAad, connection.connectionAad)
  const env = { OPENCLAUDE_KMS_KEY: randomBytes(32).toString('base64') }
  const record: shared.PluginContractSignMetaV2 = {
    listingSlug: 'demo', versionId: 8, kind: 'connector', specHash: 'a'.repeat(64),
    execContractHash: 'b'.repeat(64), compilerVersion: 3, policyVersion: 4,
    pluginType: 'managed-browser',
  }
  const v1 = shared.signLegacyConnectorContract(record, { env })
  const v2 = connector.signPluginContractV2(record, { env })
  assert.ok(connector.verifyLegacyConnectorContract(record, v1.signature, v1.keyId, env))
  assert.ok(shared.verifyPluginContractV2(record, v2.signature, v2.keyId, env))
  assert.ok(!shared.verifyPluginContractV2(record, v1.signature, v1.keyId, env))
  assert.ok(!connector.verifyLegacyConnectorContract(record, v2.signature, v2.keyId, env))
  assert.ok(!shared.verifyPluginContractV2({ ...record, versionId: 9 }, v2.signature, v2.keyId, env))
  assert.ok(!connector.verifyLegacyConnectorContract(record, v1.signature, 'missing', env))
  assert.equal(store.connectionAad('seed', 5, 'demo').toString(), 'conn:seed:5:demo')
  assert.notEqual(store.computeAccountKey('A', env), store.computeAccountKey('B', env))
})

test('site storage and edge keep distinct derivations; unlock accepts the persisted verifier', async () => {
  const secret = randomBytes(32).toString('hex')
  assert.notDeepEqual(deriveSiteDbEnvKey(secret), deriveEdgeEnvKey(secret, 'site'))
  assert.notDeepEqual(deriveEdgeEnvKey(secret, 'a'), deriveEdgeEnvKey(secret, 'b'))
  assert.equal(computeEnvMapDigest({}, 'site', secret), '')
  assert.equal(computeEnvMapDigest({ b: '2', a: '1' }, 'site', secret), computeEnvMapDigest({ a: '1', b: '2' }, 'site', secret))
  assert.notEqual(computeEnvMapDigest({ a: '1' }, 'a', secret), computeEnvMapDigest({ a: '1' }, 'b', secret))
  const { salt, hash } = hashSitePassword('unit-test-only')
  for (const [value, ok] of [['unit-test-only', true], ['mismatch', false]] as const) {
    assert.equal(verifySitePassword(value, salt, hash), ok)
    assert.equal(await verifySitePasswordAsync(value, salt, hash), ok)
  }
})

test('result tickets keep the job and expiry bound to the media receipt', () => {
  const key = randomBytes(32)
  const ticket = createMediaResultTicket(key, '10', 'job-1', 200)
  assert.equal(verifyMediaResultTicket(key, ticket, 'job-1', 201), '10')
  assert.throws(() => verifyMediaResultTicket(key, ticket, 'job-2', 201))
  assert.throws(() => verifyMediaResultTicket(key, ticket, 'job-1', 2000))
})

import assert from 'node:assert/strict'
import test from 'node:test'
import * as legacyAlert from '../admin/alertEvents.js'
import * as alert from '../types/alertEvents.js'
import * as legacyLock from '../marketplace/locking.js'
import * as locks from '../db/marketplaceLocks.js'
import { ConnectorError, toConnectorError } from '../connectors/errors.js'
import * as errors from '../types/connectorErrors.js'
import * as policy from '../connectors/outboundPolicy.js'
import * as origin from '../transport/validatedOrigin.js'
import { directEgressDispatcher as proxyDirect } from '../http/proxy/upstreamDirectEgress.js'
import { directEgressDispatcher as accountDirect } from '../account-pool/egressDispatcher.js'
import { directEgressDispatcher } from '../transport/directEgress.js'
import { ocrSettings } from '../configRegistry/ocrSettings.js'

test('legacy imports retain shared catalog, lock order, policy and dispatcher identity', () => {
  assert.deepEqual(legacyAlert, alert)
  assert.deepEqual(legacyLock, locks)
  assert.equal(accountDirect, directEgressDispatcher)
  assert.equal(proxyDirect, directEgressDispatcher)
  assert.equal(policy.pinnedHttpsFetch, origin.pinnedHttpsFetch)
  assert.equal(policy.resolvePinnedAddress, origin.resolvePinnedAddress)
  assert.equal(policy.makePinnedDispatcher, origin.makePinnedDispatcher)
  assert.equal(ConnectorError, errors.ConnectorError)
  assert.equal(toConnectorError, errors.toConnectorError)
  assert.throws(() => origin.normalizeHttpsOrigin('not an origin'), ConnectorError)
})

test('OCR options resolve once at construction with explicit empty strings preserved', () => {
  const saved = process.env.OC_OCR_RESULT_DIR
  try {
    process.env.OC_OCR_RESULT_DIR = 'first'
    const options = ocrSettings({ apiKey: '', ticketKeys: '' })
    process.env.OC_OCR_RESULT_DIR = 'later'
    assert.deepEqual(options, { apiKey: '', keyConfig: '', resultDir: 'first' })
    assert.equal(ocrSettings({ apiKey: '', ticketKeys: '' }).resultDir, 'later')
    assert.equal(ocrSettings({ apiKey: '', ticketKeys: '', resultDir: '' }).resultDir, '')
  } finally {
    if (saved === undefined) Reflect.deleteProperty(process.env, 'OC_OCR_RESULT_DIR')
    else process.env.OC_OCR_RESULT_DIR = saved
  }
})

test('API bridge and inbound delivery retain their separate original wire formats', async () => {
  const { createHmac } = await import('node:crypto')
  const { computeBridgeNonce, computeInboundNonce } = await import('../bridgeSecret.js')
  const key = 'fixture-only'
  for (const id of [71, '71', '0071']) {
    assert.equal(computeBridgeNonce(key, id), createHmac('sha256', key).update(String(id)).digest('hex'))
    assert.equal(computeInboundNonce(key, id), createHmac('sha256', key).update(`inbound:${String(id)}`).digest('base64url'))
  }
})

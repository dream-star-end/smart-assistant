/**
 * GET /api/features: the web UI's only window onto server-side feature flags.
 * The container serves it, the master proxies it, and /api/config stays host-only.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/serverFeaturesRoute.test.ts
 */
import * as assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { readServerFeatures, type ServerFeatures } from '@openclaude/protocol'
import { APP_CONFIG_ROUTES, type AppConfigRoutesIo } from '../routes/appConfig.js'
import { dispatchRoutes } from '../routes/routeTable.js'
import { matchBridgeApiAllowlist, matchCommercialContainerApiProxy } from '../bridgeApiAllowlist.js'
import { readGatewaySource } from './helpers/gatewaySource.js'

const here = dirname(fileURLToPath(import.meta.url))
// OCV5-493: KNOWN_ROUTES / normalizePath moved with the HTTP entry to gatewayHttp.ts; read the source set.
const serverSrc = readGatewaySource()
// FINDINGS §7.5 2b: /api/features and /api/config dispatch live in the APP_CONFIG_ROUTES table.
const routeSrc = readFileSync(join(here, '../routes/appConfig.ts'), 'utf8')

const settingsSrc = readFileSync(join(here, '../gatewayRuntimeSettings.ts'), 'utf8')

function verifyFallback(block: string, source: string) {
  assert.match(block, /: serverFeatureSnapshot\(\)/)
  assert.match(source, /function serverFeatureSnapshot\(env: Env = process\.env\)\s*\{\s*return readServerFeatures\(env\)/)
}

function readFeatures(path: string, getServerFeatures?: () => ServerFeatures) {
  let body = ''
  const io = {
    deps: { config: { gateway: {}, auth: {}, channels: {} } },
    getServerFeatures,
  } as unknown as AppConfigRoutesIo
  const response = {
    writeHead(status: number) { assert.equal(status, 200) },
    end(text: string) { body = text },
  } as unknown as ServerResponse
  assert.equal(dispatchRoutes(
    APP_CONFIG_ROUTES, io, { method: 'GET', headers: {} } as IncomingMessage,
    response, new URL(path, 'http://gateway.test'),
  ), true)
  return JSON.parse(body).features
}

describe('GET /api/features', () => {
  it('body shape: { features: { chips, recipeSchedule, unfiledSuggest, timelineShadow } } from env', () => {
    const body = { features: readServerFeatures({ OC_P5_CHIPS: 'on', OC_P5_RECIPE_SCHEDULE: 'TRUE' }) }
    // OCV5-630 added timelineShadow to SERVER_FEATURE_ENV; unset here, so it reads off.
    assert.deepEqual(body, {
      features: { chips: true, recipeSchedule: true, unfiledSuggest: false, timelineShadow: false },
    })
    assert.deepEqual(JSON.parse(JSON.stringify(body)), body)
  })

  it('routes/appConfig.ts serves GET /api/features with runtimeConfig fallback + ETag/304, and /api/config carries the same features', () => {
    const at = routeSrc.indexOf("url.pathname === '/api/features'")
    assert.ok(at >= 0, "routes/appConfig.ts must dispatch url.pathname === '/api/features'")
    const cfgAt = routeSrc.indexOf("url.pathname === '/api/config'")
    assert.ok(cfgAt > at)
    const block = routeSrc.slice(at, cfgAt)
    assert.match(block, /req\.method !== 'GET'/)
    assert.match(block, /io\.getServerFeatures/)
    verifyFallback(block, settingsSrc)
    assert.match(block, /X-OpenClaude-Config-Epoch/)
    assert.match(block, /Cache-Control.*no-store/)
    assert.match(block, /res\.writeHead\(304/)
    const cfgBlock = routeSrc.slice(cfgAt, routeSrc.indexOf('return true\n', cfgAt))
    assert.match(cfgBlock, /io\.getServerFeatures/)
    verifyFallback(cfgBlock, settingsSrc)
    assert.ok(serverSrc.includes("'/api/features'"), 'KNOWN_ROUTES must list /api/features')
  })

  it('rejects direct ambient reads and missing default binding at the settings authority', () => {
    assert.throws(() => verifyFallback(': readServerFeatures(process.env)', settingsSrc))
    assert.throws(() => verifyFallback(': serverFeatureSnapshot()', settingsSrc.replace(
      'serverFeatureSnapshot(env: Env = process.env)', 'serverFeatureSnapshot(env: Env = {})',
    )))
  })

  it('both handlers use the protocol fallback and prefer current runtime values on each call', () => {
    for (const path of ['/api/features', '/api/config']) {
      const fallback = readServerFeatures(process.env)
      assert.deepEqual(readFeatures(path), fallback)
      let runtime = { ...fallback, chips: !fallback.chips }
      const get = () => runtime
      assert.deepEqual(readFeatures(path, get), runtime)
      runtime = { ...fallback, timelineShadow: !fallback.timelineShadow }
      assert.deepEqual(readFeatures(path, get), runtime)
      assert.deepEqual(readFeatures(path), fallback)
    }
  })

  it('master proxies GET /api/features only; /api/config is not proxied', () => {
    assert.equal(matchCommercialContainerApiProxy('/api/features', 'GET')?.label, '/api/features')
    assert.equal(matchBridgeApiAllowlist('/api/features', 'POST'), null)
    assert.equal(matchCommercialContainerApiProxy('/api/features/x', 'GET'), null)
    assert.equal(matchCommercialContainerApiProxy('/api/config', 'GET'), null)
  })
})

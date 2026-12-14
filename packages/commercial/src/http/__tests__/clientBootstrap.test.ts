import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { describe, test } from 'node:test'
import { ClientBootstrapResponseSchema } from '@openclaude/protocol'
import { Value } from '@sinclair/typebox/value'
import { ensureDesktopOriginCert } from '../../desktop/deviceCa.js'
import { resetDesktopFlagCache, setDesktopSettingsLoader } from '../../desktop/flags.js'
import type { FlavorIdentity } from '../../flavor/assertFlavor.js'
import { rootLogger } from '../../logging/logger.js'
import {
  compareSemver,
  computeClientUpgradePolicy,
  handleClientBootstrap,
  parseClientBootstrapHeaders,
  resolveClientDeployEnv,
} from '../clientBootstrap.js'
import { handleDesktopBootstrap } from '../desktopBootstrap.js'
import type { CommercialHttpDeps, RequestContext } from '../handlers.js'
import { buildCommercialRoutes, COMMERCIAL_ROUTE_PREFIXES } from '../router.js'
import { HttpError } from '../util.js'

const JWT = 'client-bootstrap-test-secret-32bytes-min!'

function dummyDeps(
  overrides: Partial<CommercialHttpDeps> = {},
  redisIncr?: () => Promise<number>,
): CommercialHttpDeps {
  let n = 0
  return {
    jwtSecret: JWT,
    mailer: { send: async () => {} },
    redis: {
      async incr() {
        if (redisIncr) return redisIncr()
        n += 1
        return n
      },
      async expire() {
        return 1
      },
    },
    ...overrides,
  } as CommercialHttpDeps
}

function ctx(): RequestContext {
  return {
    requestId: 'req-bootstrap-1',
    clientIp: '203.0.113.42',
    authBoundIp: '203.0.113.42',
    userAgent: 'openclaude-test/1.0',
    log: rootLogger.child({ subsys: 'test' }),
  }
}

function getReq(url: string, headers: Record<string, string> = {}): IncomingMessage {
  const stream = Readable.from([]) as IncomingMessage
  stream.method = 'GET'
  stream.url = url
  const normalized: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    normalized[k.toLowerCase()] = v
  }
  stream.headers = normalized
  return stream
}

function response(): {
  res: ServerResponse
  headers: Record<string, string>
  body: () => Record<string, unknown>
  status: () => number
} {
  const headers: Record<string, string> = {}
  let payload = ''
  let statusCode = 200
  const res = {
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = String(v)
    },
    get statusCode() {
      return statusCode
    },
    set statusCode(v: number) {
      statusCode = v
    },
    end(chunk?: string) {
      payload = chunk ?? ''
    },
  } as unknown as ServerResponse
  return {
    res,
    headers,
    body: () => JSON.parse(payload || '{}') as Record<string, unknown>,
    status: () => statusCode,
  }
}

type EnvSnap = Record<string, string | undefined>
function snapEnv(keys: string[]): EnvSnap {
  const out: EnvSnap = {}
  for (const k of keys) out[k] = process.env[k]
  return out
}
function restoreEnv(snap: EnvSnap): void {
  for (const [k, v] of Object.entries(snap)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
}

const ENV_KEYS = [
  'OC_DESKTOP_VIRTUAL_CONTAINER',
  'OC_DESKTOP_KIND_KILLSWITCH',
  'OC_DESKTOP_PUBLIC_HOST',
  'OC_DESKTOP_PUBLIC_TLS_PORT',
  'OC_DESKTOP_PUBLIC_EGRESS_PORT',
  'OC_DESKTOP_MIN_APP_VERSION',
  'OPENCLAUDE_DEVICE_CA_DIR',
  'OPENCLAUDE_PUBLIC_ORIGIN',
  'LINUXDO_CLIENT_ID',
  'LINUXDO_CLIENT_SECRET',
  'GITHUB_OAUTH_CLIENT_ID',
  'GITHUB_OAUTH_CLIENT_SECRET',
  'GITHUB_OAUTH_REDIRECT_URI',
  'OC_P5_CHIPS',
  'OC_P5_RECIPE_SCHEDULE',
  'OC_INSTANCE_ID',
]

const PROD_IDENTITY = {
  status: 'ok',
  flavor: 'commercial',
  deployEnv: 'prod',
} as unknown as FlavorIdentity

const DOGFOOD_IDENTITY = {
  status: 'ok',
  flavor: 'selfhost',
  deployEnv: 'dogfood',
} as unknown as FlavorIdentity

describe('GET /api/client/bootstrap — pure helpers', () => {
  test('compareSemver handles standard versions, v-prefix, prereleases, and invalid input', () => {
    assert.equal(compareSemver('0.4.0', '0.5.0'), -1)
    assert.equal(compareSemver('0.5.0', '0.5.0'), 0)
    assert.equal(compareSemver('v0.5.1', '0.5.0'), 1)
    assert.equal(compareSemver('0.5.0-beta.1', '0.5.0'), -1)
    assert.equal(compareSemver('0.5.0', '0.5.0-beta.1'), 1)
    assert.equal(compareSemver('not-a-semver', '0.5.0'), null)
  })

  test('parseClientBootstrapHeaders negotiates web/desktop/mobile and ignores invalid values', () => {
    assert.deepEqual(parseClientBootstrapHeaders(getReq('/api/client/bootstrap')), {
      clientKind: 'web',
      explicitClientKind: null,
      clientVersion: null,
      protocolVersion: null,
    })
    assert.deepEqual(
      parseClientBootstrapHeaders(
        getReq('/api/client/bootstrap', {
          'X-OpenClaude-Client-Kind': 'Desktop',
          'X-OpenClaude-Client-Version': '0.5.0',
          'X-OpenClaude-Protocol-Version': '1',
        }),
      ),
      {
        clientKind: 'desktop',
        explicitClientKind: 'desktop',
        clientVersion: '0.5.0',
        protocolVersion: 1,
      },
    )
    assert.deepEqual(
      parseClientBootstrapHeaders(
        getReq('/api/client/bootstrap', {
          'X-OpenClaude-Client-Kind': 'smart-fridge',
          'X-OpenClaude-Protocol-Version': 'abc',
        }),
      ),
      {
        clientKind: 'web',
        explicitClientKind: null,
        clientVersion: null,
        protocolVersion: null,
      },
    )
  })

  test('computeClientUpgradePolicy covers none / recommended / required across web, desktop, mobile and protocol', () => {
    // Desktop below min -> required
    assert.equal(
      computeClientUpgradePolicy({
        clientKind: 'desktop',
        clientVersion: '0.4.0',
        clientProtocolVersion: 1,
        protocolVersion: 1,
        minSupportedProtocol: 1,
        minClientVersion: { desktop: '0.5.0' },
      }),
      'required',
    )
    // Desktop >= min, < recommended -> recommended
    assert.equal(
      computeClientUpgradePolicy({
        clientKind: 'desktop',
        clientVersion: '0.5.0',
        clientProtocolVersion: 1,
        protocolVersion: 1,
        minSupportedProtocol: 1,
        minClientVersion: { desktop: '0.5.0' },
        recommendedClientVersion: { desktop: '0.6.0' },
      }),
      'recommended',
    )
    // Desktop current -> none
    assert.equal(
      computeClientUpgradePolicy({
        clientKind: 'desktop',
        clientVersion: '0.6.0',
        clientProtocolVersion: 1,
        protocolVersion: 1,
        minSupportedProtocol: 1,
        minClientVersion: { desktop: '0.5.0' },
        recommendedClientVersion: { desktop: '0.6.0' },
      }),
      'none',
    )
    // Mobile below min -> required; below recommended -> recommended; current -> none
    assert.equal(
      computeClientUpgradePolicy({
        clientKind: 'mobile',
        clientVersion: '0.8.9',
        clientProtocolVersion: 1,
        protocolVersion: 1,
        minSupportedProtocol: 1,
        minClientVersion: { mobile: '0.9.0' },
      }),
      'required',
    )
    assert.equal(
      computeClientUpgradePolicy({
        clientKind: 'mobile',
        clientVersion: '0.9.0',
        clientProtocolVersion: 1,
        protocolVersion: 1,
        minSupportedProtocol: 1,
        minClientVersion: { mobile: '0.9.0' },
        recommendedClientVersion: { mobile: '1.0.0' },
      }),
      'recommended',
    )
    // Web build mismatch -> recommended; match -> none
    assert.equal(
      computeClientUpgradePolicy({
        clientKind: 'web',
        clientVersion: 'build-old',
        clientProtocolVersion: 1,
        protocolVersion: 1,
        minSupportedProtocol: 1,
        minClientVersion: { webBuildId: 'build-new' },
      }),
      'recommended',
    )
    assert.equal(
      computeClientUpgradePolicy({
        clientKind: 'web',
        clientVersion: 'build-new',
        clientProtocolVersion: 1,
        protocolVersion: 1,
        minSupportedProtocol: 1,
        minClientVersion: { webBuildId: 'build-new' },
      }),
      'none',
    )
    // Protocol floor & soft recommendation
    assert.equal(
      computeClientUpgradePolicy({
        clientKind: 'web',
        clientVersion: null,
        clientProtocolVersion: 1,
        protocolVersion: 3,
        minSupportedProtocol: 2,
        minClientVersion: {},
      }),
      'required',
    )
    assert.equal(
      computeClientUpgradePolicy({
        clientKind: 'web',
        clientVersion: null,
        clientProtocolVersion: 2,
        protocolVersion: 3,
        minSupportedProtocol: 2,
        minClientVersion: {},
      }),
      'recommended',
    )
  })

  test('resolveClientDeployEnv derives prod/dogfood/staging from FlavorIdentity and env id (never legacy isSelfhost)', () => {
    const env = snapEnv(ENV_KEYS)
    try {
      assert.equal(resolveClientDeployEnv({ flavorIdentity: PROD_IDENTITY }), 'prod')
      assert.equal(resolveClientDeployEnv({ flavorIdentity: DOGFOOD_IDENTITY }), 'dogfood')
      assert.equal(resolveClientDeployEnv({ deployEnv: 'staging' }), 'staging')
      process.env.OC_INSTANCE_ID = 'master-staging-1'
      assert.equal(
        resolveClientDeployEnv({ flavorIdentity: { status: 'skipped', reason: 'no-manifest' } }),
        'staging',
      )
    } finally {
      restoreEnv(env)
    }
  })
})

describe('GET /api/client/bootstrap — HTTP handler & conditional desktop block', () => {
  test('Web/Desktop/Mobile header negotiation, deployEnv, features, capabilities, and schema conformance', async () => {
    const env = snapEnv(ENV_KEYS)
    const dir = await mkdtemp(path.join(os.tmpdir(), 'oc-client-boot-'))
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = '1'
    process.env.OPENCLAUDE_DEVICE_CA_DIR = dir
    process.env.OC_DESKTOP_PUBLIC_HOST = 'desktop.example.test'
    process.env.OC_DESKTOP_PUBLIC_TLS_PORT = '18445'
    process.env.OC_DESKTOP_PUBLIC_EGRESS_PORT = '18446'
    process.env.OC_DESKTOP_MIN_APP_VERSION = '0.5.0'
    process.env.LINUXDO_CLIENT_ID = 'ld-id'
    process.env.LINUXDO_CLIENT_SECRET = 'ld-secret'
    process.env.GITHUB_OAUTH_CLIENT_ID = 'gh-id'
    process.env.GITHUB_OAUTH_CLIENT_SECRET = 'gh-secret'
    process.env.GITHUB_OAUTH_REDIRECT_URI = 'https://claudeai.chat/api/auth/github/callback'
    process.env.OC_P5_CHIPS = '1'
    process.env.OC_P5_RECIPE_SCHEDULE = '1'
    resetDesktopFlagCache()
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [1] }))

    try {
      await ensureDesktopOriginCert()
      const deps = dummyDeps({
        isSelfhostV5: true, // MUST NOT affect deployEnv when FlavorIdentity is prod
        hupijiaoConfig: { appId: 'app', appSecret: 'sec' },
      })

      // 1. Desktop v0.4.0 -> upgradePolicy: required, desktop block included, deployEnv from FlavorIdentity ('prod')
      const deskOld = response()
      await handleClientBootstrap(
        getReq('/api/client/bootstrap', {
          'X-OpenClaude-Client-Kind': 'desktop',
          'X-OpenClaude-Client-Version': '0.4.0',
          'X-OpenClaude-Protocol-Version': '1',
        }),
        deskOld.res,
        ctx(),
        deps,
        { flavorIdentity: PROD_IDENTITY },
      )
      assert.equal(deskOld.status(), 200)
      assert.equal(deskOld.headers['cache-control'], 'public, max-age=60')
      assert.match(deskOld.headers.vary ?? '', /X-OpenClaude-Client-Kind/)
      const deskOldBody = deskOld.body()
      assert.equal(Value.Check(ClientBootstrapResponseSchema, deskOldBody), true)
      assert.equal(deskOldBody.protocolVersion, 1)
      assert.equal(deskOldBody.minSupportedProtocol, 1)
      assert.equal(deskOldBody.upgradePolicy, 'required')
      assert.equal(deskOldBody.deployEnv, 'prod')
      assert.equal(deskOldBody.instanceName, 'Clarvy')
      assert.deepEqual((deskOldBody.capabilities as Record<string, unknown>).oauthProviders, [
        'linuxdo',
        'github',
      ])
      assert.equal((deskOldBody.capabilities as Record<string, unknown>).billingEnabled, true)
      assert.equal((deskOldBody.capabilities as Record<string, unknown>).nativePkceEnabled, true)
      assert.equal(
        (deskOldBody.capabilities as Record<string, unknown>).desktopLocalModeEnabled,
        true,
      )
      assert.equal((deskOldBody.features as Record<string, unknown>).chips, true)
      assert.equal((deskOldBody.features as Record<string, unknown>).recipeSchedule, true)
      assert.deepEqual(deskOldBody.auth, {
        browserAuthorizePath: '/api/auth/native/authorize',
        browserAuthorizePagePath: '/auth/native/authorize',
        supportsLoopbackCallback: true,
      })
      const desktopBlock = deskOldBody.desktop as Record<string, unknown>
      assert.ok(desktopBlock, 'desktop client must receive desktop bootstrap block when assembled')
      assert.equal(desktopBlock.registerOrigin, 'https://desktop.example.test:18445')
      assert.equal(desktopBlock.egressOrigin, 'https://desktop.example.test:18446')
      assert.equal(typeof desktopBlock.spkiPin, 'string')
      assert.match(String(desktopBlock.deviceCaPem), /BEGIN CERTIFICATE/)
      assert.match(String(desktopBlock.keyringFp), /^[0-9a-f]{16,64}$/)
      assert.equal(desktopBlock.deepLinkScheme, 'openclaude')

      // 2. Web client on dogfood -> deployEnv='dogfood', desktop block omitted
      const webCap = response()
      await handleClientBootstrap(
        getReq('/api/client/bootstrap', {
          'X-OpenClaude-Client-Kind': 'web',
          'X-OpenClaude-Client-Version': 'build-1',
        }),
        webCap.res,
        ctx(),
        deps,
        { flavorIdentity: DOGFOOD_IDENTITY, minClientVersion: { desktop: '0.5.0', webBuildId: 'build-2' } },
      )
      assert.equal(webCap.status(), 200)
      const webBody = webCap.body()
      assert.equal(Value.Check(ClientBootstrapResponseSchema, webBody), true)
      assert.equal(webBody.deployEnv, 'dogfood')
      assert.equal(webBody.instanceName, 'Clarvy Dogfood')
      assert.equal(webBody.upgradePolicy, 'recommended')
      assert.equal(webBody.desktop, undefined, 'explicit web client must omit desktop mTLS block')

      // 3. Mobile v0.9.0 -> desktop block omitted, upgradePolicy='none'
      const mobCap = response()
      await handleClientBootstrap(
        getReq('/api/client/bootstrap', {
          'X-OpenClaude-Client-Kind': 'mobile',
          'X-OpenClaude-Client-Version': '0.9.0',
          'X-OpenClaude-Protocol-Version': '1',
        }),
        mobCap.res,
        ctx(),
        deps,
        {
          flavorIdentity: PROD_IDENTITY,
          minClientVersion: { desktop: '0.5.0', mobile: '0.9.0' },
        },
      )
      assert.equal(mobCap.status(), 200)
      const mobBody = mobCap.body()
      assert.equal(Value.Check(ClientBootstrapResponseSchema, mobBody), true)
      assert.equal(mobBody.upgradePolicy, 'none')
      assert.equal(mobBody.desktop, undefined, 'mobile client must never receive desktop mTLS block')

      // 4. Unannotated probe when desktop is assembled & configured -> desktop block included
      const probeCap = response()
      await handleClientBootstrap(
        getReq('/api/client/bootstrap'),
        probeCap.res,
        ctx(),
        deps,
        { flavorIdentity: PROD_IDENTITY },
      )
      assert.equal(probeCap.status(), 200)
      assert.ok(probeCap.body().desktop, 'unannotated probe gets desktop block when configured')

      // 5. Legacy GET /api/desktop/bootstrap stays 100% intact (zero regression)
      const legacyCap = response()
      await handleDesktopBootstrap(
        getReq('/api/desktop/bootstrap'),
        legacyCap.res,
        ctx(),
        deps,
      )
      assert.equal(legacyCap.status(), 200)
      const legacyBody = legacyCap.body()
      assert.equal(legacyBody.v, 1)
      assert.equal(
        legacyBody.register_wss,
        'wss://desktop.example.test:18445/ws/desktop-container-register',
      )
      assert.equal(legacyBody.master_https, 'https://desktop.example.test:18445')
      assert.equal(legacyBody.egress_https, 'https://desktop.example.test:18446')
      assert.equal(legacyBody.origin_spki_pin, desktopBlock.spkiPin)
    } finally {
      restoreEnv(env)
      setDesktopSettingsLoader(null)
      resetDesktopFlagCache()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('desktop unconfigured/not assembled returns 200 without desktop block and never creates CA files', async () => {
    const env = snapEnv(ENV_KEYS)
    const dir = await mkdtemp(path.join(os.tmpdir(), 'oc-client-boot-empty-'))
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = '1'
    process.env.OPENCLAUDE_DEVICE_CA_DIR = dir
    Reflect.deleteProperty(process.env, 'OC_DESKTOP_PUBLIC_HOST')
    Reflect.deleteProperty(process.env, 'LINUXDO_CLIENT_ID')
    Reflect.deleteProperty(process.env, 'LINUXDO_CLIENT_SECRET')
    Reflect.deleteProperty(process.env, 'GITHUB_OAUTH_CLIENT_ID')
    resetDesktopFlagCache()
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [1] }))

    try {
      const cap = response()
      await handleClientBootstrap(
        getReq('/api/client/bootstrap', {
          'X-OpenClaude-Client-Kind': 'desktop',
          'X-OpenClaude-Client-Version': '0.5.0',
        }),
        cap.res,
        ctx(),
        dummyDeps(),
        { flavorIdentity: PROD_IDENTITY },
      )
      assert.equal(cap.status(), 200)
      const body = cap.body()
      assert.equal(Value.Check(ClientBootstrapResponseSchema, body), true)
      assert.equal(body.desktop, undefined)
      assert.deepEqual((body.capabilities as Record<string, unknown>).oauthProviders, [])
      assert.equal((body.capabilities as Record<string, unknown>).billingEnabled, false)
      const files = await readdir(dir)
      assert.equal(files.length, 0, 'anonymous client bootstrap must never mint CA files')
    } finally {
      restoreEnv(env)
      setDesktopSettingsLoader(null)
      resetDesktopFlagCache()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('rate limit -> 429 RATE_LIMITED', async () => {
    await assert.rejects(
      () =>
        handleClientBootstrap(
          getReq('/api/client/bootstrap'),
          response().res,
          ctx(),
          dummyDeps({}, async () => 121),
          { flavorIdentity: PROD_IDENTITY },
        ),
      (err: unknown) => err instanceof HttpError && err.status === 429 && err.code === 'RATE_LIMITED',
    )
  })

  test('GET /api/client/bootstrap is registered in router alongside /api/desktop/bootstrap and covered by prefixes', () => {
    const routes = buildCommercialRoutes(dummyDeps())
    assert.ok(
      routes.some((r) => r.method === 'GET' && r.path === '/api/client/bootstrap'),
      'GET /api/client/bootstrap must be registered in buildCommercialRoutes',
    )
    assert.ok(
      routes.some((r) => r.method === 'GET' && r.path === '/api/desktop/bootstrap'),
      'legacy GET /api/desktop/bootstrap must remain registered',
    )
    assert.ok(
      COMMERCIAL_ROUTE_PREFIXES.some((p) => '/api/client/bootstrap'.startsWith(p)),
      'COMMERCIAL_ROUTE_PREFIXES must claim /api/client/bootstrap',
    )
  })
})

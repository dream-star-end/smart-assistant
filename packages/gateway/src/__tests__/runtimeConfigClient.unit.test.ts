/**
 * OCV5-1155 Wave 1 + Wave 3 — RuntimeConfigClient, /api/features ETag/304,
 * /internal/v3/runtime-config-invalidate nonce auth, /healthz capability,
 * OPENCLAUDE_LOG_LEVEL unfreeze, and 7 gateway hot-read consumer unit tests.
 *
 * Run: node --import tsx --test packages/gateway/src/__tests__/runtimeConfigClient.unit.test.ts
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, test } from 'node:test'

import {
  EXPERIENCE_BUDGET_WIRE,
  EXPERIENCE_DEFAULTS,
  RUNTIME_CONFIG_INVALIDATE_PATH,
  RUNTIME_CONFIG_PATH,
  RUNTIME_CONFIG_SCHEMA_VERSION,
  parseExperienceBudgetReport,
  type RuntimeConfigWirePayload,
  type ToolCalledEvent,
} from '@openclaude/protocol'

import { isActionPolicyEnabled } from '../actionPolicyEngine.js'
import { checkInboundBypass, type ChannelHandlersHost } from '../channelHandlers.js'
import {
  getDelegateMaxConcurrent,
  getDelegateMaxPerParent,
  getDelegateReviewReservedSlots,
} from '../delegateCapacity.js'
import { parseDelegateQueueWaitMs } from '../delegateCapacityRuntime.js'
import { serializeEventForPersistence } from '../eventPersist.js'
import { applyGatewayLogLevel, gatewayLogLevel } from '../logger.js'
import { isProjectContextRuntimeEnabled } from '../projectContextRuntime.js'
import { APP_CONFIG_ROUTES, type AppConfigRoutesIo } from '../routes/appConfig.js'
import { PLATFORM_ROUTES, type PlatformRoutesIo } from '../routes/platform.js'
import { dispatchRoutes } from '../routes/routeTable.js'
import { SYSTEM_ROUTES, type SystemRoutesIo } from '../routes/system.js'
import {
  DEFAULT_RUNTIME_CONFIG_JITTER_RATIO,
  DEFAULT_RUNTIME_CONFIG_POLL_INTERVAL_MS,
  RuntimeConfigClient,
  runtimeConfigClient,
} from '../runtimeConfigClient.js'
import { readSkillShadowConfig } from '../skillShadowReporter.js'
import { isUploadRetentionEnabled } from '../uploadRetention.js'
import { isToolFailureAuditEnabled } from '../v3ToolFailureReporter.js'

const VALID_NONCE = 'A'.repeat(43)
const WRONG_NONCE = 'B'.repeat(43)

function makePayload(
  epoch: string,
  overrides: {
    revision?: string
    features?: Record<string, boolean>
    runtime?: Record<string, unknown>
  } = {},
): RuntimeConfigWirePayload {
  return {
    schema_version: RUNTIME_CONFIG_SCHEMA_VERSION,
    config_epoch: epoch,
    revision: overrides.revision ?? `rev-${epoch}-abcdef01`,
    issued_at: '2026-12-08T14:00:00.000Z',
    features: {
      chips: false,
      recipeSchedule: false,
      unfiledSuggest: false,
      timelineShadow: false,
      taskboard: true,
      filecardSniff: false,
      ...(overrides.features ?? {}),
    },
    runtime: {
      OC_REDACT_TOOL_EVENT_PREVIEWS: true,
      OC_TOOL_FAILURE_AUDIT: true,
      OC_UPLOAD_RETENTION_ENABLED: true,
      OPENCLAUDE_DELEGATE_MAX_CONCURRENT: 8,
      OPENCLAUDE_DELEGATE_REVIEW_RESERVED_SLOTS: 2,
      OPENCLAUDE_DELEGATE_MAX_PER_PARENT: 5,
      OPENCLAUDE_DELEGATE_QUEUE_WAIT_MS: 45_000,
      OPENCLAUDE_ACTION_POLICY: false,
      OC_PROJECT_CONTEXT: true,
      OC_SKILL_SHADOW_SAMPLE_RATE: 0.25,
      ...(overrides.runtime ?? {}),
    },
  }
}

interface MockHttpCapture {
  status: number
  headers: Record<string, string>
  body: string
}

function makeMockRes(): { res: ServerResponse; out: MockHttpCapture; done: Promise<void> } {
  const out: MockHttpCapture = { status: 0, headers: {}, body: '' }
  let resolveDone!: () => void
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })
  const res = {
    headersSent: false,
    setHeader(name: string, value: string) {
      out.headers[name.toLowerCase()] = String(value)
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      out.status = code
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          out.headers[k.toLowerCase()] = String(v)
        }
      }
      ;(res as { headersSent: boolean }).headersSent = true
      return res
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        out.body += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      }
      resolveDone()
      return res
    },
  } as unknown as ServerResponse
  return { res, out, done }
}

function makeMockReq(opts: {
  method: string
  url: string
  headers?: Record<string, string>
  remoteAddress?: string
}): { req: IncomingMessage; url: URL } {
  const normalizedHeaders: Record<string, string> = {}
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    normalizedHeaders[k.toLowerCase()] = v
  }
  const req = {
    method: opts.method,
    url: opts.url,
    headers: normalizedHeaders,
    socket: { remoteAddress: opts.remoteAddress ?? '127.0.0.1' },
  } as unknown as IncomingMessage
  return { req, url: new URL(opts.url, 'http://127.0.0.1:18789') }
}

const tempDirs: string[] = []
function makeTempLkgPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'oc-rc-unit-'))
  tempDirs.push(dir)
  return join(dir, 'runtime-config-lkg.json')
}

afterEach(() => {
  runtimeConfigClient._resetForTests()
  applyGatewayLogLevel('env')
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Wave 1: OPENCLAUDE_LOG_LEVEL lazy/dynamic unfreeze', () => {
  test('reads OPENCLAUDE_LOG_LEVEL lazily until overridden and restores env lookup on "env"', () => {
    const prev = process.env.OPENCLAUDE_LOG_LEVEL
    try {
      applyGatewayLogLevel('env')
      process.env.OPENCLAUDE_LOG_LEVEL = 'warn'
      assert.equal(gatewayLogLevel.get(), 'warn')

      process.env.OPENCLAUDE_LOG_LEVEL = 'debug'
      assert.equal(gatewayLogLevel.get(), 'debug')

      applyGatewayLogLevel('error')
      assert.equal(gatewayLogLevel.get(), 'error')

      // Clearing override restores lazy env reading
      applyGatewayLogLevel('env')
      assert.equal(gatewayLogLevel.get(), 'debug')
    } finally {
      if (prev === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_LOG_LEVEL')
      else process.env.OPENCLAUDE_LOG_LEVEL = prev
      applyGatewayLogLevel('env')
    }
  })
})

describe('Wave 3: RuntimeConfigClient core protocol, LKG, jitter, and debounce', () => {
  test('200 OK pull + ETag / since_epoch 304 fast-return with zero JSON parsing', async () => {
    const lkgPath = makeTempLkgPath()
    const payload1 = makePayload('42', {
      revision: 'abcdef0123456789',
      features: { chips: true, taskboard: true, filecardSniff: true },
    })
    const calls: Array<{ url: string; headers: Record<string, string> }> = []
    let bodyTextCallsOn304 = 0

    const fetcher = (async (url: string, init?: { headers?: Record<string, string> }) => {
      calls.push({ url: String(url), headers: { ...(init?.headers ?? {}) } })
      if (calls.length === 1) {
        return {
          statusCode: 200,
          headers: { etag: '"rc-v1-42-abcd1234"', [EXPERIENCE_BUDGET_WIRE.acceptHeader]: EXPERIENCE_BUDGET_WIRE.version },
          body: {
            text: async () => JSON.stringify(payload1),
          },
        }
      }
      return {
        statusCode: 304,
        headers: { etag: '"rc-v1-42-abcd1234"' },
        body: {
          dump: async () => {},
          text: async () => {
            bodyTextCallsOn304++
            return '{ invalid json should never be parsed }'
          },
        },
      }
    }) as unknown as typeof import('undici').request

    const changes: RuntimeConfigWirePayload[] = []
    const client = new RuntimeConfigClient({
      env: {
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://master.internal:18791/',
        OPENCLAUDE_V3_CONTAINER_TOKEN: 'tok-container-123',
      },
      fetcher,
      lkgPath,
    })
    client.onChange(() => {
      throw new Error('fail-open listener crash')
    })
    client.onChange((snap) => changes.push(snap))

    // Initial 200 pull: no since_epoch / If-None-Match yet
    const first = await client.pullOnce()
    assert.equal(first?.config_epoch, '42')
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.url, `http://master.internal:18791${RUNTIME_CONFIG_PATH}`)
    assert.equal(calls[0]!.headers.authorization, 'Bearer tok-container-123')
    assert.equal(calls[0]!.headers['if-none-match'], undefined)
    assert.equal(calls[0]!.headers[EXPERIENCE_BUDGET_WIRE.header], undefined)
    assert.equal(client.getEpoch(), '42')
    assert.equal(client.getEtag(), '"rc-v1-42-abcd1234"')
    assert.equal(client.getServerFeatures().chips, true)
    assert.equal(client.getServerFeatures().filecardSniff, true)
    assert.equal(changes.length, 1)

    // Verify atomic LKG persisted with 0600 permissions
    const st = statSync(lkgPath)
    assert.equal(st.mode & 0o777, 0o600)
    const disk = JSON.parse(readFileSync(lkgPath, 'utf8')) as RuntimeConfigWirePayload
    assert.equal(disk.config_epoch, '42')

    // Second pull sends If-None-Match + since_epoch=42 and gets 304
    const second = await client.pullOnce()
    assert.equal(second?.config_epoch, '42')
    assert.equal(calls.length, 2)
    assert.equal(
      calls[1]!.url,
      `http://master.internal:18791${RUNTIME_CONFIG_PATH}?since_epoch=42`,
    )
    assert.equal(calls[1]!.headers['if-none-match'], '"rc-v1-42-abcd1234"')
    const report = parseExperienceBudgetReport(calls[1]!.headers[EXPERIENCE_BUDGET_WIRE.header])
    assert.ok(report)
    assert.equal(report.epoch, payload1.config_epoch)
    assert.equal(report.revision, payload1.revision)
    assert.equal(report.values.delegate_max_concurrent, 8)
    assert.equal(report.values[EXPERIENCE_DEFAULTS.projectMemoryBytes.id], EXPERIENCE_DEFAULTS.projectMemoryBytes.value)
    await client.pullOnce()
    assert.equal(calls[2]!.headers[EXPERIENCE_BUDGET_WIRE.header], undefined, 'stop sending when the server stops asking')
    assert.equal(bodyTextCallsOn304, 0, '304 must skip JSON body parsing')
    assert.equal(changes.length, 1, '304 must not re-fire onChange')
  })

  test('cold start falls back to 0600 LKG when Master returns 503, and falls back to process.env when no LKG exists', async () => {
    const lkgPath = makeTempLkgPath()
    const lkgPayload = makePayload('17', {
      features: { chips: true, recipeSchedule: true },
      runtime: { OC_UPLOAD_RETENTION_ENABLED: true, OPENCLAUDE_DELEGATE_MAX_CONCURRENT: 9 },
    })
    writeFileSync(lkgPath, JSON.stringify(lkgPayload), { mode: 0o600 })

    const fetcher503 = (async () => ({
      statusCode: 503,
      headers: {},
      body: { dump: async () => {}, text: async () => 'service unavailable' },
    })) as unknown as typeof import('undici').request

    const clientWithLkg = new RuntimeConfigClient({
      env: {
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://master.internal:18791',
        OPENCLAUDE_V3_CONTAINER_TOKEN: 'tok-lkg',
        OC_P5_CHIPS: '0',
      },
      fetcher: fetcher503,
      lkgPath,
      log: () => {},
    })

    const snap = await clientWithLkg.pullOnce()
    assert.equal(snap?.config_epoch, '17')
    assert.equal(clientWithLkg.getServerFeatures().chips, true)
    assert.equal(clientWithLkg.getServerFeatures().recipeSchedule, true)
    assert.equal(clientWithLkg.getRuntimeBoolean('OC_UPLOAD_RETENTION_ENABLED', false), true)
    assert.equal(clientWithLkg.getRuntimeNumber('OPENCLAUDE_DELEGATE_MAX_CONCURRENT', 6), 9)

    // Without LKG and unconfigured (standalone mode): falls back transparently to env
    const missingLkg = makeTempLkgPath()
    const standalone = new RuntimeConfigClient({
      env: {
        // Never borrow the running container's file-based identity for this offline fixture.
        OPENCLAUDE_HOME: dirname(missingLkg),
        OC_P5_CHIPS: '1',
        OC_UPLOAD_RETENTION_ENABLED: '1',
        OPENCLAUDE_DELEGATE_MAX_CONCURRENT: '11',
        OPENCLAUDE_SECONDARY_MODEL: 'claude-sonnet-4',
      },
      lkgPath: missingLkg,
    })
    assert.equal(standalone.configured, false)
    assert.equal(standalone.getServerFeatures().chips, true)
    assert.equal(standalone.getServerFeatures().unfiledSuggest, false)
    assert.equal(standalone.getRuntimeBoolean('OC_UPLOAD_RETENTION_ENABLED', false), true)
    assert.equal(standalone.getRuntimeNumber('OPENCLAUDE_DELEGATE_MAX_CONCURRENT', 6), 11)
    assert.equal(standalone.getRuntimeString('OPENCLAUDE_SECONDARY_MODEL', ''), 'claude-sonnet-4')
  })

  test('rejects incompatible schema_version without clobbering warm memory snapshot', async () => {
    const lkgPath = makeTempLkgPath()
    let call = 0
    const fetcher = (async () => {
      call++
      if (call === 1) {
        return {
          statusCode: 200,
          headers: { etag: '"rc-v1-5-11111111"' },
          body: { text: async () => JSON.stringify(makePayload('5', { features: { chips: true } })) },
        }
      }
      return {
        statusCode: 200,
        headers: { etag: '"rc-v2-6-22222222"' },
        body: {
          text: async () =>
            JSON.stringify({ ...makePayload('6', { features: { chips: false } }), schema_version: 99 }),
        },
      }
    }) as unknown as typeof import('undici').request

    const client = new RuntimeConfigClient({
      env: {
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://master.internal:18791',
        OPENCLAUDE_V3_CONTAINER_TOKEN: 'tok',
      },
      fetcher,
      lkgPath,
      log: () => {},
    })

    await client.pullOnce()
    assert.equal(client.getEpoch(), '5')
    assert.equal(client.getServerFeatures().chips, true)

    await client.pullOnce()
    assert.equal(client.getEpoch(), '5')
    assert.equal(client.getServerFeatures().chips, true)
  })

  test('computeNextPollDelayMs enforces 15,000ms ± 20% jitter (12,000ms..18,000ms)', () => {
    const minClient = new RuntimeConfigClient({ random: () => 0 })
    const midClient = new RuntimeConfigClient({ random: () => 0.5 })
    const maxClient = new RuntimeConfigClient({ random: () => 1 })

    assert.equal(
      minClient.computeNextPollDelayMs(),
      DEFAULT_RUNTIME_CONFIG_POLL_INTERVAL_MS * (1 - DEFAULT_RUNTIME_CONFIG_JITTER_RATIO),
    )
    assert.equal(minClient.computeNextPollDelayMs(), 12_000)
    assert.equal(midClient.computeNextPollDelayMs(), 15_000)
    assert.equal(maxClient.computeNextPollDelayMs(), 18_000)
  })

  test('refreshNow() coalesces rapid bursts into a single debounced Master fetch', async () => {
    const lkgPath = makeTempLkgPath()
    let fetchCount = 0
    const fetcher = (async () => {
      fetchCount++
      return {
        statusCode: 200,
        headers: { etag: `"rc-v1-${fetchCount}-aaaabbbb"` },
        body: {
          text: async () =>
            JSON.stringify(makePayload(String(fetchCount), { features: { chips: true } })),
        },
      }
    }) as unknown as typeof import('undici').request

    const client = new RuntimeConfigClient({
      env: {
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://master.internal:18791',
        OPENCLAUDE_V3_CONTAINER_TOKEN: 'tok-debounce',
      },
      fetcher,
      lkgPath,
      refreshDebounceMs: 40,
    })

    const p1 = client.refreshNow()
    const p2 = client.refreshNow()
    const p3 = client.refreshNow()
    assert.strictEqual(p1, p2)
    assert.strictEqual(p2, p3)
    assert.equal(fetchCount, 0, 'debounce window must hold before firing')

    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    assert.equal(fetchCount, 1, 'all 3 concurrent calls must coalesce into 1 HTTP request')
    assert.equal(r1?.config_epoch, '1')
    assert.equal(r2?.config_epoch, '1')
    assert.equal(r3?.config_epoch, '1')

    // Subsequent call after window executes a second pull
    const r4 = await client.refreshNow()
    assert.equal(fetchCount, 2)
    assert.equal(r4?.config_epoch, '2')
  })
})

describe('Wave 3: /api/features hot reload + ETag 304, /internal/v3/runtime-config-invalidate auth, /healthz', () => {
  test('GET /api/features reflects hot config changes without restart and returns 304 on matching If-None-Match', () => {
    const lkgPath = makeTempLkgPath()
    const client = new RuntimeConfigClient({ env: {}, lkgPath })
    client._applySnapshotForTests(
      makePayload('10', { features: { chips: false, taskboard: true, filecardSniff: false } }),
      '"rc-v1-10-1111aaaa"',
    )

    const io: AppConfigRoutesIo = {
      sendError(res, code, message) {
        res.writeHead(code, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: message }))
      },
      sendJson(res, code, body) {
        res.writeHead(code, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(body))
      },
      deps: {
        config: {
          gateway: { bind: '127.0.0.1', port: 18789 },
          defaults: { model: 'claude-sonnet-4' },
          channels: {},
          provider: 'anthropic',
          auth: { mode: 'none' },
          mcpServers: [],
        },
      } as unknown as AppConfigRoutesIo['deps'],
      getServerFeatures: () => client.getServerFeatures(),
      getRuntimeConfigMeta: () => ({ epoch: client.getEpoch(), etag: client.getEtag() }),
    }

    // 1) Initial GET /api/features -> 200 OK with ETag, epoch, no-store
    const r1 = makeMockReq({ method: 'GET', url: '/api/features' })
    const w1 = makeMockRes()
    assert.equal(dispatchRoutes(APP_CONFIG_ROUTES, io, r1.req, w1.res, r1.url), true)
    assert.equal(w1.out.status, 200)
    assert.equal(w1.out.headers.etag, '"rc-v1-10-1111aaaa"')
    assert.equal(w1.out.headers['x-openclaude-config-epoch'], '10')
    assert.equal(w1.out.headers['cache-control'], 'no-store')
    const body1 = JSON.parse(w1.out.body) as { features: Record<string, boolean>; config_epoch: string }
    assert.equal(body1.features.chips, false)
    assert.equal(body1.features.filecardSniff, false)
    assert.equal(body1.config_epoch, '10')

    // 2) Conditional GET with matching If-None-Match -> 304 Not Modified
    const r2 = makeMockReq({
      method: 'GET',
      url: '/api/features',
      headers: { 'if-none-match': '"rc-v1-10-1111aaaa"' },
    })
    const w2 = makeMockRes()
    assert.equal(dispatchRoutes(APP_CONFIG_ROUTES, io, r2.req, w2.res, r2.url), true)
    assert.equal(w2.out.status, 304)
    assert.equal(w2.out.body, '')
    assert.equal(w2.out.headers.etag, '"rc-v1-10-1111aaaa"')
    assert.equal(w2.out.headers['x-openclaude-config-epoch'], '10')
    assert.equal(w2.out.headers['cache-control'], 'no-store')

    // 3) Hot update without restart -> stale If-None-Match returns 200 with flipped flags
    client._applySnapshotForTests(
      makePayload('11', { features: { chips: true, taskboard: false, filecardSniff: true } }),
      '"rc-v1-11-2222bbbb"',
    )
    const r3 = makeMockReq({
      method: 'GET',
      url: '/api/features',
      headers: { 'if-none-match': '"rc-v1-10-1111aaaa"' },
    })
    const w3 = makeMockRes()
    assert.equal(dispatchRoutes(APP_CONFIG_ROUTES, io, r3.req, w3.res, r3.url), true)
    assert.equal(w3.out.status, 200)
    assert.equal(w3.out.headers.etag, '"rc-v1-11-2222bbbb"')
    assert.equal(w3.out.headers['x-openclaude-config-epoch'], '11')
    const body3 = JSON.parse(w3.out.body) as { features: Record<string, boolean>; config_epoch: string }
    assert.equal(body3.features.chips, true)
    assert.equal(body3.features.taskboard, false)
    assert.equal(body3.features.filecardSniff, true)
    assert.equal(body3.config_epoch, '11')

    // 4) GET /api/config also reflects live features and epoch headers
    const r4 = makeMockReq({ method: 'GET', url: '/api/config' })
    const w4 = makeMockRes()
    assert.equal(dispatchRoutes(APP_CONFIG_ROUTES, io, r4.req, w4.res, r4.url), true)
    assert.equal(w4.out.status, 200)
    assert.equal(w4.out.headers['x-openclaude-config-epoch'], '11')
    assert.equal(w4.out.headers['cache-control'], 'no-store')
    const body4 = JSON.parse(w4.out.body) as { features: Record<string, boolean> }
    assert.equal(body4.features.chips, true)
    assert.equal(body4.features.filecardSniff, true)
  })

  test('POST /internal/v3/runtime-config-invalidate rejects invalid nonce (401) and triggers refreshNow on valid nonce (202)', async () => {
    const savedIp = process.env.OPENCLAUDE_TRUST_BRIDGE_IP
    const savedCid = process.env.OC_CONTAINER_ID
    const savedNonce = process.env.OPENCLAUDE_INBOUND_NONCE

    try {
      process.env.OPENCLAUDE_TRUST_BRIDGE_IP = '172.30.0.1'
      process.env.OC_CONTAINER_ID = '42'
      process.env.OPENCLAUDE_INBOUND_NONCE = VALID_NONCE

      let refreshCalls = 0
      const io = {
        checkInboundBypass(req: IncomingMessage, url: URL) {
          return checkInboundBypass.call({} as ChannelHandlersHost, req, url)
        },
        sendJson(res: ServerResponse, code: number, body: unknown) {
          res.writeHead(code, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(body))
        },
        log: { warn: () => {}, error: () => {}, info: () => {}, debug: () => {} },
        refreshRuntimeConfig: async () => {
          refreshCalls++
          return null
        },
      } as unknown as PlatformRoutesIo

      // Invalid nonce -> 401 and no refresh
      const badReq = makeMockReq({
        method: 'POST',
        url: RUNTIME_CONFIG_INVALIDATE_PATH,
        remoteAddress: '172.30.0.1',
        headers: {
          'x-openclaude-container-id': '42',
          'x-openclaude-inbound-nonce': WRONG_NONCE,
        },
      })
      const badRes = makeMockRes()
      assert.equal(dispatchRoutes(PLATFORM_ROUTES, io, badReq.req, badRes.res, badReq.url), true)
      assert.equal(badRes.out.status, 401)
      assert.equal(refreshCalls, 0)

      // Missing nonce -> 401
      const missingReq = makeMockReq({
        method: 'POST',
        url: RUNTIME_CONFIG_INVALIDATE_PATH,
        remoteAddress: '172.30.0.1',
        headers: { 'x-openclaude-container-id': '42' },
      })
      const missingRes = makeMockRes()
      assert.equal(
        dispatchRoutes(PLATFORM_ROUTES, io, missingReq.req, missingRes.res, missingReq.url),
        true,
      )
      assert.equal(missingRes.out.status, 401)
      assert.equal(refreshCalls, 0)

      // Valid nonce from trusted bridge IP -> 202 and triggers refreshNow
      const goodReq = makeMockReq({
        method: 'POST',
        url: RUNTIME_CONFIG_INVALIDATE_PATH,
        remoteAddress: '172.30.0.1',
        headers: {
          'x-openclaude-container-id': '42',
          'x-openclaude-inbound-nonce': VALID_NONCE,
        },
      })
      const goodRes = makeMockRes()
      assert.equal(
        dispatchRoutes(PLATFORM_ROUTES, io, goodReq.req, goodRes.res, goodReq.url),
        true,
      )
      assert.equal(goodRes.out.status, 202)
      assert.equal(refreshCalls, 1)
    } finally {
      if (savedIp === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_TRUST_BRIDGE_IP')
      else process.env.OPENCLAUDE_TRUST_BRIDGE_IP = savedIp
      if (savedCid === undefined) Reflect.deleteProperty(process.env, 'OC_CONTAINER_ID')
      else process.env.OC_CONTAINER_ID = savedCid
      if (savedNonce === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_INBOUND_NONCE')
      else process.env.OPENCLAUDE_INBOUND_NONCE = savedNonce
    }
  })

  test('GET /healthz advertises runtime-config-v1 capability and runtimeConfig metadata', async () => {
    const io = {
      deps: { commercial: undefined },
      sessions: { getTurnRuntime: () => undefined },
      _dispatchAuthority: { enabled: false },
      _durableTurnDispatchReady: false,
      getRuntimeConfigHealthz: () => ({ version: 1, epoch: '27' }),
    } as unknown as SystemRoutesIo

    const { req, url } = makeMockReq({ method: 'GET', url: '/healthz' })
    const { res, out, done } = makeMockRes()
    assert.equal(dispatchRoutes(SYSTEM_ROUTES, io, req, res, url), true)
    await done
    assert.equal(out.status, 200)
    const body = JSON.parse(out.body) as {
      ok: boolean
      capabilities: string[]
      runtimeConfig: { version: number; epoch: string }
    }
    assert.equal(body.ok, true)
    assert.ok(body.capabilities.includes('runtime-config-v1'))
    assert.deepEqual(body.runtimeConfig, { version: 1, epoch: '27' })
  })
})

describe('Wave 3: Gateway 7 core hot-read points prioritize runtimeConfigClient over process.env', () => {
  test('all 7 hot-read consumers switch dynamically on runtimeConfigClient snapshot update', () => {
    const savedBase = process.env.OPENCLAUDE_V3_MASTER_BASE_URL
    const savedTok = process.env.OPENCLAUDE_V3_CONTAINER_TOKEN
    try {
      process.env.OPENCLAUDE_V3_MASTER_BASE_URL = 'http://master.internal:18791'
      process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'tok-hot'

      runtimeConfigClient._applySnapshotForTests(
        makePayload('100', {
          runtime: {
            OC_REDACT_TOOL_EVENT_PREVIEWS: true,
            OC_TOOL_FAILURE_AUDIT: true,
            OC_UPLOAD_RETENTION_ENABLED: true,
            OPENCLAUDE_DELEGATE_MAX_CONCURRENT: 10,
            OPENCLAUDE_DELEGATE_REVIEW_RESERVED_SLOTS: 3,
            OPENCLAUDE_DELEGATE_MAX_PER_PARENT: 5,
            OPENCLAUDE_DELEGATE_QUEUE_WAIT_MS: 33_000,
            OPENCLAUDE_ACTION_POLICY: false,
            OC_PROJECT_CONTEXT: true,
            OC_SKILL_SHADOW_SAMPLE_RATE: 0.4,
            OPENCLAUDE_LOG_LEVEL: 'warn',
          },
        }),
      )

      // 1. eventPersist (OC_REDACT_TOOL_EVENT_PREVIEWS)
      const serialized = JSON.parse(
        serializeEventForPersistence({
          id: 't1',
          type: 'tool.called',
          schemaVersion: 1,
          timestamp: 1,
          agentId: 'main',
          sessionKey: 's1',
          turnIndex: 1,
          toolName: 'Bash',
          durationMs: 1,
          isError: false,
          inputPreview: 'secret',
          outputPreview: 'secret-out',
        } as ToolCalledEvent),
      ) as Record<string, unknown>
      assert.equal('inputPreview' in serialized, false)
      assert.equal('outputPreview' in serialized, false)

      // 2. v3ToolFailureReporter (OC_TOOL_FAILURE_AUDIT)
      assert.equal(isToolFailureAuditEnabled(), true)

      // 3. uploadRetention (OC_UPLOAD_RETENTION_ENABLED)
      assert.equal(isUploadRetentionEnabled(), true)

      // 4. delegateCapacity + delegateCapacityRuntime
      assert.equal(getDelegateMaxConcurrent(), 10)
      assert.equal(getDelegateReviewReservedSlots(), 3)
      assert.equal(getDelegateMaxPerParent(), 5)
      assert.equal(parseDelegateQueueWaitMs(), 33_000)

      // 5. actionPolicyEngine (OPENCLAUDE_ACTION_POLICY)
      assert.equal(isActionPolicyEnabled(), false)

      // 6. projectContextRuntime (OC_PROJECT_CONTEXT)
      assert.equal(isProjectContextRuntimeEnabled(), true)

      // 7. skillShadowReporter (OC_SKILL_SHADOW_SAMPLE_RATE)
      assert.equal(readSkillShadowConfig()?.sampleRate, 0.4)

      // 8. logger.ts OPENCLAUDE_LOG_LEVEL hot sync
      assert.equal(gatewayLogLevel.get(), 'warn')

      // Flip values dynamically via a newer snapshot
      runtimeConfigClient._applySnapshotForTests(
        makePayload('101', {
          runtime: {
            OC_REDACT_TOOL_EVENT_PREVIEWS: false,
            OC_TOOL_FAILURE_AUDIT: false,
            OC_UPLOAD_RETENTION_ENABLED: false,
            OPENCLAUDE_DELEGATE_MAX_CONCURRENT: 4,
            OPENCLAUDE_ACTION_POLICY: true,
            OC_PROJECT_CONTEXT: false,
            OC_SKILL_SHADOW_SAMPLE_RATE: 0,
            OPENCLAUDE_LOG_LEVEL: 'info',
          },
        }),
      )
      assert.equal(isToolFailureAuditEnabled(), false)
      assert.equal(isUploadRetentionEnabled(), false)
      assert.equal(getDelegateMaxConcurrent(), 4)
      assert.equal(isActionPolicyEnabled(), true)
      assert.equal(isProjectContextRuntimeEnabled(), false)
      assert.equal(readSkillShadowConfig(), null)
      assert.equal(gatewayLogLevel.get(), 'info')
    } finally {
      if (savedBase === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL')
      else process.env.OPENCLAUDE_V3_MASTER_BASE_URL = savedBase
      if (savedTok === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_CONTAINER_TOKEN')
      else process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = savedTok
    }
  })
})

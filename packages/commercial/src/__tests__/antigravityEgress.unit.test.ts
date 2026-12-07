/**
 * OCV5-1117 — Antigravity optional egress proxy resolution, cache isolation,
 * fail-closed propagation across OAuth / Quota / Relay / Admin endpoints,
 * and 0362/0363 migration safety checks.
 *
 * Run: npx tsx --test packages/commercial/src/__tests__/antigravityEgress.unit.test.ts
 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Dispatcher } from 'undici'

import {
  AntigravityEgressError,
  resolveAntigravityAccountEgressDispatcher,
} from '../account-pool/antigravityEgress.js'
import {
  _resetAntigravityLimitedCacheForTests,
  getFreshAntigravityAccessToken,
  mintAntigravityLimitedToken,
  refreshAntigravityToken,
} from '../account-pool/antigravityOAuth.js'
import {
  _resetAntigravityQuotaCacheForTest,
  antigravityAccountQuota,
} from '../account-pool/antigravityQuota.js'
import {
  _clearEgressDispatcherCacheForTest,
  _egressDispatcherCacheSizeForTest,
  directEgressDispatcher,
  getDispatcherForAccount,
} from '../account-pool/egressDispatcher.js'
import { hashSecret } from '../auth/containerIdentity.js'
import {
  _resetAntigravityRelayRoutesForTests,
  mintAntigravityRelayRoute,
} from '../billing/antigravityRouteContext.js'
import { encrypt } from '../crypto/aead.js'
import { parseOrderDependency } from '../db/migrationOrder.js'
import {
  ANTIGRAVITY_ACCOUNTS_PATH,
  handleAdminAntigravityAccountPatch,
  handleAdminAntigravityAccountsList,
} from '../http/admin/antigravityAccounts.js'
import {
  ANTIGRAVITY_RELAY_PREFIX,
  _antigravityInflightForTests,
  makeAntigravityRelayHandler,
} from '../http/internalAntigravityRelay.js'
import { HttpError } from '../http/util.js'

const KEY = Buffer.alloc(32, 0x33)
const PROXY_DISPATCHER = { kind: 'proxy-dispatcher' } as unknown as Dispatcher
const OVERRIDE_DISPATCHER = { kind: 'override-dispatcher' } as unknown as Dispatcher
const DIRECT_DISPATCHER = { kind: 'direct-dispatcher' } as unknown as Dispatcher

function encryptedProxy(url: string) {
  const enc = encrypt(url, Buffer.from(KEY))
  return { proxy_url_enc: enc.ciphertext, proxy_url_nonce: enc.nonce }
}

afterEach(() => {
  _clearEgressDispatcherCacheForTest()
  _resetAntigravityLimitedCacheForTests()
  _resetAntigravityQuotaCacheForTest()
  _resetAntigravityRelayRoutesForTests()
})

describe('resolveAntigravityAccountEgressDispatcher', () => {
  test('returns directEgressDispatcher when egress_proxy_id IS NULL (zero IP jump for legacy accounts)', async () => {
    let factoryCalled = false
    const result = await resolveAntigravityAccountEgressDispatcher(7n, {
      keyFn: () => Buffer.from(KEY),
      directDispatcher: () => DIRECT_DISPATCHER,
      dispatcherFactory: async () => {
        factoryCalled = true
        return PROXY_DISPATCHER
      },
      queryFn: async (_sql, params) => {
        assert.deepEqual(params, ['7'])
        return {
          rows: [
            {
              id: '7',
              status: 'active',
              disabled_by: null,
              egress_proxy_id: null,
              persona_timezone: null,
              proxy_status: null,
              proxy_region: null,
              proxy_url_enc: null,
              proxy_url_nonce: null,
            },
          ],
        } as never
      },
    })

    assert.equal(factoryCalled, false)
    assert.equal(result.accountId, 7n)
    assert.equal(result.proxyId, null)
    assert.equal(result.proxyRegion, null)
    assert.equal(result.personaTimezone, null)
    assert.equal(result.acceptLanguage, 'en-US,en;q=0.9')
    assert.strictEqual(result.dispatcher, DIRECT_DISPATCHER)
  })

  test('respects explicit persona_timezone on unbound account and derives matching acceptLanguage', async () => {
    const result = await resolveAntigravityAccountEgressDispatcher('12', {
      queryFn: async () =>
        ({
          rows: [
            {
              id: '12',
              status: 'active',
              disabled_by: null,
              egress_proxy_id: null,
              persona_timezone: 'Asia/Tokyo',
            },
          ],
        }) as never,
    })

    assert.equal(result.accountId, 12n)
    assert.equal(result.proxyId, null)
    assert.equal(result.personaTimezone, 'Asia/Tokyo')
    assert.equal(result.acceptLanguage, 'ja-JP,ja;q=0.9,en;q=0.8')
    assert.strictEqual(result.dispatcher, directEgressDispatcher())
  })

  test('resolves active bound proxy with cache key ag:<id> so gemini_oauth_accounts never collides with claude_accounts', async () => {
    const calls: Array<{ accountId: string; proxyUrl: string; target: unknown }> = []
    const result = await resolveAntigravityAccountEgressDispatcher(7n, {
      keyFn: () => Buffer.from(KEY),
      queryFn: async () =>
        ({
          rows: [
            {
              id: '7',
              status: 'active',
              disabled_by: null,
              egress_proxy_id: '9',
              persona_timezone: null,
              proxy_status: 'active',
              proxy_region: 'JP',
              ...encryptedProxy('http://ag:secret@jp-exit.example:8443'),
            },
          ],
        }) as never,
      dispatcherFactory: async (accountId, proxyUrl, target) => {
        calls.push({ accountId: String(accountId), proxyUrl: String(proxyUrl), target })
        return PROXY_DISPATCHER
      },
    })

    assert.equal(result.accountId, 7n)
    assert.equal(result.proxyId, 9n)
    assert.equal(result.proxyRegion, 'JP')
    assert.equal(result.personaTimezone, 'Asia/Tokyo')
    assert.equal(result.acceptLanguage, 'ja-JP,ja;q=0.9,en;q=0.8')
    assert.strictEqual(result.dispatcher, PROXY_DISPATCHER)
    assert.deepEqual(calls, [
      {
        accountId: 'ag:7',
        proxyUrl: 'http://ag:secret@jp-exit.example:8443',
        target: null,
      },
    ])
  })

  test('real getDispatcherForAccount cache isolates ag:7 from claude_accounts id 7', async () => {
    const claudeDisp = await getDispatcherForAccount(7n, 'http://claude-exit.example:8080', null)
    assert.ok(claudeDisp)

    const agResolved = await resolveAntigravityAccountEgressDispatcher(7n, {
      keyFn: () => Buffer.from(KEY),
      queryFn: async () =>
        ({
          rows: [
            {
              id: '7',
              status: 'cooldown',
              disabled_by: null,
              egress_proxy_id: '15',
              persona_timezone: 'America/Los_Angeles',
              proxy_status: 'active',
              proxy_region: 'US',
              ...encryptedProxy('http://ag-exit.example:8080'),
            },
          ],
        }) as never,
    })

    assert.equal(_egressDispatcherCacheSizeForTest(), 2)
    assert.notStrictEqual(agResolved.dispatcher, claudeDisp)
    assert.notStrictEqual(agResolved.dispatcher, directEgressDispatcher())
    assert.equal(agResolved.personaTimezone, 'America/Los_Angeles')
    assert.equal(agResolved.acceptLanguage, 'en-US,en;q=0.9')
  })

  test('strictly fails closed on missing/disabled account or inactive/corrupt/unavailable proxy (NEVER falls back to direct)', async () => {
    const expectCode = async (promise: Promise<unknown>, code: string) => {
      await assert.rejects(
        promise,
        (err) => err instanceof AntigravityEgressError && err.code === code,
      )
    }

    await expectCode(
      resolveAntigravityAccountEgressDispatcher(99n, {
        queryFn: async () => ({ rows: [] }) as never,
      }),
      'account_not_found',
    )

    await expectCode(
      resolveAntigravityAccountEgressDispatcher(7n, {
        queryFn: async () =>
          ({
            rows: [{ id: '7', status: 'disabled', disabled_by: 'admin', egress_proxy_id: null }],
          }) as never,
      }),
      'account_not_active',
    )

    await expectCode(
      resolveAntigravityAccountEgressDispatcher(7n, {
        keyFn: () => Buffer.from(KEY),
        queryFn: async () =>
          ({
            rows: [
              {
                id: '7',
                status: 'active',
                disabled_by: null,
                egress_proxy_id: '9',
                proxy_status: 'disabled',
                ...encryptedProxy('http://ag-exit.example:8080'),
              },
            ],
          }) as never,
      }),
      'proxy_inactive',
    )

    await expectCode(
      resolveAntigravityAccountEgressDispatcher(7n, {
        keyFn: () => Buffer.alloc(32, 0x99), // wrong key
        queryFn: async () =>
          ({
            rows: [
              {
                id: '7',
                status: 'active',
                disabled_by: null,
                egress_proxy_id: '9',
                proxy_status: 'active',
                ...encryptedProxy('http://ag-exit.example:8080'),
              },
            ],
          }) as never,
      }),
      'proxy_decrypt_failed',
    )

    await expectCode(
      resolveAntigravityAccountEgressDispatcher(7n, {
        keyFn: () => Buffer.from(KEY),
        queryFn: async () =>
          ({
            rows: [
              {
                id: '7',
                status: 'active',
                disabled_by: null,
                egress_proxy_id: '9',
                proxy_status: 'active',
                ...encryptedProxy('http://ag-exit.example:8080'),
              },
            ],
          }) as never,
        dispatcherFactory: async () => undefined,
      }),
      'dispatcher_unavailable',
    )
  })
})

describe('Antigravity OAuth, Quota, Relay, and Admin egress integration', () => {
  test('getFreshAntigravityAccessToken, mintAntigravityLimitedToken, and refreshAntigravityToken route via resolved egress and respect dispatcher override', async () => {
    const refreshEnc = encrypt('rt-secret', Buffer.from(KEY))
    const seenDispatchers: unknown[] = []
    const mockRequest = (async (_url: unknown, opts: { dispatcher?: unknown }) => {
      seenDispatchers.push(opts.dispatcher)
      return {
        statusCode: 200,
        body: {
          async text() {
            return JSON.stringify({ access_token: 'ya29.fresh', expires_in: 3600 })
          },
        },
      }
    }) as never

    const fakePool = {
      async connect() {
        return {
          async query(sql: string) {
            if (sql.includes('LEFT JOIN egress_proxies')) {
              return {
                rows: [
                  {
                    id: '7',
                    status: 'active',
                    disabled_by: null,
                    egress_proxy_id: '9',
                    proxy_status: 'active',
                    proxy_region: 'SG',
                    ...encryptedProxy('http://sg-proxy.example:8080'),
                  },
                ],
              }
            }
            if (sql.includes('SELECT refresh_token_enc')) {
              return {
                rows: [
                  {
                    refresh_token_enc: refreshEnc.ciphertext,
                    refresh_token_nonce: refreshEnc.nonce,
                    access_token_enc: null,
                    access_token_nonce: null,
                    access_expires_at: null,
                  },
                ],
              }
            }
            return { rows: [] }
          },
          release() {},
        }
      },
      async query(sql: string) {
        if (sql.includes('LEFT JOIN egress_proxies')) {
          return {
            rows: [
              {
                id: '7',
                status: 'active',
                disabled_by: null,
                egress_proxy_id: '9',
                proxy_status: 'active',
                proxy_region: 'SG',
                ...encryptedProxy('http://sg-proxy.example:8080'),
              },
            ],
          }
        }
        return {
          rows: [
            {
              refresh_token_enc: refreshEnc.ciphertext,
              refresh_token_nonce: refreshEnc.nonce,
              access_token_enc: null,
              access_token_nonce: null,
              access_expires_at: null,
            },
          ],
        }
      },
    }

    const tok = await getFreshAntigravityAccessToken(7n, {
      clientSecret: 'secret',
      pool: fakePool as never,
      keyFn: () => Buffer.from(KEY),
      resolveDispatcher: async () => ({ dispatcher: PROXY_DISPATCHER }),
      requestFn: mockRequest,
    })
    assert.equal(tok.toString('utf8'), 'ya29.fresh')
    tok.fill(0)

    await mintAntigravityLimitedToken(7n, {
      clientSecret: 'secret',
      pool: fakePool as never,
      keyFn: () => Buffer.from(KEY),
      resolveDispatcher: async () => ({ dispatcher: PROXY_DISPATCHER }),
      requestFn: mockRequest,
    })

    await refreshAntigravityToken(7n, 'rt-secret', {
      clientSecret: 'secret',
      dispatcher: OVERRIDE_DISPATCHER,
      resolveDispatcher: async () => {
        throw new Error('must not resolve when explicit dispatcher override is set')
      },
      requestFn: mockRequest,
    })

    assert.deepEqual(seenDispatchers, [PROXY_DISPATCHER, PROXY_DISPATCHER, OVERRIDE_DISPATCHER])

    // Fail-closed without retrying when bound proxy is inactive
    let attempts = 0
    await assert.rejects(
      refreshAntigravityToken(7n, 'rt-secret', {
        clientSecret: 'secret',
        maxAttempts: 3,
        resolveDispatcher: async () => {
          throw new AntigravityEgressError('proxy_inactive', 'proxy disabled', {
            accountId: '7',
            proxyId: '9',
          })
        },
        requestFn: (async () => {
          attempts += 1
          throw new Error('unreachable')
        }) as never,
      }),
      (err) => err instanceof AntigravityEgressError && err.code === 'proxy_inactive',
    )
    assert.equal(attempts, 0)
  })

  test('antigravityAccountQuota routes loadCodeAssist, fetchAvailableModels, and retrieveUserQuotaSummary via account egress and fails closed', async () => {
    const calls: Array<{ url: string; dispatcher: unknown }> = []
    const quota = await antigravityAccountQuota('7', {
      clientSecret: () => 'secret',
      freshToken: async () => Buffer.from('ya29.quota'),
      saveMetadata: async () => {},
      resolveDispatcher: async (id) => {
        assert.equal(BigInt(id), 7n)
        return { dispatcher: PROXY_DISPATCHER }
      },
      requestFn: (async (url: unknown, opts: { dispatcher?: unknown }) => {
        const u = String(url)
        calls.push({ url: u, dispatcher: opts.dispatcher })
        const bodyObj = u.endsWith('loadCodeAssist')
          ? { cloudaicompanionProject: 'proj-7', paidTier: { id: 'g1-pro-tier' } }
          : u.endsWith('fetchAvailableModels')
            ? { models: {} }
            : {
                groups: [
                  {
                    displayName: 'Gemini Models',
                    buckets: [{ window: '5h', remainingFraction: 0.8 }],
                  },
                ],
              }
        return {
          statusCode: 200,
          body: {
            async text() {
              return JSON.stringify(bodyObj)
            },
          },
        }
      }) as never,
    })

    assert.equal(quota.windows.length, 1)
    assert.equal(calls.length, 3)
    assert.ok(calls.every((c) => c.dispatcher === PROXY_DISPATCHER))

    // Fail-closed when proxy is inactive: zero upstream HTTP calls
    let leakedCalls = 0
    const failed = await antigravityAccountQuota('8', {
      clientSecret: () => 'secret',
      freshToken: async () => Buffer.from('ya29.quota'),
      saveMetadata: async () => {},
      resolveDispatcher: async () => {
        throw new AntigravityEgressError('proxy_inactive', 'proxy inactive', {
          accountId: '8',
          proxyId: '4',
        })
      },
      requestFn: (async () => {
        leakedCalls += 1
        throw new Error('must not call upstream when proxy inactive')
      }) as never,
    })
    assert.equal(leakedCalls, 0)
    assert.deepEqual(failed.windows, [])
    assert.match(failed.note ?? '', /proxy_inactive/)
  })

  test('internalAntigravityRelay routes via resolved egress and returns 503 fail-closed on AntigravityEgressError', async () => {
    const secret = 'c'.repeat(64)
    const containerToken = `oc-v3.11.${secret}`
    const ctx = { hostUuid: 'host-ag', boundIp: '172.30.0.15' }
    const route = await mintAntigravityRelayRoute({
      containerId: 11,
      userId: 42,
      requestId: 'a'.repeat(32),
      modelId: 'antigravity-gemini-3.8-flash',
      accountId: 7n,
      budgetCredits: 1000n,
      relayPort: 18789,
    })

    let mode: 'ok' | 'proxy_inactive' = 'ok'
    const upstreamDispatchers: unknown[] = []
    let upstreamCalls = 0

    const handler = makeAntigravityRelayHandler({
      identityRepo: {
        async findActiveByHostAndBoundIp() {
          return {
            id: 11,
            user_id: 42,
            bound_ip: ctx.boundIp,
            host_uuid: ctx.hostUuid,
            secret_hash: hashSecret(secret),
          }
        },
      },
      clientSecret: 'GOCSPX-test',
      freshToken: async () => Buffer.from('ya29.relay-tok', 'utf8'),
      reportOutcome: async () => {},
      recordUsage: async () => {},
      meteredCost: async () => 0n,
      estimateCost: () => 10n,
      resolveDispatcher: async (id) => {
        assert.equal(id, 7n)
        if (mode === 'proxy_inactive') {
          throw new AntigravityEgressError('proxy_inactive', 'proxy 9 disabled', {
            accountId: '7',
            proxyId: '9',
          })
        }
        return { dispatcher: PROXY_DISPATCHER }
      },
      requestFn: (async (_url: unknown, opts: { dispatcher?: unknown }) => {
        upstreamCalls += 1
        upstreamDispatchers.push(opts.dispatcher)
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: Readable.from([Buffer.from('{"ok":true}')]),
        }
      }) as never,
    })

    const server = createServer((req, res) => {
      void handler(req, res, ctx)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    try {
      const okRes = await fetch(
        `http://127.0.0.1:${port}${ANTIGRAVITY_RELAY_PREFIX}/route/${route.token}/v1internal:loadCodeAssist`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${containerToken}`,
            'content-type': 'application/json',
          },
          body: '{}',
        },
      )
      assert.equal(okRes.status, 200)
      assert.equal(upstreamCalls, 1)
      assert.deepEqual(upstreamDispatchers, [PROXY_DISPATCHER])

      mode = 'proxy_inactive'
      const failRes = await fetch(
        `http://127.0.0.1:${port}${ANTIGRAVITY_RELAY_PREFIX}/route/${route.token}/v1internal:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${containerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ model: 'gemini-3.8-flash-high', request: { contents: [] } }),
        },
      )
      assert.equal(failRes.status, 503)
      const errJson = (await failRes.json()) as { error: { code: string } }
      assert.equal(errJson.error.code, 'ANTIGRAVITY_EGRESS_UNAVAILABLE')
      assert.equal(upstreamCalls, 1, 'must never forward upstream when proxy fails closed')
      assert.equal(
        _antigravityInflightForTests().get(route.token)?.count ?? 0,
        0,
        'inflight released',
      )
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test('admin GET exposes egress_proxy_id/persona_timezone and PATCH validates active proxy & IANA timezone', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const fakePool = {
      async query(sql: string, params: unknown[] = []) {
        queries.push({ sql, params })
        if (sql.includes('FROM gemini_oauth_accounts a')) {
          return {
            rows: [
              {
                id: '3',
                label: 'ag-jp-1',
                email: 'ag1@example.com',
                status: 'active',
                egress_proxy_id: '11',
                egress_proxy_label: 'jp-residential-1',
                egress_proxy_region: 'JP',
                persona_timezone: 'Asia/Tokyo',
              },
            ],
          }
        }
        if (sql.includes('FROM egress_proxies WHERE id = $1')) {
          const pid = params[0]
          if (pid === '11') return { rows: [{ id: '11', status: 'active' }] }
          if (pid === '12') return { rows: [{ id: '12', status: 'disabled' }] }
          return { rows: [] }
        }
        if (sql.includes('UPDATE gemini_oauth_accounts')) {
          return {
            rowCount: 1,
            rows: [
              {
                id: String(params[0]),
                status: 'active',
                egress_proxy_id: params[1] === null ? null : '11',
                persona_timezone: 'Asia/Tokyo',
              },
            ],
          }
        }
        return { rows: [] }
      },
    }

    const captureRes = () => {
      let status = 200
      let payload = ''
      const res = {
        get statusCode() {
          return status
        },
        set statusCode(v: number) {
          status = v
        },
        setHeader() {},
        end(body?: string) {
          payload = body ?? ''
        },
      }
      return { res: res as never, read: () => ({ status, json: JSON.parse(payload) }) }
    }

    const listCap = captureRes()
    await handleAdminAntigravityAccountsList(
      { headers: {} } as never,
      listCap.res,
      { requestId: 'r1', clientIp: '127.0.0.1', userAgent: 'test' } as never,
      { jwtSecret: 's' } as never,
      { pool: fakePool as never, verifyAdmin: async () => ({ id: 1n }) },
    )
    const listed = listCap.read()
    assert.equal(listed.status, 200)
    assert.equal(listed.json.accounts[0].egress_proxy_id, '11')
    assert.equal(listed.json.accounts[0].persona_timezone, 'Asia/Tokyo')

    const makePatchReq = (id: string, body: unknown) =>
      Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
        method: 'PATCH',
        url: `${ANTIGRAVITY_ACCOUNTS_PATH}/${id}`,
        headers: { 'content-type': 'application/json' },
      }) as never

    // Valid active proxy + valid timezone
    const patchOk = captureRes()
    await handleAdminAntigravityAccountPatch(
      makePatchReq('3', { egress_proxy_id: 11, persona_timezone: 'Asia/Tokyo' }),
      patchOk.res,
      { requestId: 'r2', clientIp: '127.0.0.1', userAgent: 'test' } as never,
      { jwtSecret: 's' } as never,
      {
        pool: fakePool as never,
        verifyAdmin: async () => ({ id: 1n }),
        auditFn: async () => {},
      },
    )
    assert.equal(patchOk.read().status, 200)

    // Inactive proxy rejected with 400
    await assert.rejects(
      handleAdminAntigravityAccountPatch(
        makePatchReq('3', { egress_proxy_id: '12' }),
        captureRes().res,
        { requestId: 'r3', clientIp: '127.0.0.1', userAgent: 'test' } as never,
        { jwtSecret: 's' } as never,
        { pool: fakePool as never, verifyAdmin: async () => ({ id: 1n }), auditFn: async () => {} },
      ),
      (err) => err instanceof HttpError && err.status === 400 && /not active/.test(err.message),
    )

    // Missing proxy rejected with 400
    await assert.rejects(
      handleAdminAntigravityAccountPatch(
        makePatchReq('3', { egress_proxy_id: '999' }),
        captureRes().res,
        { requestId: 'r4', clientIp: '127.0.0.1', userAgent: 'test' } as never,
        { jwtSecret: 's' } as never,
        { pool: fakePool as never, verifyAdmin: async () => ({ id: 1n }), auditFn: async () => {} },
      ),
      (err) => err instanceof HttpError && err.status === 400 && /not found/.test(err.message),
    )

    // Invalid IANA timezone rejected with 400
    await assert.rejects(
      handleAdminAntigravityAccountPatch(
        makePatchReq('3', { persona_timezone: 'Mars/Olympus_Mons' }),
        captureRes().res,
        { requestId: 'r5', clientIp: '127.0.0.1', userAgent: 'test' } as never,
        { jwtSecret: 's' } as never,
        { pool: fakePool as never, verifyAdmin: async () => ({ id: 1n }), auditFn: async () => {} },
      ),
      (err) => err instanceof HttpError && err.status === 400 && /IANA timezone/.test(err.message),
    )

    // Clearing egress_proxy_id: null evicts cached ag:<id> dispatcher
    await getDispatcherForAccount('ag:3', 'http://ag-exit.example:8080', null)
    assert.equal(_egressDispatcherCacheSizeForTest(), 1)
    const clearCap = captureRes()
    await handleAdminAntigravityAccountPatch(
      makePatchReq('3', { egress_proxy_id: null, persona_timezone: null }),
      clearCap.res,
      { requestId: 'r6', clientIp: '127.0.0.1', userAgent: 'test' } as never,
      { jwtSecret: 's' } as never,
      { pool: fakePool as never, verifyAdmin: async () => ({ id: 1n }), auditFn: async () => {} },
    )
    assert.equal(clearCap.read().status, 200)
    assert.equal(_egressDispatcherCacheSizeForTest(), 0)
  })
})

describe('migrations 0362-0365 zero-downtime static verification', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const migDir = path.resolve(here, '../db/migrations')
  const rbDir = path.resolve(here, '../db/rollbacks')
  const resolveVersion = (legacy: string, commercialSuffix: string): string => {
    if (existsSync(path.join(migDir, `${legacy}.sql`))) return legacy
    const matched = readdirSync(migDir)
      .filter((f) => f.endsWith(`_${commercialSuffix}.sql`) && /^20\d{12}_/.test(f))
      .sort()
      .at(-1)
    assert.ok(matched, `missing migration ${legacy}.sql or 20*_${commercialSuffix}.sql`)
    return matched.slice(0, -'.sql'.length)
  }
  const ver0361 = resolveVersion('0361_selfhost_minimax_m4_catalog', 'commercial_minimax_m4_catalog')
  const ver0362 = resolveVersion(
    '0362_developer_api_and_antigravity_egress',
    'developer_api_and_antigravity_egress',
  )
  const ver0363 = resolveVersion('0363_developer_api_indexes', 'developer_api_indexes')
  const ver0364 = resolveVersion(
    '0364_gemini_oauth_egress_fk_not_valid',
    'gemini_oauth_egress_fk_not_valid',
  )
  const ver0365 = resolveVersion(
    '0365_gemini_oauth_egress_fk_validate',
    'gemini_oauth_egress_fk_validate',
  )
  const mig0362 = path.join(migDir, `${ver0362}.sql`)
  const mig0363 = path.join(migDir, `${ver0363}.sql`)
  const mig0364 = path.join(migDir, `${ver0364}.sql`)
  const mig0365 = path.join(migDir, `${ver0365}.sql`)
  const rb0362 = path.join(rbDir, `${ver0362}.sql`)
  const rb0363 = path.join(rbDir, `${ver0363}.sql`)
  const rb0364 = path.join(rbDir, `${ver0364}.sql`)
  const rb0365 = path.join(rbDir, `${ver0365}.sql`)

  test('0362-0365 separate ADD COLUMN, CONCURRENTLY indexes, NOT VALID FK, and VALIDATE CONSTRAINT across transactions', () => {
    const sql0362 = readFileSync(mig0362, 'utf8')
    const sql0363 = readFileSync(mig0363, 'utf8')
    const sql0364 = readFileSync(mig0364, 'utf8')
    const sql0365 = readFileSync(mig0365, 'utf8')
    const rollback0362 = readFileSync(rb0362, 'utf8')
    const rollback0363 = readFileSync(rb0363, 'utf8')
    const rollback0364 = readFileSync(rb0364, 'utf8')
    const rollback0365 = readFileSync(rb0365, 'utf8')

    assert.deepEqual(parseOrderDependency(sql0362).dependsOn, [ver0361])
    assert.deepEqual(parseOrderDependency(sql0363).dependsOn, [ver0362])
    assert.deepEqual(parseOrderDependency(sql0364).dependsOn, [ver0363])
    assert.deepEqual(parseOrderDependency(sql0365).dependsOn, [ver0364])

    const stripComments = (sql: string) =>
      sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '')
    const code0362 = stripComments(sql0362)
    const code0363 = stripComments(sql0363)
    const code0364 = stripComments(sql0364)
    const code0365 = stripComments(sql0365)

    // 0362 must stay pure metadata-only nullable ADD COLUMN (no constraint validation under ACCESS EXCLUSIVE locks)
    assert.match(code0362, /SET LOCAL lock_timeout = '5s'/i)
    assert.doesNotMatch(code0362, /VALIDATE CONSTRAINT/i)
    assert.doesNotMatch(code0362, /ADD CONSTRAINT/i)

    // 0363 builds partial non-unique btree indexes online outside a transaction and verifies exact
    // schema/table, access method, key columns/order/direction, default opclass/collation, and
    // partial predicates in both preflight and postflight (kept < 8 KiB so DDL audit never truncates)
    assert.ok(Buffer.byteLength(sql0363, 'utf8') < 8192)
    assert.equal(sql0363.split('\n')[0]?.trim(), '-- no-transaction')
    assert.match(
      code0363,
      /CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_gemini_oauth_accounts_egress_proxy/i,
    )
    assert.match(
      code0363,
      /CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_api_key_message_audit_protocol/i,
    )
    const firstCreate0363 = code0363.search(/CREATE INDEX CONCURRENTLY/i)
    const lastCreate0363 = code0363.lastIndexOf('CREATE INDEX CONCURRENTLY')
    const pre0363 = code0363.slice(0, firstCreate0363)
    const post0363 = code0363.slice(lastCreate0363)
    for (const part of [pre0363, post0363]) {
      assert.match(part, /c\.relnamespace = t\.relnamespace/i)
      assert.match(part, /am\.amname = 'btree'/i)
      assert.match(part, /NOT i\.indisunique/i)
      assert.match(part, /i\.indexprs IS NULL/i)
      assert.match(part, /ARRAY\['egress_proxy_id'\]::text\[\]/i)
      assert.match(part, /ARRAY\['user_id', 'protocol', 'created_at'\]::text\[\]/i)
      assert.match(part, /ARRAY\[0\]::int2\[\]/i)
      assert.match(part, /ARRAY\[0, 0, 3\]::int2\[\]/i)
      assert.match(part, /'\(egress_proxy_id IS NOT NULL\)'/i)
      assert.match(part, /'\(protocol IS NOT NULL\)'/i)
      assert.match(part, /pg_get_expr\(i\.indpred, i\.indrelid\) = req\.pred/i)
      assert.match(part, /oc\.opcdefault/i)
      assert.match(part, /u\.coll = a\.attcollation/i)
    }

    // All four migrations must be registered in deploy/v5/release-metadata.json requiredMigrations
    const metadataPath = path.resolve(here, '../../../../deploy/v5/release-metadata.json')
    const metadata = JSON.parse(readFileSync(metadataPath, 'utf8')) as {
      requiredMigrations: string[]
    }
    for (const name of [ver0362, ver0363, ver0364, ver0365]) {
      assert.ok(
        metadata.requiredMigrations.includes(name),
        `release-metadata.json requiredMigrations must include ${name}`,
      )
    }

    // 0364 adds the FK NOT VALID in its own short transaction (no table scan, no VALIDATE)
    // and fails loud if a same-name constraint exists with any mismatched definition
    assert.match(code0364, /SET LOCAL lock_timeout = '5s'/i)
    assert.match(code0364, /ADD CONSTRAINT gemini_oauth_accounts_egress_proxy_id_fkey/i)
    assert.match(code0364, /ON DELETE SET NULL NOT VALID/i)
    assert.doesNotMatch(code0364, /VALIDATE CONSTRAINT/i)
    assert.match(code0364, /existing\.contype IS DISTINCT FROM 'f'/i)
    assert.match(code0364, /existing\.confrelid IS DISTINCT FROM 'egress_proxies'::regclass/i)
    assert.match(
      code0364,
      /existing\.local_cols IS DISTINCT FROM ARRAY\['egress_proxy_id'\]::text\[\]/i,
    )
    assert.match(code0364, /existing\.ref_cols IS DISTINCT FROM ARRAY\['id'\]::text\[\]/i)
    assert.match(code0364, /existing\.confdeltype IS DISTINCT FROM 'n'/i)
    assert.match(code0364, /RAISE EXCEPTION '0364 fail-loud:/i)

    // 0365 verifies exact FK definition before AND after VALIDATE CONSTRAINT in its own transaction
    assert.match(code0365, /SET LOCAL lock_timeout = '5s'/i)
    assert.match(code0365, /VALIDATE CONSTRAINT gemini_oauth_accounts_egress_proxy_id_fkey/i)
    assert.doesNotMatch(code0365, /ADD COLUMN/i)
    const validatePos = code0365.search(/VALIDATE CONSTRAINT/i)
    const pre0365 = code0365.slice(0, validatePos)
    const post0365 = code0365.slice(validatePos)
    assert.match(pre0365, /existing\.confdeltype IS DISTINCT FROM 'n'/i)
    assert.match(pre0365, /RAISE EXCEPTION '0365 fail-loud: refusing to validate/i)
    assert.match(post0365, /existing\.convalidated IS DISTINCT FROM TRUE/i)
    assert.match(post0365, /existing\.confdeltype IS DISTINCT FROM 'n'/i)
    assert.match(post0365, /RAISE EXCEPTION '0365 fail-loud: post-validate check failed/i)

    // Rollbacks cover every migration cleanly
    assert.match(rollback0362, /DROP COLUMN IF EXISTS egress_proxy_id/i)
    assert.match(
      rollback0363,
      /DROP INDEX CONCURRENTLY IF EXISTS idx_gemini_oauth_accounts_egress_proxy/i,
    )
    assert.match(
      rollback0364,
      /DROP CONSTRAINT IF EXISTS gemini_oauth_accounts_egress_proxy_id_fkey/i,
    )
    assert.match(rollback0365, /SELECT 1;/i)
  })
})

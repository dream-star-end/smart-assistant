/**
 * Antigravity OAuth transient retry, limited-token grace fallback, and
 * admission underlying error cause preservation (OCV5-1031).
 *
 * Run: npx tsx --test packages/commercial/src/__tests__/antigravityOAuthRetryAndLogging.test.ts
 */
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'
import type { Pool } from 'pg'

import {
  AntigravityAdmissionError,
  admitAntigravityTurn,
  describeAntigravityAdmissionError,
} from '../account-pool/antigravityAdmission.js'
import {
  AntigravityOAuthError,
  _resetAntigravityLimitedCacheForTests,
  exchangeAntigravityAuthCode,
  isTransientOAuthRefreshError,
  mintAntigravityLimitedToken,
  refreshAntigravityGrant,
} from '../account-pool/antigravityOAuth.js'
import { encrypt } from '../crypto/aead.js'

const TEST_KEY = Buffer.alloc(32, 0x42)

function jsonResponse(statusCode: number, body: unknown) {
  return {
    statusCode,
    body: {
      async text() {
        return typeof body === 'string' ? body : JSON.stringify(body)
      },
    },
  } as never
}

function makeEncryptedPool(refreshToken = 'rt-test-1') {
  const enc = encrypt(refreshToken, TEST_KEY)
  return {
    async query() {
      return {
        rows: [
          {
            refresh_token_enc: enc.ciphertext,
            refresh_token_nonce: enc.nonce,
            access_token_enc: null,
            access_token_nonce: null,
            access_expires_at: null,
          },
        ],
      }
    },
  } as unknown as Pick<Pool, 'query'>
}

afterEach(() => {
  _resetAntigravityLimitedCacheForTests()
})

describe('Antigravity OAuth refresh transient retry', () => {
  test('retries transient connect timeout and HTTP 503 and succeeds on attempt 3', async () => {
    let calls = 0
    const sleeps: number[] = []
    const grant = await refreshAntigravityGrant(
      {
        clientSecret: 'test-secret',
        now: () => 1_700_000_000_000,
        sleepFn: async (ms) => {
          sleeps.push(ms)
        },
        requestFn: (async () => {
          calls += 1
          if (calls === 1) {
            throw Object.assign(new Error('Connect Timeout Error'), {
              name: 'ConnectTimeoutError',
              code: 'UND_ERR_CONNECT_TIMEOUT',
            })
          }
          if (calls === 2) {
            return jsonResponse(503, { error: 'temporarily_unavailable' })
          }
          return jsonResponse(200, { access_token: 'tok-ok', expires_in: 3600 })
        }) as never,
      },
      'rt-1',
    )
    assert.equal(calls, 3)
    assert.deepEqual(sleeps, [250, 500])
    assert.equal(grant.accessToken, 'tok-ok')
  })

  test('does not retry authInvalid (invalid_grant / invalid_client / 401) or non-transient errors', async () => {
    const cases: Array<() => Promise<unknown>> = [
      async () => jsonResponse(400, { error: 'invalid_grant' }),
      async () => jsonResponse(400, { error: 'invalid_client' }),
      async () => jsonResponse(401, { error: 'unauthorized' }),
      async () => jsonResponse(400, { error: 'unsupported_grant_type' }),
      async () => jsonResponse(200, 'not-json'),
      async () => jsonResponse(200, {}),
    ]
    for (const responder of cases) {
      let calls = 0
      await assert.rejects(
        refreshAntigravityGrant(
          {
            clientSecret: 'test-secret',
            sleepFn: async () => {},
            requestFn: (async () => {
              calls += 1
              return responder()
            }) as never,
          },
          'rt-1',
        ),
      )
      assert.equal(calls, 1)
    }
  })

  test('exchangeAntigravityAuthCode never retries single-use auth codes', async () => {
    let calls = 0
    await assert.rejects(
      exchangeAntigravityAuthCode(
        {
          clientSecret: 'test-secret',
          sleepFn: async () => {},
          requestFn: (async () => {
            calls += 1
            throw Object.assign(new Error('Connect Timeout Error'), {
              code: 'UND_ERR_CONNECT_TIMEOUT',
            })
          }) as never,
        },
        { code: 'auth-code-1', codeVerifier: 'verifier-1' },
      ),
      /Connect Timeout Error/,
    )
    assert.equal(calls, 1)
  })

  test('aborts hung OAuth request at attemptTimeoutMs and retries to success', async () => {
    let calls = 0
    const grant = await refreshAntigravityGrant(
      {
        clientSecret: 'test-secret',
        attemptTimeoutMs: 25,
        sleepFn: async () => {},
        requestFn: ((_url: unknown, opts: { signal?: AbortSignal }) => {
          calls += 1
          if (calls === 1) {
            return new Promise((_resolve, reject) => {
              opts.signal?.addEventListener('abort', () => reject(opts.signal?.reason))
            })
          }
          return Promise.resolve(jsonResponse(200, { access_token: 'tok-fast', expires_in: 3600 }))
        }) as never,
      },
      'rt-1',
    )
    assert.equal(calls, 2)
    assert.equal(grant.accessToken, 'tok-fast')
  })

  test('isTransientOAuthRefreshError classifies status codes and transport errors accurately', () => {
    assert.equal(isTransientOAuthRefreshError(new AntigravityOAuthError(503, null)), true)
    assert.equal(isTransientOAuthRefreshError(new AntigravityOAuthError(429, null)), true)
    assert.equal(isTransientOAuthRefreshError(new AntigravityOAuthError(408, null)), true)
    assert.equal(isTransientOAuthRefreshError(new AntigravityOAuthError(400, 'invalid_grant')), false)
    assert.equal(isTransientOAuthRefreshError(new AntigravityOAuthError(401, null)), false)
    assert.equal(isTransientOAuthRefreshError(new SyntaxError('bad json')), false)
    assert.equal(isTransientOAuthRefreshError(new Error('ANTIGRAVITY_OAUTH_INVALID_RESPONSE')), false)
    assert.equal(
      isTransientOAuthRefreshError(
        Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
      ),
      true,
    )
  })
})

describe('mintAntigravityLimitedToken transient fallback & authInvalid eviction', () => {
  test('falls back to cached token (>=2m left) when proactive refresh (<20m left) hits transient failure', async () => {
    let nowMs = 1_700_000_000_000
    const pool = makeEncryptedPool()
    let failRefresh = false
    const deps = {
      clientSecret: 'test-secret',
      pool,
      keyFn: () => Buffer.from(TEST_KEY),
      now: () => nowMs,
      maxAttempts: 2,
      sleepFn: async () => {},
      requestFn: (async () => {
        if (failRefresh) {
          throw Object.assign(new Error('Connect Timeout Error'), {
            code: 'UND_ERR_CONNECT_TIMEOUT',
          })
        }
        return jsonResponse(200, { access_token: 'limited-v1', expires_in: 3600 })
      }) as never,
    }

    const first = await mintAntigravityLimitedToken(1n, deps)
    assert.equal(first.accessToken, 'limited-v1')

    // Advance 45 minutes -> 15 minutes remaining (<20m proactive threshold, >=2m fallback threshold)
    nowMs += 45 * 60_000
    failRefresh = true
    const fallback = await mintAntigravityLimitedToken(1n, deps)
    assert.equal(fallback.accessToken, 'limited-v1')

    // Advance another 14 minutes -> only 1 minute remaining (<2m fallback threshold) -> must fail
    nowMs += 14 * 60_000
    await assert.rejects(mintAntigravityLimitedToken(1n, deps), /Connect Timeout Error/)
  })

  test('evicts cached token and does not fall back on authInvalid (invalid_grant)', async () => {
    let nowMs = 1_700_000_000_000
    const pool = makeEncryptedPool()
    let mode: 'ok' | 'invalid_grant' = 'ok'
    const authFailures: bigint[] = []
    const deps = {
      clientSecret: 'test-secret',
      pool,
      keyFn: () => Buffer.from(TEST_KEY),
      now: () => nowMs,
      sleepFn: async () => {},
      onAuthFailure: async (id: bigint) => {
        authFailures.push(id)
      },
      requestFn: (async () => {
        if (mode === 'invalid_grant') {
          return jsonResponse(400, { error: 'invalid_grant' })
        }
        return jsonResponse(200, { access_token: 'limited-v1', expires_in: 3600 })
      }) as never,
    }

    await mintAntigravityLimitedToken(9n, deps)
    nowMs += 45 * 60_000
    mode = 'invalid_grant'
    await assert.rejects(
      mintAntigravityLimitedToken(9n, deps),
      (err: unknown) => err instanceof AntigravityOAuthError && err.oauthCode === 'invalid_grant',
    )
    assert.deepEqual(authFailures, [9n])
  })
})

describe('AntigravityAdmissionError preserves underlying cause and diagnostic summary', () => {
  const args = {
    containerId: 11,
    userId: 42n,
    requestId: 'f'.repeat(32),
    modelId: 'antigravity-gemini-4-neon',
    budgetCredits: 100n,
    relayPort: 18789,
  }

  function fakePick(ids: bigint[]) {
    return (async (opts: { skip?: (id: bigint) => Promise<boolean> }) => {
      for (const accountId of ids) {
        if (opts.skip && (await opts.skip(accountId))) continue
        return { accountId, email: `u${accountId}@example.com`, availableModels: null }
      }
      return null
    }) as never
  }

  test('attaches underlying network timeout cause and accountId for logging', async () => {
    const rootCause = Object.assign(new Error('Connect Timeout Error'), {
      name: 'ConnectTimeoutError',
      code: 'UND_ERR_CONNECT_TIMEOUT',
    })
    let caught: unknown
    try {
      await admitAntigravityTurn(args, {
        clientSecret: 'GOCSPX-test',
        mintRoute: async () => assert.fail('a failed grant must never reach the route store'),
        pick: fakePick([1n]),
        modelCoolingUntil: async () => null,
        mintLimited: (async () => {
          throw rootCause
        }) as never,
      })
    } catch (err) {
      caught = err
    }
    assert.ok(caught instanceof AntigravityAdmissionError)
    assert.equal(caught.code, 'ANTIGRAVITY_AUTH_UNAVAILABLE')
    assert.equal(caught.accountId, 1n)
    assert.equal((caught as Error & { cause?: unknown }).cause, rootCause)

    const summary = describeAntigravityAdmissionError(caught)
    assert.deepEqual(summary, {
      code: 'ANTIGRAVITY_AUTH_UNAVAILABLE',
      accountId: '1',
      cause: {
        name: 'ConnectTimeoutError',
        message: 'Connect Timeout Error',
        code: 'UND_ERR_CONNECT_TIMEOUT',
      },
    })
  })

  test('preserves last dead-grant OAuth cause when all candidate accounts fail with invalid_grant', async () => {
    let caught: unknown
    try {
      await admitAntigravityTurn(args, {
        clientSecret: 'GOCSPX-test',
        mintRoute: async () => assert.fail('a failed grant must never reach the route store'),
        pick: fakePick([1n, 2n]),
        modelCoolingUntil: async () => null,
        mintLimited: (async () => {
          throw new AntigravityOAuthError(400, 'invalid_grant')
        }) as never,
      })
    } catch (err) {
      caught = err
    }
    assert.ok(caught instanceof AntigravityAdmissionError)
    assert.equal(caught.code, 'ANTIGRAVITY_AUTH_UNAVAILABLE')
    assert.equal(caught.accountId, 2n)
    const summary = describeAntigravityAdmissionError(caught)
    assert.deepEqual(summary, {
      code: 'ANTIGRAVITY_AUTH_UNAVAILABLE',
      accountId: '2',
      cause: {
        name: 'AntigravityOAuthError',
        message: 'ANTIGRAVITY_OAUTH_FAILED:400:invalid_grant',
        statusCode: 400,
        oauthCode: 'invalid_grant',
      },
    })
  })
})

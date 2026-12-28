import assert from 'node:assert/strict'
import type { ServerResponse } from 'node:http'
import { test } from 'node:test'
import type { Pool } from 'pg'
import { installLoginSubscription } from '../billing/subscription.js'
import * as ledger from '../connectors/canonicalJson.js'
import { buildWriteSummary as connectorSummary } from '../connectors/service.js'
import { ConnectorSpecError as oldConnectorError } from '../connectors/spec/types.js'
import * as records from '../db/canonicalRecord.js'
import { resetPool, setPoolOverride } from '../db/index.js'
import { appendSetCookie as httpAppend } from '../http/cookies.js'
import * as artifacts from '../plugins/contracts/canonicalJson.js'
import { ConnectorSpecError } from '../plugins/contracts/verification.js'
import { buildWriteSummary } from '../plugins/contracts/writeSummary.js'
import { AuthzDeniedError, AuthzLoadError } from '../types/proxyAuthorization.js'
import { appendSetCookie } from './cookieHeader.js'
import { prepareLoginCredits } from './login.js'
import * as legacyIdentity from './proxyIdentity.js'

test('OAuth and session cookies append in order without mutating array headers', () => {
  assert.equal(httpAppend, appendSetCookie)
  const writes: (string | string[])[] = []
  const res = {
    getHeader: () => writes.at(-1),
    setHeader: (key: string, value: string | string[]) => {
      assert.equal(key, 'Set-Cookie')
      writes.push(value)
    },
  } as unknown as ServerResponse
  httpAppend(res, 'first=1')
  appendSetCookie(res, 'second=2')
  httpAppend(res, 'third=3')
  assert.deepEqual(writes, ['first=1', ['first=1', 'second=2'], ['first=1', 'second=2', 'third=3']])
})

test('compatibility exports retain error class identity and write confirmation formatting', () => {
  assert.equal(legacyIdentity.AuthzLoadError, AuthzLoadError)
  assert.equal(legacyIdentity.AuthzDeniedError, AuthzDeniedError)
  const cause = new Error('lookup unavailable')
  assert.equal(new legacyIdentity.AuthzLoadError(cause).cause, cause)
  assert.ok(new legacyIdentity.AuthzDeniedError('model', 'user') instanceof AuthzDeniedError)
  assert.equal(oldConnectorError, ConnectorSpecError)
  assert.equal(connectorSummary, buildWriteSummary)
  assert.equal(buildWriteSummary('webdav', 'put_file', { path: 'doc', contentBase64: 'YWJj' }, 'A'),
    '向 WebDAV(A) 写入文件 doc(3 字节)')
})

test('ledger and plugin consumers share the v1 canonical record, including failures', () => {
  for (const source of [ledger, artifacts]) {
    assert.equal(source.CANONICALIZATION_VERSION, 1)
    assert.equal(source.CanonicalJsonError, records.CanonicalJsonError)
    assert.equal(source.canonicalHash, records.canonicalHash)
    assert.equal(source.canonicalDigestHex, records.canonicalDigestHex)
    assert.equal(source.canonicalStringify, records.canonicalStringify)
    assert.equal(source.canonicalStringify({ b: 2, a: [3, 1] }), '{"a":[3,1],"b":2}')
    assert.throws(() => source.canonicalStringify([undefined]), records.CanonicalJsonError)
  }
})

test('login reads both buckets only after subscription admission and propagates failure', async () => {
  installLoginSubscription()
  const queries: string[] = []
  const denied = new Error('cannot read subscription')
  let fail = false
  const pool = {
    async query(sql: string, params: string[]) {
      assert.deepEqual(params, ['42'])
      if (sql.includes('SELECT 1 AS one FROM user_subscriptions')) {
        queries.push('subscription')
        if (fail) throw denied
        return { rows: [{ one: 1 }] }
      }
      assert.match(sql, /LEFT JOIN user_subscriptions/)
      queries.push('balance')
      return { rows: [{ wallet: '19', period: '7' }] }
    },
    async end() {},
  } as unknown as Pool
  setPoolOverride(pool)
  try {
    assert.equal(await prepareLoginCredits('42'), 26n)
    fail = true
    await assert.rejects(prepareLoginCredits('42'), (err) => err === denied)
    assert.deepEqual(queries, ['subscription', 'balance', 'subscription'])
  } finally {
    await resetPool()
  }
})

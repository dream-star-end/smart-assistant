/**
 * Declarative connector real health status, token expiration detection, live probe,
 * and custom displayName rename unit + HTTP route tests.
 *
 * Run: npx tsx --test packages/commercial/src/connectors/__tests__/declarativeHealthAndRename.test.ts
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { describe, test } from 'node:test'
import type { Pool } from 'pg'

import { signAccess } from '../../auth/jwt.js'
import { encrypt } from '../../crypto/aead.js'
import { resetPool, setPoolOverride } from '../../db/index.js'
import type { CommercialHttpDeps } from '../../http/handlers.js'
import { HttpError } from '../../http/util.js'
import { dispatchDeclarativeConnectors } from '../declarativeHandlers.js'
import {
  META_TOKEN_EXPIRES_AT,
  TOKEN_EXPIRING_SOON_MS,
  computeTokenStatus,
  listDeclarativeConnections,
  markDeclarativeConnectionHealth,
  renameDeclarativeConnection,
} from '../engine/binding.js'
import { probeDeclarativeConnection } from '../engine/probe.js'
import { COMPILER_VERSION, compileSpec } from '../spec/compiler.js'
import { CURRENT_SECURITY_POLICY_VERSION } from '../spec/review.js'
import { CURRENT_SIGNING_KEY_ID, signLegacyConnectorContract } from '../spec/signer.js'
import { connectionAad } from '../store.js'

const TEST_JWT_SECRET = 'test-jwt-secret-must-be-at-least-32-bytes-long!'

function makeCompiledDemoArtifact() {
  const rawSpec = {
    id: 'demo-api',
    label: 'Demo API',
    description: 'Demo declarative connector',
    authMode: 'static-token',
    auth: {
      apiCredentialPlacements: [{ source: 'access_token', placement: 'authorization-bearer' }],
    },
    originMode: 'fixed-reviewed',
    credentialPipeline: {
      nodes: [{ id: 'api-token', authMode: 'static-token', subject: 'user', audience: 'api' }],
    },
    identity: {
      probeActionId: 'whoami',
      accountKeyPointer: '/id',
      accountHintPointer: '/email',
      failurePointers: ['/error'],
    },
    actions: [
      {
        id: 'whoami',
        description: 'Verify current user',
        request: {
          method: 'GET',
          pathTemplate: '/v1/me',
        },
        params: { type: 'object', additionalProperties: false },
        result: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            email: { type: 'string' },
            error: { type: 'string' },
          },
          additionalProperties: false,
        },
        usesSlot: 'api-token',
      },
    ],
  }
  const decision = {
    audience: {
      authorizationOrigins: [],
      tokenOrigins: [],
      apiOrigins: ['https://api.demo.example:443'],
      unauthenticatedUploadOrigins: [],
    },
    actions: {},
  }
  const compiled = compileSpec(rawSpec, decision)
  return { rawSpec, compiled }
}

async function invokeDeclRoute(
  method: string,
  subSegs: string[],
  userId: number,
  body?: unknown,
  depsExtra: Partial<CommercialHttpDeps> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { token } = await signAccess({ sub: String(userId), role: 'user' }, TEST_JWT_SECRET)
  const raw = body !== undefined ? JSON.stringify(body) : ''
  const req = Readable.from(raw ? [Buffer.from(raw)] : []) as unknown as IncomingMessage
  req.method = method
  req.url = `/api/connectors/declarative/${subSegs.join('/')}`
  req.headers = { host: 'localhost', authorization: `Bearer ${token}` }

  let status = 200
  let payload = ''
  const res = {
    setHeader() {},
    get statusCode() {
      return status
    },
    set statusCode(code: number) {
      status = code
    },
    end(chunk?: string | Buffer) {
      if (chunk) payload += chunk.toString()
    },
  } as unknown as ServerResponse

  await dispatchDeclarativeConnectors(
    req,
    res,
    { jwtSecret: TEST_JWT_SECRET, ...depsExtra } as unknown as CommercialHttpDeps,
    subSegs,
    method,
  )
  return { status, body: JSON.parse(payload) as Record<string, unknown> }
}

describe('computeTokenStatus', () => {
  test('classifies unknown, valid, expiring_soon, and expired accurately', () => {
    const now = Date.parse('2026-12-05T12:00:00.000Z')
    assert.equal(computeTokenStatus(null, now), 'unknown')
    assert.equal(computeTokenStatus(new Date(now - 1000), now), 'expired')
    assert.equal(computeTokenStatus(new Date(now), now), 'expired')
    assert.equal(computeTokenStatus(new Date(now + 60_000), now), 'expiring_soon')
    assert.equal(computeTokenStatus(new Date(now + TOKEN_EXPIRING_SOON_MS), now), 'expiring_soon')
    assert.equal(computeTokenStatus(new Date(now + TOKEN_EXPIRING_SOON_MS + 60_000), now), 'valid')
  })
})

describe('declarative connection health, rename & probe routes', () => {
  test('listDeclarativeConnections & GET /connections expose real status, lastErrorCode, lastVerifiedAt, and tokenStatus', async () => {
    const expiredIso = new Date(Date.now() - 3600_000).toISOString()
    const verifiedAt = new Date('2026-12-05T10:00:00.000Z')
    const createdAt = new Date('2026-12-01T00:00:00.000Z')

    const fakePool = {
      async end() {},
      async query(sql: string) {
        if (sql.includes('FROM connections c')) {
          return {
            rows: [
              {
                id: '101',
                provider: 'demo-api',
                display_name: '工作账号',
                connector_version_id: '7',
                status: 'error',
                last_error_code: 'UPSTREAM_AUTH_FAILED',
                last_verified_at: verifiedAt,
                meta: { account_hint: 'dev@example.com', [META_TOKEN_EXPIRES_AT]: expiredIso },
                created_at: createdAt,
              },
            ],
            rowCount: 1,
          }
        }
        throw new Error(`Unexpected SQL: ${sql}`)
      },
    } as unknown as Pool

    const rows = await listDeclarativeConnections(42, fakePool)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.status, 'error')
    assert.equal(rows[0]!.lastErrorCode, 'UPSTREAM_AUTH_FAILED')
    assert.equal(rows[0]!.lastVerifiedAt?.toISOString(), verifiedAt.toISOString())
    assert.equal(rows[0]!.tokenStatus, 'expired')

    setPoolOverride(fakePool)
    try {
      const resp = await invokeDeclRoute('GET', ['connections'], 42)
      assert.equal(resp.status, 200)
      const list = resp.body.connections as Array<Record<string, unknown>>
      assert.equal(list.length, 1)
      assert.equal(list[0]!.status, 'error')
      assert.equal(list[0]!.lastErrorCode, 'UPSTREAM_AUTH_FAILED')
      assert.equal(list[0]!.lastVerifiedAt, verifiedAt.toISOString())
      assert.equal(list[0]!.tokenExpiresAt, expiredIso)
      assert.equal(list[0]!.tokenStatus, 'expired')
    } finally {
      await resetPool()
    }
  })

  test('PATCH /connections/:id renames declarative connection, trims/validates length, and enforces ownership', async () => {
    const store = new Map<string, { userId: number; displayName: string }>([
      ['201', { userId: 7, displayName: '旧名字' }],
    ])
    const fakePool = {
      async end() {},
      async query(sql: string, params: unknown[] = []) {
        if (sql.includes('SET display_name = $3')) {
          const [id, userId, nextName] = params as [string, number, string]
          const row = store.get(id)
          if (!row || row.userId !== userId) return { rows: [], rowCount: 0 }
          row.displayName = nextName
          return { rows: [{ id, display_name: nextName }], rowCount: 1 }
        }
        throw new Error(`Unexpected SQL: ${sql}`)
      },
    } as unknown as Pool

    const renamed = await renameDeclarativeConnection('201', 7, '  财务专号  ', fakePool)
    assert.deepEqual(renamed, { id: '201', displayName: '财务专号' })

    setPoolOverride(fakePool)
    try {
      // Valid rename via HTTP PATCH
      const okRes = await invokeDeclRoute('PATCH', ['connections', '201'], 7, {
        displayName: '研发主号',
      })
      assert.equal(okRes.status, 200)
      assert.deepEqual(okRes.body, { ok: true, connection: { id: '201', displayName: '研发主号' } })

      // Clearing displayName to empty string is allowed (falls back to accountHint)
      const clearRes = await invokeDeclRoute('PATCH', ['connections', '201'], 7, {
        displayName: '   ',
      })
      assert.equal(clearRes.status, 200)
      assert.deepEqual(clearRes.body, { ok: true, connection: { id: '201', displayName: '' } })

      // >64 chars rejected with 400
      await assert.rejects(
        () =>
          invokeDeclRoute('PATCH', ['connections', '201'], 7, {
            displayName: 'x'.repeat(65),
          }),
        (e: unknown) => e instanceof HttpError && e.status === 400 && e.code === 'BAD_REQUEST',
      )

      // Different user cannot rename -> 404 CONNECTION_NOT_FOUND
      await assert.rejects(
        () =>
          invokeDeclRoute('PATCH', ['connections', '201'], 999, {
            displayName: 'hijack',
          }),
        (e: unknown) =>
          e instanceof HttpError && e.status === 404 && e.code === 'CONNECTION_NOT_FOUND',
      )
    } finally {
      await resetPool()
    }
  })

  test('probeDeclarativeConnection verifies credentials against upstream, persists error on 401/failurePointer, and recovers to active', async () => {
    const prevKms = process.env.OPENCLAUDE_KMS_KEY
    const kmsBuf = randomBytes(32)
    process.env.OPENCLAUDE_KMS_KEY = kmsBuf.toString('base64')

    try {
      const { rawSpec, compiled } = makeCompiledDemoArtifact()
      const contract = compiled.execContract
      const execHash = compiled.execContractHash
      const signed = signLegacyConnectorContract(
        {
          listingSlug: 'demo-api',
          versionId: 55,
          kind: 'connector',
          specHash: compiled.specHash,
          execContractHash: execHash,
          compilerVersion: COMPILER_VERSION,
          policyVersion: CURRENT_SECURITY_POLICY_VERSION,
        },
        { keyId: CURRENT_SIGNING_KEY_ID },
      )
      const aadSeed = '11111111-1111-4111-8111-111111111111'
      const enc = encrypt(
        Buffer.from(JSON.stringify({ access_token: 'demo-secret-tok' }), 'utf8'),
        kmsBuf,
        connectionAad(aadSeed, 12, 'demo-api'),
      )

      const rowState: {
        status: 'active' | 'error'
        last_error_code: string | null
        last_verified_at: Date | null
      } = {
        status: 'error',
        last_error_code: 'UPSTREAM_AUTH_FAILED',
        last_verified_at: null,
      }

      const fakePool = {
        async end() {},
        async query(sql: string, params: unknown[] = []) {
          const s = sql.replace(/\s+/g, ' ').trim()
          if (s.includes('FROM connections WHERE id = $1::bigint')) {
            const [id, userId] = params as [string, number]
            if (id !== '301' || userId !== 12) return { rows: [], rowCount: 0 }
            return {
              rows: [
                {
                  id: '301',
                  user_id: 12,
                  provider: 'demo-api',
                  display_name: 'Demo 账号',
                  revision: 1,
                  aad_seed: aadSeed,
                  secret_enc: enc.ciphertext,
                  secret_nonce: enc.nonce,
                  connector_version_id: '55',
                  spec_hash: Buffer.from(compiled.specHash, 'hex'),
                  exec_contract_hash: Buffer.from(execHash, 'hex'),
                  auth_contract_version: contract.auth_contract_version,
                  status: rowState.status,
                  last_error_code: rowState.last_error_code,
                  last_verified_at: rowState.last_verified_at,
                  meta: { account_hint: 'demo@example.com' },
                  created_at: new Date('2026-12-01T00:00:00.000Z'),
                },
              ],
              rowCount: 1,
            }
          }
          if (s.includes('FROM marketplace_installs')) {
            return { rows: [{ '?column?': 1 }], rowCount: 1 }
          }
          if (s.includes('v.status AS version_status')) {
            return {
              rows: [
                {
                  slug: 'demo-api',
                  kind: 'connector',
                  version_status: 'approved',
                  artifact_hash: compiled.specHash,
                  exec_contract: contract,
                  security_review_state: 'security_approved',
                  functional_verify_state: 'declarative_verified',
                  exec_revoked_at: null,
                  listing_state: 'active',
                  current_approved_version_id: '55',
                },
              ],
              rowCount: 1,
            }
          }
          if (s.includes('FROM marketplace_skill_versions')) {
            return {
              rows: [
                {
                  id: '55',
                  slug: 'demo-api',
                  kind: 'connector',
                  plugin_type: 'declarative-http',
                  artifact_hash: compiled.specHash,
                  raw_artifact: JSON.stringify(rawSpec),
                  security_review_state: 'security_approved',
                  functional_verify_state: 'declarative_verified',
                  exec_revoked_at: null,
                  exec_contract: contract,
                  exec_contract_hash: Buffer.from(execHash, 'hex'),
                  compiler_version: COMPILER_VERSION,
                  security_policy_version: CURRENT_SECURITY_POLICY_VERSION,
                  signature: Buffer.from(signed.signature, 'hex'),
                  key_id: signed.keyId,
                  signature_scheme: 'connector-v1',
                },
              ],
              rowCount: 1,
            }
          }
          if (s.startsWith('UPDATE connections SET status = $3')) {
            const [, , nextStatus, errCode, touchVerified] = params as [
              string,
              number,
              'active' | 'error',
              string | null,
              boolean,
            ]
            rowState.status = nextStatus
            rowState.last_error_code = errCode
            if (touchVerified) rowState.last_verified_at = new Date()
            return { rows: [], rowCount: 1 }
          }
          throw new Error(`Unexpected SQL in probe test: ${s}`)
        },
      } as unknown as Pool

      let upstreamBehavior: 'ok' | '401' | 'failure_pointer' = 'ok'
      const engineDeps = {
        resolver: { resolve4: async () => ['93.184.216.34'], resolve6: async () => [] },
        fetchImpl: async () => {
          if (upstreamBehavior === '401') {
            return new Response('unauthorized', { status: 401 })
          }
          if (upstreamBehavior === 'failure_pointer') {
            return new Response(JSON.stringify({ error: 'token_expired' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          }
          return new Response(JSON.stringify({ id: 'u1', email: 'demo@example.com' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
      }

      // 1. Recovery probe: previously error -> upstream 200 -> recovers to active & sets last_verified_at
      const okProbe = await probeDeclarativeConnection(
        { connectionId: '301', userId: 12, deps: engineDeps },
        fakePool,
      )
      assert.equal(okProbe.ok, true)
      assert.equal(okProbe.connection.status, 'active')
      assert.equal(okProbe.connection.lastErrorCode, null)
      assert.ok(okProbe.connection.lastVerifiedAt)
      assert.equal(rowState.status, 'active')

      // 2. Upstream 401 -> marks status='error', lastErrorCode='UPSTREAM_AUTH_FAILED'
      upstreamBehavior = '401'
      const authFailProbe = await probeDeclarativeConnection(
        { connectionId: '301', userId: 12, deps: engineDeps },
        fakePool,
      )
      assert.equal(authFailProbe.ok, false)
      assert.equal(authFailProbe.connection.status, 'error')
      assert.equal(authFailProbe.connection.lastErrorCode, 'UPSTREAM_AUTH_FAILED')
      assert.equal(rowState.status, 'error')
      assert.equal(rowState.last_error_code, 'UPSTREAM_AUTH_FAILED')

      // 3. 200 with failurePointer hit -> still detected as UPSTREAM_AUTH_FAILED!
      upstreamBehavior = 'failure_pointer'
      const pointerFail = await probeDeclarativeConnection(
        { connectionId: '301', userId: 12, deps: engineDeps },
        fakePool,
      )
      assert.equal(pointerFail.ok, false)
      assert.equal(pointerFail.connection.status, 'error')
      assert.equal(pointerFail.connection.lastErrorCode, 'UPSTREAM_AUTH_FAILED')

      // 4. HTTP POST /connections/301/probe route delegates cleanly
      upstreamBehavior = 'ok'
      setPoolOverride(fakePool)
      try {
        const httpResp = await invokeDeclRoute('POST', ['connections', '301', 'probe'], 12, undefined, {
          connectorEngineDeps: engineDeps,
        })
        assert.equal(httpResp.status, 200)
        assert.equal(httpResp.body.ok, true)
        assert.equal((httpResp.body.connection as Record<string, unknown>).status, 'active')
      } finally {
        await resetPool()
      }

      // 5. Direct helper sanity check
      const marked = await markDeclarativeConnectionHealth(
        '301',
        12,
        { status: 'error', lastErrorCode: 'RELINK_REQUIRED', verified: false },
        fakePool,
      )
      assert.equal(marked, true)
      assert.equal(rowState.last_error_code, 'RELINK_REQUIRED')
    } finally {
      if (prevKms === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_KMS_KEY')
      else process.env.OPENCLAUDE_KMS_KEY = prevKms
    }
  })
})

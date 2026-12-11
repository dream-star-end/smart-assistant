import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { Readable } from 'node:stream'
import { after, before, describe, test } from 'node:test'
import { NonceReplayCache, sha256Hex, signSiteDbRequest, verifySiteDbRequest } from '../auth.js'
import { createSiteDbAgentServer } from '../server.js'
import {
  type CreateSiteDbInput,
  type CreateSiteDbResult,
  type NodeBackupStatus,
  type NodeHealthReport,
  SITE_DB_AGENT_VERSION,
  SiteDbAgentError,
  type SiteDbInfo,
  type SiteDbManager,
  type SiteSqlQueryInput,
  type SiteSqlQueryResult,
  type SiteSqlTxInput,
  type SiteSqlTxResult,
  dbNameOf,
  normalizeSiteKey,
  quotePgIdent,
  roleNameOf,
} from '../types.js'

const SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

function reqJson(args: {
  port: number
  method: string
  path: string
  body?: unknown
  rawBody?: Buffer
  headers?: Record<string, string>
}): Promise<{ status: number; text: string; buf: Buffer }> {
  const payload =
    args.rawBody ??
    (args.body !== undefined ? Buffer.from(JSON.stringify(args.body), 'utf8') : Buffer.alloc(0))
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: args.port,
        method: args.method,
        path: args.path,
        headers: {
          ...(args.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(payload.length > 0 ? { 'content-length': String(payload.length) } : {}),
          ...args.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const buf = Buffer.concat(chunks)
          resolve({ status: res.statusCode ?? 0, text: buf.toString('utf8'), buf })
        })
      },
    )
    req.on('error', reject)
    if (payload.length > 0) req.write(payload)
    req.end()
  })
}

function createFakeManager(): SiteDbManager {
  const dbs = new Map<string, SiteDbInfo>()
  const dumps = new Map<string, Buffer>()
  return {
    async getHealth(): Promise<NodeHealthReport> {
      return {
        ok: true,
        version: SITE_DB_AGENT_VERSION,
        nodeName: 'test-node-01',
        region: 'hk',
        pgOk: true,
        pgVersion: '16.4',
        pgbouncerOk: true,
        databaseCount: dbs.size,
        totalSiteDbBytes: [...dbs.values()].reduce((a, b) => a + b.sizeBytes, 0),
        disk: { totalBytes: 100e9, usedBytes: 10e9, availBytes: 90e9, usedPercent: 10 },
        memoryTotalBytes: 16e9,
        memoryFreeBytes: 12e9,
        uptimeSec: 42,
        backup: {
          lastRunAt: '2026-12-11T10:00:00Z',
          ok: true,
          remoteConfigured: true,
          remoteTarget: 'gdrive-crypt:openclaude-site-db',
          databaseCount: dbs.size,
          totalDumpBytes: 12345,
          durationMs: 250,
          error: null,
        },
        checkedAt: new Date().toISOString(),
      }
    },
    async listDbs() {
      return [...dbs.values()]
    },
    async createDb(input: CreateSiteDbInput): Promise<CreateSiteDbResult> {
      const key = normalizeSiteKey(input.siteId)
      const existed = dbs.has(key)
      const info: SiteDbInfo = {
        siteId: key,
        dbName: dbNameOf(key),
        roleName: roleNameOf(key),
        sizeBytes: 8 * 1024 * 1024,
        maxBytes: input.maxBytes ?? 1024 * 1024 * 1024,
        readOnly: false,
        activeConnections: 0,
      }
      dbs.set(key, info)
      dumps.set(key, Buffer.from(`PGDMP-FAKE-${key}`))
      return { ...info, created: !existed }
    },
    async deleteDb(siteId: string) {
      const key = normalizeSiteKey(siteId)
      const existed = dbs.delete(key)
      dumps.delete(key)
      return { deleted: existed, dbName: dbNameOf(key) }
    },
    async setFreeze(siteId: string, readOnly: boolean) {
      const key = normalizeSiteKey(siteId)
      const info = dbs.get(key)
      if (!info) throw new SiteDbAgentError('NOT_FOUND', 'not found', 404)
      info.readOnly = readOnly
      return { siteId: key, dbName: info.dbName, readOnly }
    },
    async rotateRolePassword(siteId: string) {
      const key = normalizeSiteKey(siteId)
      if (!dbs.has(key)) throw new SiteDbAgentError('NOT_FOUND', 'not found', 404)
      return { siteId: key, roleName: roleNameOf(key), rotatedAt: new Date().toISOString() }
    },
    async query(input: SiteSqlQueryInput): Promise<SiteSqlQueryResult> {
      const key = normalizeSiteKey(input.siteId)
      const info = dbs.get(key)
      if (!info) throw new SiteDbAgentError('NOT_FOUND', 'not found', 404)
      if (info.readOnly && /^\s*(?:INSERT|UPDATE|DELETE|CREATE|DROP)\b/i.test(input.sql)) {
        throw new SiteDbAgentError('READ_ONLY', 'read-only database', 503, '25006')
      }
      return {
        columns: ['ok'],
        rows: [{ ok: 1, site: key, params: input.params ?? [] }],
        rowCount: 1,
        command: 'SELECT',
        truncated: false,
        durationMs: 2,
      }
    },
    async tx(input: SiteSqlTxInput): Promise<SiteSqlTxResult> {
      const key = normalizeSiteKey(input.siteId)
      if (!dbs.has(key)) throw new SiteDbAgentError('NOT_FOUND', 'not found', 404)
      return {
        results: input.statements.map(() => ({
          columns: [],
          rows: [],
          rowCount: 1,
          command: 'INSERT',
          truncated: false,
          durationMs: 1,
        })),
        durationMs: 3,
      }
    },
    async streamDump(siteId: string, onStream) {
      const key = normalizeSiteKey(siteId)
      const data = dumps.get(key)
      if (!data) throw new SiteDbAgentError('NOT_FOUND', 'not found', 404)
      await onStream(Readable.from([data]))
    },
    async restoreDump(siteId: string, stream) {
      const key = normalizeSiteKey(siteId)
      const chunks: Buffer[] = []
      for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
      const buf = Buffer.concat(chunks)
      dbs.set(key, {
        siteId: key,
        dbName: dbNameOf(key),
        roleName: roleNameOf(key),
        sizeBytes: buf.length,
        maxBytes: 1024 * 1024 * 1024,
        readOnly: false,
        activeConnections: 0,
      })
      dumps.set(key, buf)
      return { siteId: key, dbName: dbNameOf(key), tableCount: 2, sizeBytes: buf.length }
    },
    async triggerBackup(): Promise<NodeBackupStatus> {
      return {
        lastRunAt: new Date().toISOString(),
        ok: true,
        remoteConfigured: false,
        remoteTarget: null,
        databaseCount: dbs.size,
        totalDumpBytes: 4096,
        durationMs: 50,
        error: null,
      }
    },
    async close() {},
  }
}

describe('site-db-agent: identifier hygiene, HMAC replay guard, and HTTP control/data plane', () => {
  let port = 0
  let srv: ReturnType<typeof createSiteDbAgentServer>

  before(async () => {
    srv = createSiteDbAgentServer({
      bind: '127.0.0.1',
      port: 0,
      secret: SECRET,
      manager: createFakeManager(),
    })
    const addr = await srv.listen()
    port = addr.port
  })

  after(async () => {
    await srv.close()
  })

  test('normalizes safe site keys and blocks SQL identifier injection', () => {
    assert.equal(normalizeSiteKey('My-Shop_01'), 'my_shop_01')
    assert.equal(dbNameOf('my_shop_01'), 'site_my_shop_01')
    assert.equal(roleNameOf('my_shop_01'), 'site_u_my_shop_01')
    assert.equal(quotePgIdent('site_my_shop_01'), '"site_my_shop_01"')

    for (const bad of [
      '',
      'a',
      'ab',
      '-bad',
      'bad-',
      'foo;DROP TABLE x',
      'foo"bar',
      'a'.repeat(41),
    ]) {
      assert.throws(
        () => normalizeSiteKey(bad),
        (err: unknown) => err instanceof SiteDbAgentError && err.status === 400,
      )
    }
    assert.throws(
      () => quotePgIdent('bad"ident'),
      (err: unknown) => err instanceof SiteDbAgentError && err.status === 400,
    )
  })

  test('verifies HMAC signature, rejects tampered body, expired timestamp, and duplicate nonce replay', () => {
    const cache = new NonceReplayCache()
    const body = Buffer.from('{"siteId":"demo_1"}', 'utf8')
    const nowSec = 1_700_000_000
    const headers = signSiteDbRequest({
      secret: SECRET,
      method: 'POST',
      pathWithQuery: '/admin/dbs',
      body,
      nowSec,
      nonce: 'nonce-1234567890abcdef',
    })

    // Valid first time
    verifySiteDbRequest({
      secret: SECRET,
      method: 'POST',
      pathWithQuery: '/admin/dbs',
      headers,
      bodySha256: sha256Hex(body),
      replayCache: cache,
      nowMs: nowSec * 1000,
    })

    // Replay same nonce must fail
    assert.throws(
      () =>
        verifySiteDbRequest({
          secret: SECRET,
          method: 'POST',
          pathWithQuery: '/admin/dbs',
          headers,
          bodySha256: sha256Hex(body),
          replayCache: cache,
          nowMs: nowSec * 1000,
        }),
      /重放/,
    )

    // Tampered body hash must fail
    assert.throws(
      () =>
        verifySiteDbRequest({
          secret: SECRET,
          method: 'POST',
          pathWithQuery: '/admin/dbs',
          headers,
          bodySha256: sha256Hex('{"siteId":"evil"}'),
          replayCache: new NonceReplayCache(),
          nowMs: nowSec * 1000,
        }),
      /哈希不匹配/,
    )

    // Stale timestamp (>300s) must fail
    assert.throws(
      () =>
        verifySiteDbRequest({
          secret: SECRET,
          method: 'POST',
          pathWithQuery: '/admin/dbs',
          headers,
          bodySha256: sha256Hex(body),
          replayCache: new NonceReplayCache(),
          nowMs: (nowSec + 600) * 1000,
        }),
      /过期/,
    )
  })

  test('executes full control + data + migration dump/restore lifecycle over HTTP', async () => {
    // 1. Unsigned healthz returns minimal liveness; unsigned admin returns 401
    const basicHealth = await reqJson({ port, method: 'GET', path: '/healthz' })
    assert.equal(basicHealth.status, 200)
    const bh = JSON.parse(basicHealth.text)
    assert.equal(bh.ok, true)
    assert.equal(bh.disk, undefined)

    const unauthAdmin = await reqJson({ port, method: 'GET', path: '/admin/dbs' })
    assert.equal(unauthAdmin.status, 401)

    // 2. Signed healthz returns full disk/backup/node metadata
    const fullHealth = await reqJson({
      port,
      method: 'GET',
      path: '/healthz',
      headers: signSiteDbRequest({ secret: SECRET, method: 'GET', pathWithQuery: '/healthz' }),
    })
    assert.equal(fullHealth.status, 200)
    assert.equal(JSON.parse(fullHealth.text).nodeName, 'test-node-01')

    // 3. Create DB
    const createPayload = Buffer.from(
      JSON.stringify({ siteId: 'shop-demo', maxBytes: 512 * 1024 * 1024 }),
      'utf8',
    )
    const created = await reqJson({
      port,
      method: 'POST',
      path: '/admin/dbs',
      rawBody: createPayload,
      headers: {
        'content-type': 'application/json',
        ...signSiteDbRequest({
          secret: SECRET,
          method: 'POST',
          pathWithQuery: '/admin/dbs',
          body: createPayload,
        }),
      },
    })
    assert.equal(created.status, 201)
    assert.equal(JSON.parse(created.text).dbName, 'site_shop_demo')

    // 4. Query & tx
    const queryBody = Buffer.from(
      JSON.stringify({ siteId: 'shop-demo', sql: 'SELECT 1', params: [42] }),
      'utf8',
    )
    const qRes = await reqJson({
      port,
      method: 'POST',
      path: '/v1/query',
      rawBody: queryBody,
      headers: {
        'content-type': 'application/json',
        ...signSiteDbRequest({
          secret: SECRET,
          method: 'POST',
          pathWithQuery: '/v1/query',
          body: queryBody,
        }),
      },
    })
    assert.equal(qRes.status, 200)
    assert.equal(JSON.parse(qRes.text).rowCount, 1)

    // 5. Freeze read-only blocks writes
    const freezeBody = Buffer.from(JSON.stringify({ readOnly: true }), 'utf8')
    const fRes = await reqJson({
      port,
      method: 'POST',
      path: '/admin/dbs/shop-demo/freeze',
      rawBody: freezeBody,
      headers: {
        'content-type': 'application/json',
        ...signSiteDbRequest({
          secret: SECRET,
          method: 'POST',
          pathWithQuery: '/admin/dbs/shop-demo/freeze',
          body: freezeBody,
        }),
      },
    })
    assert.equal(fRes.status, 200)
    const blockedWrite = Buffer.from(
      JSON.stringify({ siteId: 'shop-demo', sql: 'INSERT INTO t VALUES (1)' }),
      'utf8',
    )
    const wRes = await reqJson({
      port,
      method: 'POST',
      path: '/v1/query',
      rawBody: blockedWrite,
      headers: {
        'content-type': 'application/json',
        ...signSiteDbRequest({
          secret: SECRET,
          method: 'POST',
          pathWithQuery: '/v1/query',
          body: blockedWrite,
        }),
      },
    })
    assert.equal(wRes.status, 503)
    assert.equal(JSON.parse(wRes.text).error.code, 'READ_ONLY')

    // 6. Stream dump & restore into new site key
    const dumpRes = await reqJson({
      port,
      method: 'GET',
      path: '/admin/dbs/shop-demo/dump',
      headers: signSiteDbRequest({
        secret: SECRET,
        method: 'GET',
        pathWithQuery: '/admin/dbs/shop-demo/dump',
      }),
    })
    assert.equal(dumpRes.status, 200)
    assert.equal(dumpRes.buf.toString('utf8'), 'PGDMP-FAKE-shop_demo')

    const restoreRes = await reqJson({
      port,
      method: 'POST',
      path: '/admin/dbs/shop-migrated/restore',
      rawBody: dumpRes.buf,
      headers: signSiteDbRequest({
        secret: SECRET,
        method: 'POST',
        pathWithQuery: '/admin/dbs/shop-migrated/restore',
        bodySha256: sha256Hex('STREAM'),
      }),
    })
    assert.equal(restoreRes.status, 200)
    assert.equal(JSON.parse(restoreRes.text).dbName, 'site_shop_migrated')

    // 7. Delete DB
    const delRes = await reqJson({
      port,
      method: 'DELETE',
      path: '/admin/dbs/shop-demo',
      headers: signSiteDbRequest({
        secret: SECRET,
        method: 'DELETE',
        pathWithQuery: '/admin/dbs/shop-demo',
      }),
    })
    assert.equal(delRes.status, 200)
    assert.equal(JSON.parse(delRes.text).deleted, true)
  })
})

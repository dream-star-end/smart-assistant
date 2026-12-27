import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { type TestContext, after, before, describe, test } from 'node:test'
import type { Pool } from 'pg'
import { NonceReplayCache, sha256Hex, signSiteDbRequest, verifySiteDbRequest } from '../auth.js'
import { PgSiteDbManager, readLocalPgDisk } from '../pgPoolManager.js'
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

const testQuota = 32 * 1024 * 1024
const dump = () => Readable.from([Buffer.from('synthetic-only')])

// Simulate only process and PG boundaries. Exercise the actual provisioning,
// advisory-lock lifecycle, restore order, encrypted on-disk vault and HTTP auth.
async function managerFixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'fresh-site-db-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  await mkdir(join(dataDir, 'base'))
  const state = {
    db: false,
    role: false,
    frozen: false,
    busy: false,
    collision: false,
    exit: 0,
    defaultTablespace: true,
  }
  const events: string[] = []
  const query = async (text: string) => {
    const sql = text.trim()
    if (sql.includes('pg_try_advisory_lock(')) {
      if (state.busy) return { rows: [{ acquired: false }] }
      state.busy = true
      return { rows: [{ acquired: true }] }
    }
    if (sql.includes('pg_advisory_unlock(')) {
      state.busy = false
      return { rows: [{ released: true }] }
    }
    if (sql.includes("current_setting('data_directory')")) {
      assert.match(sql, /'template0'/)
      assert.match(sql, /'pg_default'/)
      assert.match(sql, /inet_server_addr/)
      return { rows: state.defaultTablespace ? [{ data_directory: dataDir }] : [] }
    }
    if (
      sql.includes('FROM pg_database d WHERE d.datname = $1') ||
      sql.includes('FROM pg_database WHERE datname = $1')
    ) {
      return { rowCount: Number(state.db), rows: state.db ? [{ frozen: state.frozen }] : [] }
    }
    if (sql.includes('FROM pg_roles')) return { rowCount: Number(state.role), rows: [] }
    if (sql.includes('FROM pg_database d')) {
      return { rows: state.db ? [{ datname: 'site_shop_demo', size_bytes: '4096' }] : [] }
    }
    if (sql.startsWith('SELECT pg_database_size')) return { rows: [{ size_bytes: '4096' }] }
    if (sql.includes('FROM pg_tables ')) return { rows: [{ cnt: '2' }] }
    if (sql.startsWith('CREATE ROLE')) state.role = true
    if (sql.startsWith('CREATE DATABASE')) {
      state.db = true
      if (state.collision) throw Object.assign(new Error('concurrent create'), { code: '42P04' })
    }
    if (sql.includes('SET default_transaction_read_only = on')) state.frozen = true
    if (!sql.startsWith('SELECT')) events.push(sql.split(/\s+/).slice(0, 2).join(' '))
    return { rows: [], rowCount: 0 }
  }
  const pool = {
    query,
    async connect() {
      return { query, release() {} }
    },
    async end() {},
  } as unknown as Pool
  const manager = new PgSiteDbManager({
    secret: SECRET,
    dataDir,
    adminPgHost: 'localhost',
    adminPgPort: 5432,
    adminPgUser: 'fixture',
    adminPgPassword: '',
    pgbouncerHost: 'localhost',
    pgbouncerPort: 6432,
    adminPool: pool,
  })
  const boundary = manager as unknown as {
    adminDatabase: () => Pool
    launchRestore: (name: string, fresh: boolean) => EventEmitter
  }
  boundary.adminDatabase = () => pool
  boundary.launchRestore = (name, fresh) => {
    assert.equal(name, 'site_shop_demo')
    assert.ok(state.busy && state.db && state.role)
    events.push(fresh ? 'RESTORE FRESH' : 'RESTORE LEGACY')
    const stdin = new PassThrough()
    const child = Object.assign(new EventEmitter(), { stdin, kill() {} })
    stdin.resume()
    stdin.once('finish', () => child.emit('close', state.exit))
    return child
  }
  const vault = () => readFile(join(dataDir, 'roles.vault.enc'))
  return { manager, state, events, vault, pool }
}

function conflict(err: unknown): boolean {
  return err instanceof SiteDbAgentError && err.code === 'ALREADY_EXISTS' && err.status === 409
}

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

describe('site-db-agent: migration requires an entirely new target', () => {
  test('signed route binds target and quota; basic health exposes no migration capability', async (t) => {
    const { manager, events, state, pool } = await managerFixture(t)
    const srv = createSiteDbAgentServer({ bind: '127.0.0.1', port: 0, secret: SECRET, manager })
    const { port } = await srv.listen()
    t.after(() => srv.close())
    const basic = await reqJson({ port, method: 'GET', path: '/healthz' })
    assert.equal(JSON.parse(basic.text).supportsFreshRestore, undefined)
    assert.equal(JSON.parse(basic.text).pgDisk, undefined)
    const full = await reqJson({
      port,
      method: 'GET',
      path: '/healthz',
      headers: signSiteDbRequest({ secret: SECRET, method: 'GET', pathWithQuery: '/healthz' }),
    })
    assert.equal(JSON.parse(full.text).supportsFreshRestore, true)
    assert.ok(JSON.parse(full.text).pgDisk?.totalBytes > 0)
    assert.equal(await readLocalPgDisk('not-a-local-host.invalid', pool), null)
    state.defaultTablespace = false
    const health = await manager.getHealth()
    assert.ok(health.disk)
    assert.equal(health.pgDisk, null)
    state.defaultTablespace = true

    const prefix = '/admin/dbs/shop-demo/restore-new/'
    const path = prefix + testQuota
    const signed = (pathWithQuery: string) =>
      signSiteDbRequest({
        secret: SECRET,
        method: 'POST',
        pathWithQuery,
        bodySha256: sha256Hex('STREAM'),
      })
    const post = (url: string, headers?: Record<string, string>) =>
      reqJson({ port, path: url, method: 'POST', headers, rawBody: Buffer.from('synthetic-only') })
    assert.equal((await post(path)).status, 401)
    assert.equal((await post(path, signed(prefix + (testQuota + 1)))).status, 401)
    assert.equal((await post(path, signed(path.replace('shop-demo', 'other-site')))).status, 401)
    assert.equal((await post(`${path}?extra=1`, signed(path))).status, 401)
    for (const invalid of ['16777215', '1e8', '33554432.5', '9007199254740992', '-33554432']) {
      assert.equal((await post(prefix + invalid, signed(prefix + invalid))).status, 400)
    }
    assert.equal(events.length, 0)
    const headers = signed(path)
    const first = await post(path, headers)
    assert.equal(first.status, 200)
    assert.deepEqual(JSON.parse(first.text), {
      ok: true,
      siteId: 'shop_demo',
      dbName: 'site_shop_demo',
      tableCount: 2,
      sizeBytes: 4096,
    })
    assert.equal((await post(path, headers)).status, 401)
    assert.equal((await post(path, signed(path))).status, 409)
    assert.equal((await manager.listDbs())[0]?.maxBytes, testQuota)
    assert.equal(events.filter((s) => s === 'CREATE DATABASE').length, 1)
    assert.equal(events.filter((s) => s === 'RESTORE FRESH').length, 1)
    assert.ok(events.indexOf('CREATE EXTENSION') > events.indexOf('RESTORE FRESH'))
    assert.ok(!events.includes('ALTER ROLE') && !events.includes('RESTORE LEGACY'))
  })

  test('any occupied namespace blocks before DDL; frozen ordinary opens cannot rotate a role', async (t) => {
    const { manager, state, events, vault } = await managerFixture(t)
    const restore = () => manager.restoreNewDump('shop-demo', dump(), testQuota)
    state.db = true
    await assert.rejects(restore(), conflict)
    state.db = false
    state.role = true
    await assert.rejects(restore(), conflict)
    assert.deepEqual(events, [])
    state.role = false
    await manager.createDb({ siteId: 'shop-demo', maxBytes: testQuota })
    const upgraded = await manager.createDb({ siteId: 'shop-demo', maxBytes: testQuota * 2 })
    assert.equal(upgraded.created, false)
    assert.equal(upgraded.maxBytes, testQuota * 2)
    events.length = 0
    state.db = state.role = false
    const before = await vault()
    await assert.rejects(restore(), conflict)
    assert.deepEqual(await vault(), before)
    assert.deepEqual(events, [])
    state.db = state.role = true
    await manager.setFreeze('shop-demo', true)
    const frozen = await vault()
    events.length = 0
    // The vault alone still fences an old archive even if the PG view lags.
    state.frozen = false
    await assert.rejects(manager.createDb({ siteId: 'shop-demo' }), conflict)
    assert.deepEqual(await vault(), frozen)
    assert.deepEqual(events, [])
    await manager.close()
  })

  test('advisory lock spans stream consumption and excludes same-normalized-key mutations', async (t) => {
    const { manager, events, state } = await managerFixture(t)
    let entered!: () => void
    let resume!: () => void
    const ready = new Promise<void>((resolve) => {
      entered = resolve
    })
    const wait = new Promise<void>((resolve) => {
      resume = resolve
    })
    const stream = Readable.from(
      (async function* () {
        entered()
        await wait
        yield Buffer.from('synthetic')
      })(),
    )
    const active = manager.restoreNewDump('shop-demo', stream, testQuota)
    try {
      await Promise.race([ready, active])
      assert.equal(state.busy, true)
      await assert.rejects(manager.restoreNewDump('SHOP_DEMO', dump(), testQuota), conflict)
      await assert.rejects(manager.createDb({ siteId: 'shop_demo' }), conflict)
      await assert.rejects(manager.deleteDb('shop_demo'), conflict)
      await assert.rejects(manager.setFreeze('shop_demo', true), conflict)
      await assert.rejects(manager.rotateRolePassword('shop_demo'), conflict)
      await assert.rejects(manager.restoreDump('shop_demo', dump(), 1024), conflict)
    } finally {
      resume()
      await active
      await manager.close()
    }
    assert.equal(state.busy, false)
    assert.equal(events.filter((s) => s.startsWith('RESTORE')).length, 1)
    assert.ok(!events.some((s) => s.startsWith('DROP')))
  })

  test('concurrent DB creation and failed pg_restore preserve the scene without retries', async (t) => {
    for (const collision of [true, false]) {
      const { manager, state, events, vault } = await managerFixture(t)
      state.collision = collision
      state.exit = 1
      const restore = () => manager.restoreNewDump('shop-demo', dump(), testQuota)
      if (collision) await assert.rejects(restore(), conflict)
      else await assert.rejects(restore(), /pg_restore/)
      assert.ok(state.db && state.role && !state.busy)
      await assert.rejects(vault(), { code: 'ENOENT' })
      const before = [...events]
      await assert.rejects(restore(), conflict)
      assert.deepEqual(events, before)
      assert.equal(events.includes('RESTORE FRESH'), !collision)
      assert.ok(!events.some((s) => s.startsWith('DROP') || s === 'ALTER ROLE'))
      if (collision) assert.ok(!events.includes('ALTER DATABASE'))
      await manager.close()
    }
  })
})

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

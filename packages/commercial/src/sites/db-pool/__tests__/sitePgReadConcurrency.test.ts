import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { Pool, PoolClient, PoolConfig } from 'pg'
import {
  DEFAULT_SITE_POOL_MAX,
  MAX_CACHED_SITE_POOLS,
  PgSiteDbManager,
  resolveSitePoolMax,
} from '../../db-agent/pgPoolManager.js'
import { createSiteDbAgentServer } from '../../db-agent/server.js'
import {
  SITE_DB_DEFAULT_MAX_CONNECTIONS,
  SiteDbAgentError,
  type SiteDbManager,
  type SiteSqlQueryInput,
  type SiteSqlTxInput,
} from '../../db-agent/types.js'
import {
  type SiteDbAgentClient,
  type SiteDbAgentEndpoint,
  createSiteDbAgentClient,
} from '../agentClient.js'
import { SITE_PG_QUOTA_BYTES, resolveSitePgEntitlementFromPlans } from '../quotaPolicy.js'
import type { OwnerQuotaScope, SiteDbPoolRepo } from '../repo.js'
import {
  OWNER_USAGE_CACHE_MIN_REMAINING_BYTES,
  createSiteDbPoolService,
  isProvablyReadOnlyPgSql,
} from '../service.js'
import {
  SiteDbPoolError,
  type StoredSiteDatabaseRow,
  type StoredSiteDbHostRow,
  siteKeyFromSiteId,
} from '../types.js'

const MASTER_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const NODE_SECRET = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'

function createLockingInMemoryRepo() {
  const hosts = new Map<string, StoredSiteDbHostRow>()
  const dbs = new Map<string, StoredSiteDatabaseRow>()
  const owners = new Map<string, number>()
  const lockChains = new Map<number, Promise<void>>()
  let ownerLockCalls = 0
  let ownerLockMaxConcurrent = 0
  let ownerLockActive = 0

  const countForHost = (hostId: string) => {
    let cnt = 0
    let total = 0
    for (const d of dbs.values()) {
      if (d.hostId === hostId) {
        cnt += 1
        total += d.sizeBytes
      }
    }
    return { cnt, total }
  }

  const withCounts = (h: StoredSiteDbHostRow): StoredSiteDbHostRow => {
    const { cnt, total } = countForHost(h.id)
    return { ...h, activeDatabases: cnt, totalSiteDbBytes: total }
  }

  const baseRepo: SiteDbPoolRepo = {
    async listHosts() {
      return [...hosts.values()].map(withCounts)
    },
    async getHostById(id) {
      const h = hosts.get(id)
      return h ? withCounts(h) : null
    },
    async createHost(input) {
      const now = new Date()
      const row: StoredSiteDbHostRow = {
        id: randomUUID(),
        name: input.name,
        region: input.region,
        agentUrl: input.agentUrl,
        agentSecretEnc: input.agentSecretEnc,
        tlsCertPem: input.tlsCertPem,
        sshHost: input.sshHost,
        sshPort: input.sshPort,
        status: input.status,
        maxDatabases: input.maxDatabases,
        activeDatabases: 0,
        totalSiteDbBytes: 0,
        diskTotalBytes: null,
        diskUsedBytes: null,
        diskAvailBytes: null,
        pgVersion: null,
        pgOk: true,
        pgbouncerOk: true,
        lastHealthAt: now,
        lastHealthError: null,
        lastBackupAt: null,
        lastBackupOk: null,
        backupRemoteConfigured: false,
        expiresAt: input.expiresAt,
        note: input.note,
        createdAt: now,
        updatedAt: now,
      }
      hosts.set(row.id, row)
      return withCounts(row)
    },
    async updateHostHealth(id) {
      return this.getHostById(id)
    },
    async updateHostBackupStatus() {},
    async updateHostStatus(id, status) {
      const h = hosts.get(id)
      if (!h) return null
      h.status = status
      return withCounts(h)
    },
    async updateHostMeta(id, patch) {
      const h = hosts.get(id)
      if (!h) return null
      if (patch.maxDatabases !== undefined) h.maxDatabases = patch.maxDatabases
      return withCounts(h)
    },
    async deleteHost(id) {
      return hosts.delete(id)
    },
    async pickHostForNewSite(preferredRegion) {
      const ready = [...hosts.values()]
        .map(withCounts)
        .filter((h) => h.status === 'ready' && h.activeDatabases < h.maxDatabases)
        .sort((a, b) => {
          const rA = preferredRegion && a.region === preferredRegion ? 0 : 1
          const rB = preferredRegion && b.region === preferredRegion ? 0 : 1
          if (rA !== rB) return rA - rB
          return a.activeDatabases - b.activeDatabases
        })
      return ready[0] ?? null
    },
    async listDatabasesByHost(hostId) {
      const h = hosts.get(hostId)
      return [...dbs.values()]
        .filter((d) => d.hostId === hostId)
        .map((d) => ({ ...d, hostName: h?.name, hostRegion: h?.region }))
    },
    async getSiteDatabase(siteId) {
      const d = dbs.get(siteId)
      if (!d) return null
      const h = hosts.get(d.hostId)
      return { ...d, hostName: h?.name, hostRegion: h?.region }
    },
    async getSiteDatabaseWithHost(siteId) {
      const d = await this.getSiteDatabase(siteId)
      if (!d) return null
      const h = await this.getHostById(d.hostId)
      if (!h) return null
      return { db: d, host: h }
    },
    async insertSiteDatabase(input) {
      const now = new Date()
      const row: StoredSiteDatabaseRow = {
        ...input,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      }
      dbs.set(input.siteId, row)
      return (await this.getSiteDatabase(input.siteId))!
    },
    async updateSiteDatabaseStatus(siteId, status) {
      const d = dbs.get(siteId)
      if (d) d.status = status
    },
    async updateSiteDatabaseQuota(siteId, maxBytes) {
      const d = dbs.get(siteId)
      if (!d) return null
      d.maxBytes = maxBytes
      return this.getSiteDatabase(siteId)
    },
    async updateSiteDatabaseHostAndSize(siteId, hostId, sizeBytes, status) {
      const d = dbs.get(siteId)
      if (!d) return null
      d.hostId = hostId
      d.sizeBytes = sizeBytes
      d.status = status
      return this.getSiteDatabase(siteId)
    },
    async deleteSiteDatabase(siteId) {
      return dbs.delete(siteId)
    },
  }

  const repo: SiteDbPoolRepo = {
    ...baseRepo,
    async withOwnerLock<T>(
      siteId: string,
      run: (scope: OwnerQuotaScope) => Promise<T>,
    ): Promise<T> {
      const ownerId = owners.get(siteId)
      if (ownerId === undefined) {
        throw new SiteDbPoolError('NOT_FOUND', 'site not registered in test repo', 404)
      }
      ownerLockCalls += 1
      const prev = lockChains.get(ownerId) ?? Promise.resolve()
      let release!: () => void
      const next = new Promise<void>((resolve) => {
        release = resolve
      })
      lockChains.set(
        ownerId,
        prev.then(() => next),
      )
      await prev
      ownerLockActive += 1
      ownerLockMaxConcurrent = Math.max(ownerLockMaxConcurrent, ownerLockActive)
      try {
        const ownerDbs = [...dbs.values()].filter((d) => owners.get(d.siteId) === ownerId)
        const scope: OwnerQuotaScope = {
          ownerId,
          client: {} as PoolClient,
          repo: baseRepo,
          databases: ownerDbs,
        }
        return await run(scope)
      } finally {
        ownerLockActive -= 1
        release()
      }
    },
  }

  return {
    repo,
    registerSiteOwner(siteId: string, ownerId: number) {
      owners.set(siteId, ownerId)
    },
    getOwnerLockCalls: () => ownerLockCalls,
    getOwnerLockMaxConcurrent: () => ownerLockMaxConcurrent,
    resetCounters() {
      ownerLockCalls = 0
      ownerLockMaxConcurrent = 0
    },
  }
}

describe('isProvablyReadOnlyPgSql strict fail-closed classification', () => {
  test('accepts provably read-only single statements including comments, literals, and quoted identifiers', () => {
    const validReads = [
      'SELECT 1',
      '  select id, name from users where id = $1 ;  ',
      'WITH active AS (SELECT id FROM users WHERE active = true) SELECT * FROM active',
      'SHOW server_version',
      'EXPLAIN SELECT * FROM users WHERE id = $1',
      'EXPLAIN (FORMAT JSON) SELECT count(*) FROM orders',
      'SELECT 1 -- INSERT INTO t VALUES (1); DROP TABLE users;',
      'SELECT /* outer /* nested DELETE FROM t */ still comment */ id FROM items',
      "SELECT * FROM logs WHERE msg = 'INSERT INTO x; DROP TABLE y;' AND note = 'it''s ok'",
      "SELECT * FROM logs WHERE msg = E'escaped \\' UPDATE t; DELETE FROM y'",
      'SELECT * FROM docs WHERE body = $$CREATE TABLE evil(x int); DROP TABLE t$$',
      'SELECT * FROM docs WHERE body = $tag$UPDATE t SET a = 1; INSERT INTO x$tag$',
      'SELECT "insert", "update", "for update", "a;b" FROM "delete"',
      'SELECT created_at, updated_at, deleted_at, is_locked, call_count, copy_id FROM records',
    ]
    for (const sql of validReads) {
      assert.equal(isProvablyReadOnlyPgSql(sql), true, `expected read-only: ${sql}`)
    }
  })

  test('rejects writes, DDL, CTE writes, SELECT INTO, row locks, multi-statements, and malformed SQL', () => {
    const nonReads = [
      '',
      '   ',
      'INSERT INTO t VALUES (1)',
      'UPDATE t SET a = 1',
      'DELETE FROM t WHERE id = 1',
      'MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = 1',
      'CREATE TABLE t (id int)',
      'ALTER TABLE t ADD COLUMN x int',
      'DROP TABLE t',
      'TRUNCATE t',
      'COPY t TO STDOUT',
      'GRANT SELECT ON t TO public',
      'REVOKE ALL ON t FROM public',
      'VACUUM t',
      'ANALYZE t',
      'REINDEX TABLE t',
      'CALL my_proc()',
      'DO $$ BEGIN PERFORM 1; END $$',
      'LOCK TABLE t IN ACCESS EXCLUSIVE MODE',
      'WITH ins AS (INSERT INTO logs VALUES (1) RETURNING *) SELECT * FROM ins',
      'WITH upd AS (UPDATE t SET a = 1 RETURNING *) SELECT * FROM upd',
      'WITH del AS (DELETE FROM t RETURNING *) SELECT * FROM del',
      'SELECT * INTO backup_t FROM t',
      'SELECT * FROM t FOR UPDATE',
      'SELECT * FROM t FOR NO KEY UPDATE',
      'SELECT * FROM t FOR SHARE',
      'SELECT * FROM t FOR KEY SHARE',
      'EXPLAIN ANALYZE SELECT * FROM t',
      'EXPLAIN (ANALYZE true) SELECT * FROM t',
      'SELECT 1; SELECT 2',
      'SELECT 1; DROP TABLE t',
      'SELECT 1;;',
      '/* SELECT 1 */ INSERT INTO t VALUES (1)',
      'SELECT /* unterminated comment',
      'SELECT /* outer /* inner */ still unterminated',
      "SELECT 'unterminated string",
      "SELECT E'unterminated \\'",
      'SELECT $$unterminated dollar',
      'SELECT "unterminated ident',
      "SELECT '\\'; DROP TABLE users; --'",
      "SELECT nextval('my_seq')",
      "SELECT setval('my_seq', 10)",
      "SELECT set_config('statement_timeout', '0', false)",
    ]
    for (const sql of nonReads) {
      assert.equal(isProvablyReadOnlyPgSql(sql), false, `expected non-read-only: ${sql}`)
    }
  })
})

describe('SiteDbPoolService pure read concurrency bypass & write quota cache', () => {
  test('pure SELECT / WITH SELECT bypasses withOwnerLock and ownerUsage, executes 25+ concurrent reads in parallel with readOnly=true', async () => {
    const harness = createLockingInMemoryRepo()
    const siteId = randomUUID()
    const ownerId = 77
    harness.registerSiteOwner(siteId, ownerId)

    let listDbsCalls = 0
    let inFlightQueries = 0
    let maxInFlightQueries = 0
    const queryCalls: Array<{ sql: string; readOnly?: boolean }> = []
    const txCalls: Array<{ statements: Array<{ sql: string }>; readOnly?: boolean }> = []

    const agentClient: SiteDbAgentClient = {
      async getHealth(ep: SiteDbAgentEndpoint) {
        return {
          ok: true,
          version: '1.0.0',
          nodeName: ep.agentUrl,
          region: 'hk',
          pgOk: true,
          pgVersion: '16.4',
          pgbouncerOk: true,
          databaseCount: 1,
          totalSiteDbBytes: 8_000_000,
          disk: null,
          memoryTotalBytes: 1e9,
          memoryFreeBytes: 5e8,
          uptimeSec: 10,
          backup: null,
          checkedAt: new Date().toISOString(),
        }
      },
      async listDbs() {
        listDbsCalls += 1
        return [
          {
            siteId: siteKeyFromSiteId(siteId),
            dbName: `site_${siteKeyFromSiteId(siteId)}`,
            roleName: `site_u_${siteKeyFromSiteId(siteId)}`,
            sizeBytes: 8 * 1024 * 1024,
            maxBytes: SITE_PG_QUOTA_BYTES.pro,
            readOnly: false,
            activeConnections: 1,
          },
        ]
      },
      async createDb(_ep, input) {
        return {
          siteId: input.siteId,
          dbName: `site_${input.siteId}`,
          roleName: `site_u_${input.siteId}`,
          created: true,
          sizeBytes: 8 * 1024 * 1024,
          maxBytes: input.maxBytes ?? SITE_PG_QUOTA_BYTES.pro,
          readOnly: false,
        }
      },
      async deleteDb(_ep, siteKey) {
        return { deleted: true, dbName: `site_${siteKey}` }
      },
      async setFreeze(_ep, siteKey, readOnly) {
        return { siteId: siteKey, dbName: `site_${siteKey}`, readOnly }
      },
      async query(_ep, input) {
        queryCalls.push({ sql: input.sql, readOnly: input.readOnly })
        inFlightQueries += 1
        maxInFlightQueries = Math.max(maxInFlightQueries, inFlightQueries)
        await new Promise((r) => setTimeout(r, 30))
        inFlightQueries -= 1
        return {
          columns: ['v'],
          rows: [{ v: 1 }],
          rowCount: 1,
          command: 'SELECT',
          truncated: false,
          durationMs: 30,
        }
      },
      async tx(_ep, input) {
        txCalls.push({ statements: input.statements, readOnly: input.readOnly })
        return {
          results: input.statements.map(() => ({
            columns: ['v'],
            rows: [{ v: 1 }],
            rowCount: 1,
            command: 'SELECT',
            truncated: false,
            durationMs: 2,
          })),
          durationMs: 4,
        }
      },
      async triggerBackup() {
        return {
          lastRunAt: null,
          ok: true,
          remoteConfigured: false,
          remoteTarget: null,
          databaseCount: 1,
          totalDumpBytes: 0,
          durationMs: 0,
          error: null,
        }
      },
      async transferDump() {
        return { tableCount: 1, sizeBytes: 8 * 1024 * 1024 }
      },
    }

    const svc = createSiteDbPoolService({
      repo: harness.repo,
      masterSecret: MASTER_SECRET,
      agentClient,
      resolveUserQuota: async () => resolveSitePgEntitlementFromPlans({ userPlanCode: 'pro' }),
    })

    await svc.addHost({
      name: 'hk-read-01',
      region: 'hk',
      agentUrl: 'https://10.0.10.1:18990',
      agentSecret: NODE_SECRET,
      skipInitialProbe: true,
    })
    await svc.provisionSiteDbWithEntitlement(siteId, { userId: ownerId })

    // Reset counters after provisioning
    harness.resetCounters()
    listDbsCalls = 0

    // Fire 30 concurrent pure reads (mix of SELECT and WITH ... SELECT)
    const reads = Array.from({ length: 30 }, (_, idx) =>
      svc.executeRuntimeQuery(siteId, {
        sql:
          idx % 2 === 0
            ? `SELECT ${idx} AS n FROM items WHERE status = 'ok'`
            : `WITH cte AS (SELECT ${idx} AS n) SELECT * FROM cte`,
      }),
    )
    const results = await Promise.all(reads)
    assert.equal(results.length, 30)
    assert.equal(harness.getOwnerLockCalls(), 0, 'pure reads must never acquire withOwnerLock')
    assert.equal(listDbsCalls, 0, 'pure reads must never scan /admin/dbs (ownerUsage)')
    assert.ok(
      maxInFlightQueries >= 25,
      `expected >= 25 concurrent in-flight reads, got ${maxInFlightQueries}`,
    )
    assert.equal(queryCalls.length, 30)
    assert.ok(
      queryCalls.every((c) => c.readOnly === true),
      'all pure read queries must pass readOnly: true to agent',
    )

    // Read-only executeRuntimeTx also bypasses withOwnerLock & passes readOnly: true
    const roTx = await svc.executeRuntimeTx(siteId, {
      statements: [
        { sql: 'SELECT count(*) FROM items' },
        { sql: 'WITH top AS (SELECT * FROM items LIMIT 5) SELECT * FROM top' },
      ],
    })
    assert.equal(roTx.results.length, 2)
    assert.equal(harness.getOwnerLockCalls(), 0)
    assert.equal(listDbsCalls, 0)
    assert.equal(txCalls.length, 1)
    assert.equal(txCalls[0]?.readOnly, true)
  })

  test('writes, CTE writes, SELECT INTO, and multi-statements still take withOwnerLock and enforce P5121 quota', async () => {
    const harness = createLockingInMemoryRepo()
    const siteId = randomUUID()
    const ownerId = 88
    harness.registerSiteOwner(siteId, ownerId)

    let simulateP5121 = false
    const txCalls: Array<{ statements: Array<{ sql: string }>; readOnly?: boolean }> = []

    const agentClient: SiteDbAgentClient = {
      async getHealth() {
        throw new Error('unused')
      },
      async listDbs() {
        return [
          {
            siteId: siteKeyFromSiteId(siteId),
            dbName: `site_${siteKeyFromSiteId(siteId)}`,
            roleName: `site_u_${siteKeyFromSiteId(siteId)}`,
            sizeBytes: 10 * 1024 * 1024,
            maxBytes: SITE_PG_QUOTA_BYTES.lite,
            readOnly: false,
            activeConnections: 0,
          },
        ]
      },
      async createDb(_ep, input) {
        return {
          siteId: input.siteId,
          dbName: `site_${input.siteId}`,
          roleName: `site_u_${input.siteId}`,
          created: true,
          sizeBytes: 10 * 1024 * 1024,
          maxBytes: input.maxBytes ?? SITE_PG_QUOTA_BYTES.lite,
          readOnly: false,
        }
      },
      async deleteDb(_ep, siteKey) {
        return { deleted: true, dbName: `site_${siteKey}` }
      },
      async setFreeze(_ep, siteKey, readOnly) {
        return { siteId: siteKey, dbName: `site_${siteKey}`, readOnly }
      },
      async query() {
        throw new Error('writes must not bypass lock to direct query')
      },
      async tx(_ep, input) {
        txCalls.push({ statements: input.statements, readOnly: input.readOnly })
        if (simulateP5121) {
          throw new SiteDbPoolError('SQL_ERROR', 'SITE_OWNER_QUOTA', 400, 'P5121')
        }
        return {
          results: input.statements.map(() => ({
            columns: [],
            rows: [],
            rowCount: 1,
            command: 'INSERT',
            truncated: false,
            durationMs: 1,
          })),
          durationMs: 2,
        }
      },
      async triggerBackup() {
        throw new Error('unused')
      },
      async transferDump() {
        throw new Error('unused')
      },
    }

    const svc = createSiteDbPoolService({
      repo: harness.repo,
      masterSecret: MASTER_SECRET,
      agentClient,
      resolveUserQuota: async () => resolveSitePgEntitlementFromPlans({ userPlanCode: 'lite' }),
    })

    await svc.addHost({
      name: 'hk-write-01',
      region: 'hk',
      agentUrl: 'https://10.0.10.2:18990',
      agentSecret: NODE_SECRET,
      skipInitialProbe: true,
    })
    await svc.provisionSiteDbWithEntitlement(siteId, { userId: ownerId })
    harness.resetCounters()

    const writeSqls = [
      'INSERT INTO notes(body) VALUES ($1)',
      'UPDATE notes SET body = $1 WHERE id = 1',
      'WITH ins AS (INSERT INTO notes(body) VALUES ($1) RETURNING *) SELECT * FROM ins',
      'SELECT * INTO notes_backup FROM notes',
    ]

    for (const sql of writeSqls) {
      await svc.executeRuntimeQuery(siteId, { sql, params: ['hello'] })
    }
    assert.equal(harness.getOwnerLockCalls(), writeSqls.length)
    assert.equal(txCalls.length, writeSqls.length)
    for (const call of txCalls) {
      assert.equal(call.readOnly, undefined, 'write tx must not set readOnly')
      const guardSql = call.statements[call.statements.length - 1]?.sql ?? ''
      assert.ok(guardSql.includes('P5121'), 'write tx must append P5121 quota guard')
    }

    // Multi-statement must go through lock & be rejected with INVALID_INPUT
    await assert.rejects(
      () => svc.executeRuntimeQuery(siteId, { sql: 'SELECT 1; SELECT 2' }),
      (err: unknown) => err instanceof SiteDbPoolError && err.code === 'INVALID_INPUT',
    )
    assert.equal(harness.getOwnerLockCalls(), writeSqls.length + 1)

    // P5121 from PG guard maps to QUOTA_EXCEEDED (413)
    simulateP5121 = true
    await assert.rejects(
      () =>
        svc.executeRuntimeQuery(siteId, {
          sql: 'INSERT INTO notes(body) VALUES ($1)',
          params: ['huge'],
        }),
      (err: unknown) =>
        err instanceof SiteDbPoolError && err.code === 'QUOTA_EXCEEDED' && err.status === 413,
    )
  })

  test('caches write-path ownerUsage within TTL, bypasses cache when remaining < 32 MiB, and invalidates on provision/resize/migrate/delete', async () => {
    const harness = createLockingInMemoryRepo()
    const ownerId = 99
    const siteA = randomUUID()
    const siteB = randomUUID()
    const siteC = randomUUID()
    for (const s of [siteA, siteB, siteC]) harness.registerSiteOwner(s, ownerId)

    const keyA = siteKeyFromSiteId(siteA)
    const keyB = siteKeyFromSiteId(siteB)
    const keyC = siteKeyFromSiteId(siteC)

    const liveSizes = new Map<string, number>([
      [keyA, 10 * 1024 * 1024],
      [keyB, 10 * 1024 * 1024],
      [keyC, 10 * 1024 * 1024],
    ])
    let planCode = 'lite' // 500 MiB
    let listDbsCalls = 0

    const placement = new Map<string, string>()
    const quotas = new Map<string, number>()
    const agentClient: SiteDbAgentClient = {
      async getHealth(ep) {
        const disk = { totalBytes: 100e9, usedBytes: 1e9, availBytes: 99e9, usedPercent: 1 }
        const now = new Date().toISOString()
        return {
          ok: true,
          version: '1.0',
          nodeName: ep.agentUrl,
          region: 'hk',
          pgOk: true,
          pgVersion: '16',
          pgbouncerOk: true,
          supportsFreshRestore: true,
          disk,
          pgDisk: disk,
          databaseCount: 1,
          totalSiteDbBytes: 0,
          memoryTotalBytes: 16e9,
          memoryFreeBytes: 8e9,
          uptimeSec: 100,
          checkedAt: now,
          backup: {
            lastRunAt: now,
            ok: true,
            remoteConfigured: true,
            remoteTarget: null,
            databaseCount: 2,
            totalDumpBytes: 4096,
            durationMs: 10,
            error: null,
          },
        }
      },
      async listDbs(ep) {
        listDbsCalls += 1
        return [...liveSizes.entries()]
          .filter(([key]) => placement.get(key) === ep.agentUrl)
          .map(([siteKey, sizeBytes]) => ({
            siteId: siteKey,
            dbName: `site_${siteKey}`,
            roleName: `site_u_${siteKey}`,
            sizeBytes,
            maxBytes: quotas.get(siteKey) ?? SITE_PG_QUOTA_BYTES.lite,
            readOnly: false,
            activeConnections: 0,
          }))
      },
      async createDb(ep, input) {
        placement.set(input.siteId, ep.agentUrl)
        quotas.set(input.siteId, input.maxBytes ?? SITE_PG_QUOTA_BYTES.lite)
        return {
          siteId: input.siteId,
          dbName: `site_${input.siteId}`,
          roleName: `site_u_${input.siteId}`,
          created: true,
          sizeBytes: liveSizes.get(input.siteId) ?? 8 * 1024 * 1024,
          maxBytes: input.maxBytes ?? SITE_PG_QUOTA_BYTES.lite,
          readOnly: false,
        }
      },
      async deleteDb(_ep, siteKey) {
        placement.delete(siteKey)
        return { deleted: true, dbName: `site_${siteKey}` }
      },
      async setFreeze(_ep, siteKey, readOnly) {
        return { siteId: siteKey, dbName: `site_${siteKey}`, readOnly }
      },
      async query(_ep, input) {
        assert.equal(input.readOnly, true)
        return {
          columns: ['n'],
          rows: [{ n: 1 }],
          command: 'SELECT',
          rowCount: 1,
          truncated: false,
          durationMs: 1,
        }
      },
      async tx(_ep, input) {
        return {
          results: input.statements.map(() => ({
            columns: [],
            rows: [],
            rowCount: 1,
            command: 'INSERT',
            truncated: false,
            durationMs: 1,
          })),
          durationMs: 1,
        }
      },
      async triggerBackup() {
        throw new Error('unused')
      },
      async transferDump(_src, dst, key, maxBytes) {
        placement.set(key, dst.agentUrl)
        quotas.set(key, maxBytes)
        return { tableCount: 1, sizeBytes: liveSizes.get(keyA) ?? 10 * 1024 * 1024 }
      },
    }

    const svc = createSiteDbPoolService({
      repo: harness.repo,
      masterSecret: MASTER_SECRET,
      agentClient,
      ownerUsageCacheTtlMs: 5_000,
      resolveUserQuota: async () => resolveSitePgEntitlementFromPlans({ userPlanCode: planCode }),
    })

    const host1 = await svc.addHost({
      name: 'hk-cache-01',
      region: 'hk',
      agentUrl: 'https://10.0.10.11:18990',
      agentSecret: NODE_SECRET,
      skipInitialProbe: true,
    })
    const host2 = await svc.addHost({
      name: 'hk-cache-02',
      region: 'hk',
      agentUrl: 'https://10.0.10.12:18990',
      agentSecret: NODE_SECRET,
      skipInitialProbe: true,
    })

    await svc.provisionSiteDbWithEntitlement(siteA, { userId: ownerId })
    await svc.provisionSiteDbWithEntitlement(siteB, { userId: ownerId })
    listDbsCalls = 0

    // 1. First write on siteA misses cache -> scans both hosts (2 calls)
    await svc.executeRuntimeQuery(siteA, { sql: 'INSERT INTO t VALUES (1)' })
    assert.equal(listDbsCalls, 2)

    // 2. Repeated writes on siteA hit cache -> 0 additional listDbs calls
    await svc.executeRuntimeQuery(siteA, { sql: 'INSERT INTO t VALUES (2)' })
    await svc.executeRuntimeQuery(siteA, { sql: 'INSERT INTO t VALUES (3)' })
    assert.equal(
      listDbsCalls,
      2,
      'repeated writes on same site within TTL must hit ownerUsage cache',
    )

    // 3. Provisioning a new site invalidates cache -> next write on siteA refreshes
    await svc.provisionSiteDbWithEntitlement(siteC, { userId: ownerId })
    listDbsCalls = 0
    await svc.executeRuntimeQuery(siteA, { sql: 'INSERT INTO t VALUES (4)' })
    assert.equal(listDbsCalls, 2, 'cache must invalidate after provision')

    // 4. Quota upgrade (resize) invalidates cache -> next write refreshes
    planCode = 'pro'
    await svc.provisionSiteDbWithEntitlement(siteA, { userId: ownerId })
    listDbsCalls = 0
    await svc.executeRuntimeQuery(siteA, { sql: 'INSERT INTO t VALUES (5)' })
    assert.equal(listDbsCalls, 2, 'cache must invalidate after quota resize')

    // 5. Deleting a site invalidates cache -> next write refreshes
    await svc.destroySiteDb(siteC)
    listDbsCalls = 0
    await svc.executeRuntimeQuery(siteA, { sql: 'INSERT INTO t VALUES (6)' })
    assert.equal(listDbsCalls, 2, 'cache must invalidate after delete')

    // 6. Migrating siteA to the other host invalidates cache -> next write refreshes
    const curA = await harness.repo.getSiteDatabase(siteA)
    const targetHostId = curA?.hostId === host1.id ? host2.id : host1.id
    await svc.migrateSiteDb(siteA, targetHostId)
    listDbsCalls = 0
    await svc.executeRuntimeQuery(siteA, { sql: 'INSERT INTO t VALUES (7)' })
    assert.ok(listDbsCalls >= 1, 'cache must invalidate after migrate')

    // 7. When remaining quota drops below 32 MiB threshold, cache is bypassed and every write refreshes live
    planCode = 'lite' // 500 MiB
    const almostFull =
      SITE_PG_QUOTA_BYTES.lite - OWNER_USAGE_CACHE_MIN_REMAINING_BYTES + 1024 * 1024
    liveSizes.set(keyA, almostFull - 10 * 1024 * 1024)
    liveSizes.set(keyB, 10 * 1024 * 1024)
    // Force a refresh so cached sizes reflect tight remaining (< 32 MiB)
    await svc.getSitePgOverview(siteA, ownerId)
    listDbsCalls = 0
    await svc.executeRuntimeQuery(siteA, { sql: 'INSERT INTO t VALUES (8)' })
    const callsAfterFirstTightWrite = listDbsCalls
    assert.ok(callsAfterFirstTightWrite >= 1)
    await svc.executeRuntimeQuery(siteA, { sql: 'INSERT INTO t VALUES (9)' })
    assert.equal(
      listDbsCalls,
      callsAfterFirstTightWrite * 2,
      'tight quota (< 32 MiB remaining) must force live ownerUsage refresh on every write',
    )
  })

  test('ownerUsage short TTL expires and refreshes live measurements', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) })
    const harness = createLockingInMemoryRepo()
    const ownerId = 109
    const siteA = randomUUID()
    harness.registerSiteOwner(siteA, ownerId)
    let listDbsCalls = 0

    const agentClient: SiteDbAgentClient = {
      async getHealth() {
        throw new Error('unused')
      },
      async listDbs() {
        listDbsCalls += 1
        return [
          {
            siteId: siteKeyFromSiteId(siteA),
            dbName: `site_${siteKeyFromSiteId(siteA)}`,
            roleName: `site_u_${siteKeyFromSiteId(siteA)}`,
            sizeBytes: 8 * 1024 * 1024,
            maxBytes: SITE_PG_QUOTA_BYTES.pro,
            readOnly: false,
            activeConnections: 0,
          },
        ]
      },
      async createDb(_ep, input) {
        return {
          siteId: input.siteId,
          dbName: `site_${input.siteId}`,
          roleName: `site_u_${input.siteId}`,
          created: true,
          sizeBytes: 8 * 1024 * 1024,
          maxBytes: input.maxBytes ?? SITE_PG_QUOTA_BYTES.pro,
          readOnly: false,
        }
      },
      async deleteDb(_ep, siteKey) {
        return { deleted: true, dbName: `site_${siteKey}` }
      },
      async setFreeze(_ep, siteKey, readOnly) {
        return { siteId: siteKey, dbName: `site_${siteKey}`, readOnly }
      },
      async query() {
        throw new Error('unused')
      },
      async tx(_ep, input) {
        return {
          results: input.statements.map(() => ({
            columns: [],
            rows: [],
            rowCount: 1,
            command: 'INSERT',
            truncated: false,
            durationMs: 1,
          })),
          durationMs: 1,
        }
      },
      async triggerBackup() {
        throw new Error('unused')
      },
      async transferDump() {
        throw new Error('unused')
      },
    }

    const svc = createSiteDbPoolService({
      repo: harness.repo,
      masterSecret: MASTER_SECRET,
      agentClient,
      ownerUsageCacheTtlMs: 40,
      resolveUserQuota: async () => resolveSitePgEntitlementFromPlans({ userPlanCode: 'pro' }),
    })

    await svc.addHost({
      name: 'hk-ttl-01',
      region: 'hk',
      agentUrl: 'https://10.0.10.21:18990',
      agentSecret: NODE_SECRET,
      skipInitialProbe: true,
    })
    await svc.provisionSiteDbWithEntitlement(siteA, { userId: ownerId })
    listDbsCalls = 0

    await svc.executeRuntimeQuery(siteA, { sql: 'INSERT INTO t VALUES (1)' })
    assert.equal(listDbsCalls, 1)
    t.mock.timers.tick(39)
    await svc.executeRuntimeQuery(siteA, { sql: 'INSERT INTO t VALUES (2)' })
    assert.equal(listDbsCalls, 1)

    t.mock.timers.tick(1)
    await svc.executeRuntimeQuery(siteA, { sql: 'INSERT INTO t VALUES (3)' })
    assert.equal(listDbsCalls, 2, 'expired TTL must trigger a live ownerUsage refresh')
  })
})

describe('PgSiteDbManager pool expansion & BEGIN TRANSACTION READ ONLY enforcement', () => {
  test('expands default connection limits and supports OC_SITE_DB_AGENT_SITE_POOL_MAX override', () => {
    assert.equal(SITE_DB_DEFAULT_MAX_CONNECTIONS, 20)
    assert.equal(DEFAULT_SITE_POOL_MAX, 16)
    assert.equal(MAX_CACHED_SITE_POOLS, 128)
    assert.equal(resolveSitePoolMax(undefined), 16)
    assert.equal(resolveSitePoolMax(''), 16)
    assert.equal(resolveSitePoolMax('not-a-num'), 16)
    assert.equal(resolveSitePoolMax('0'), 16)
    assert.equal(resolveSitePoolMax('24'), 24)
  })

  test('creates per-site Pool with max=16 (or env override) and executes readOnly queries/tx inside BEGIN TRANSACTION READ ONLY', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'oc-sitedb-pg-ro-'))
    const prevEnv = process.env.OC_SITE_DB_AGENT_SITE_POOL_MAX
    Reflect.deleteProperty(process.env, 'OC_SITE_DB_AGENT_SITE_POOL_MAX')

    const executedSqls: string[] = []
    const createdPoolConfigs: PoolConfig[] = []
    let adminQueryCount = 0
    let failWithReadOnlyViolation = false

    const makeFakeSitePool = (cfg: PoolConfig): Pool => {
      createdPoolConfigs.push(cfg)
      const fakeClient = {
        async query(sql: string) {
          executedSqls.push(sql)
          if (failWithReadOnlyViolation && sql.includes('sneaky_write_fn')) {
            const err = new Error('cannot execute INSERT in a read-only transaction') as Error & {
              code: string
            }
            err.code = '25006'
            throw err
          }
          return {
            fields: [{ name: 'ok' }],
            rows: [{ ok: 1 }],
            rowCount: 1,
            command: 'SELECT',
          }
        },
        release() {},
      } as unknown as PoolClient
      return {
        async connect() {
          return fakeClient
        },
        async end() {},
      } as unknown as Pool
    }

    const fakeAdminPool = {
      async query() {
        adminQueryCount += 1
        return { rows: [{ size_bytes: '1024' }], rowCount: 1 }
      },
      async end() {},
    } as unknown as Pool

    try {
      const manager = new PgSiteDbManager({
        secret: NODE_SECRET,
        dataDir: tmpDir,
        adminPgHost: '127.0.0.1',
        adminPgPort: 5432,
        adminPgUser: 'admin',
        adminPgPassword: 'pw',
        pgbouncerHost: '127.0.0.1',
        pgbouncerPort: 6432,
        adminPool: fakeAdminPool,
        sitePoolFactory: makeFakeSitePool,
      })

      // Seed vault record via private field so we don't need live PG for createDb
      ;(
        manager as unknown as {
          vault: Record<
            string,
            {
              siteKey: string
              password: string
              maxBytes: number
              maxConnections: number
              createdAt: string
            }
          >
        }
      ).vault.demo_site = {
        siteKey: 'demo_site',
        password: 'secret-role-password',
        maxBytes: SITE_PG_QUOTA_BYTES.pro,
        maxConnections: SITE_DB_DEFAULT_MAX_CONNECTIONS,
        createdAt: new Date().toISOString(),
      }

      // 1. readOnly query wraps in BEGIN TRANSACTION READ ONLY ... COMMIT and skips admin quota check
      const qRes = await manager.query({
        siteId: 'demo_site',
        sql: 'SELECT 1',
        readOnly: true,
      })
      assert.equal(qRes.rowCount, 1)
      assert.equal(createdPoolConfigs.length, 1)
      assert.equal(createdPoolConfigs[0]?.max, 16)
      assert.equal(adminQueryCount, 0)
      assert.deepEqual(executedSqls, ['BEGIN TRANSACTION READ ONLY', 'SELECT 1', 'COMMIT'])

      // 2. Hidden write function rejected by PG kernel (25006) triggers ROLLBACK and READ_ONLY error
      executedSqls.length = 0
      failWithReadOnlyViolation = true
      await assert.rejects(
        () =>
          manager.query({
            siteId: 'demo_site',
            sql: 'SELECT sneaky_write_fn()',
            readOnly: true,
          }),
        (err: unknown) =>
          err instanceof SiteDbAgentError && err.code === 'READ_ONLY' && err.pgCode === '25006',
      )
      assert.deepEqual(executedSqls, [
        'BEGIN TRANSACTION READ ONLY',
        'SELECT sneaky_write_fn()',
        'ROLLBACK',
      ])

      // 3. readOnly tx wraps in BEGIN TRANSACTION READ ONLY ... COMMIT
      executedSqls.length = 0
      failWithReadOnlyViolation = false
      const txRes = await manager.tx({
        siteId: 'demo_site',
        statements: [{ sql: 'SELECT 1' }, { sql: 'SELECT 2' }],
        readOnly: true,
      })
      assert.equal(txRes.results.length, 2)
      assert.equal(adminQueryCount, 0)
      assert.equal(executedSqls[0], 'BEGIN TRANSACTION READ ONLY')
      assert.equal(executedSqls[1], "SELECT set_config('statement_timeout', $1, true)")
      assert.equal(executedSqls[2], 'SELECT 1')
      assert.equal(executedSqls[3], 'SELECT 2')
      assert.equal(executedSqls[4], 'COMMIT')

      await manager.close()

      // 4. Verify OC_SITE_DB_AGENT_SITE_POOL_MAX env override
      process.env.OC_SITE_DB_AGENT_SITE_POOL_MAX = '28'
      const overrideConfigs: PoolConfig[] = []
      const manager2 = new PgSiteDbManager({
        secret: NODE_SECRET,
        dataDir: tmpDir,
        adminPgHost: '127.0.0.1',
        adminPgPort: 5432,
        adminPgUser: 'admin',
        adminPgPassword: 'pw',
        pgbouncerHost: '127.0.0.1',
        pgbouncerPort: 6432,
        adminPool: fakeAdminPool,
        sitePoolFactory: (cfg) => {
          overrideConfigs.push(cfg)
          return makeFakeSitePool(cfg)
        },
      })
      ;(
        manager2 as unknown as {
          vault: Record<
            string,
            {
              siteKey: string
              password: string
              maxBytes: number
              maxConnections: number
              createdAt: string
            }
          >
        }
      ).vault.demo_site = {
        siteKey: 'demo_site',
        password: 'secret-role-password',
        maxBytes: SITE_PG_QUOTA_BYTES.pro,
        maxConnections: SITE_DB_DEFAULT_MAX_CONNECTIONS,
        createdAt: new Date().toISOString(),
      }
      await manager2.query({ siteId: 'demo_site', sql: 'SELECT 1', readOnly: true })
      assert.equal(overrideConfigs[0]?.max, 28)
      await manager2.close()
    } finally {
      if (prevEnv === undefined) {
        Reflect.deleteProperty(process.env, 'OC_SITE_DB_AGENT_SITE_POOL_MAX')
      } else {
        process.env.OC_SITE_DB_AGENT_SITE_POOL_MAX = prevEnv
      }
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('agent HTTP server and agentClient round-trip readOnly flag on /v1/query and /v1/tx', async () => {
    const receivedQuery: SiteSqlQueryInput[] = []
    const receivedTx: SiteSqlTxInput[] = []

    const fakeManager: SiteDbManager = {
      async getHealth() {
        throw new Error('unused')
      },
      async listDbs() {
        return []
      },
      async createDb() {
        throw new Error('unused')
      },
      async deleteDb() {
        throw new Error('unused')
      },
      async setFreeze() {
        throw new Error('unused')
      },
      async rotateRolePassword() {
        throw new Error('unused')
      },
      async query(input) {
        receivedQuery.push(input)
        return {
          columns: ['ok'],
          rows: [{ ok: 1 }],
          rowCount: 1,
          command: 'SELECT',
          truncated: false,
          durationMs: 1,
        }
      },
      async tx(input) {
        receivedTx.push(input)
        return {
          results: input.statements.map(() => ({
            columns: ['ok'],
            rows: [{ ok: 1 }],
            rowCount: 1,
            command: 'SELECT',
            truncated: false,
            durationMs: 1,
          })),
          durationMs: 1,
        }
      },
      async streamDump() {
        throw new Error('unused')
      },
      async restoreDump() {
        throw new Error('unused')
      },
      async triggerBackup() {
        throw new Error('unused')
      },
      async close() {},
    }

    const srv = createSiteDbAgentServer({
      bind: '127.0.0.1',
      port: 0,
      secret: NODE_SECRET,
      manager: fakeManager,
    })
    const addr = await srv.listen()
    const client = createSiteDbAgentClient()
    const ep: SiteDbAgentEndpoint = {
      agentUrl: `http://127.0.0.1:${addr.port}`,
      agentSecret: NODE_SECRET,
    }
    try {
      await client.query(ep, { siteId: 'shop_demo', sql: 'SELECT 1', readOnly: true })
      await client.tx(ep, {
        siteId: 'shop_demo',
        statements: [{ sql: 'SELECT 1' }],
        readOnly: true,
      })
      await client.query(ep, { siteId: 'shop_demo', sql: 'INSERT INTO t VALUES (1)' })

      assert.equal(receivedQuery.length, 2)
      assert.equal(receivedQuery[0]?.readOnly, true)
      assert.equal(receivedQuery[1]?.readOnly, undefined)
      assert.equal(receivedTx.length, 1)
      assert.equal(receivedTx[0]?.readOnly, true)
    } finally {
      await srv.close()
    }
  })
})

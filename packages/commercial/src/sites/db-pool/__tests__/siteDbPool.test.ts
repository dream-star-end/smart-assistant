import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { describe, test } from 'node:test'
import { SITES_AGENT_INTERNAL_PREFIX } from '@openclaude/protocol'
import type { Pool } from 'pg'
import { type ContainerIdentityRepo, hashSecret } from '../../../auth/containerIdentity.js'
import { makeSitesInternalHandler } from '../../internalHttp.js'
import type { SitesService } from '../../service.js'
import { SitesError } from '../../types.js'
import type { SiteDbAgentClient, SiteDbAgentEndpoint } from '../agentClient.js'
import { fitsMigration } from '../migrate.js'
import {
  SITE_PG_QUOTA_BYTES,
  createPgSitePgQuotaResolver,
  resolveSitePgEntitlementFromPlans,
} from '../quotaPolicy.js'
import type { SiteDbPoolRepo } from '../repo.js'
import { createSiteDbPoolService } from '../service.js'
import {
  SiteDbPoolError,
  type StoredSiteDatabaseRow,
  type StoredSiteDbHostRow,
  decryptHostSecret,
  encryptHostSecret,
} from '../types.js'

const MASTER_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const NODE_SECRET = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'

function createInMemoryRepo(): SiteDbPoolRepo {
  const hosts = new Map<string, StoredSiteDbHostRow>()
  const dbs = new Map<string, StoredSiteDatabaseRow>()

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

  return {
    async listHosts() {
      return [...hosts.values()].map(withCounts)
    },
    async getHostById(id) {
      const h = hosts.get(id)
      return h ? withCounts(h) : null
    },
    async createHost(input) {
      for (const h of hosts.values()) {
        if (h.name === input.name) throw new SiteDbPoolError('CONFLICT', 'dup', 409)
      }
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
        pgOk: false,
        pgbouncerOk: false,
        lastHealthAt: null,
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
    async updateHostHealth(id, health, err) {
      const h = hosts.get(id)
      if (!h) return null
      if (health) {
        h.pgVersion = health.pgVersion
        h.pgOk = health.pgOk
        h.pgbouncerOk = health.pgbouncerOk
        h.diskTotalBytes = health.disk?.totalBytes ?? null
        h.diskUsedBytes = health.disk?.usedBytes ?? null
        h.diskAvailBytes = health.disk?.availBytes ?? null
        h.lastHealthError = err
      } else {
        h.pgOk = false
        h.pgbouncerOk = false
        h.lastHealthError = err
      }
      h.lastHealthAt = new Date()
      return withCounts(h)
    },
    async updateHostBackupStatus(id, backup) {
      const h = hosts.get(id)
      if (!h) return
      h.lastBackupAt = backup.lastRunAt ? new Date(backup.lastRunAt) : new Date()
      h.lastBackupOk = backup.ok
      h.backupRemoteConfigured = backup.remoteConfigured
    },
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
      if (patch.expiresAt !== undefined) h.expiresAt = patch.expiresAt
      if (patch.note !== undefined) h.note = patch.note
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
      const prev = dbs.get(input.siteId)
      const row: StoredSiteDatabaseRow = prev
        ? {
            ...prev,
            hostId: input.hostId,
            maxBytes: input.maxBytes,
            sizeBytes: input.sizeBytes,
            status: 'active',
            updatedAt: now,
          }
        : {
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
      d.updatedAt = new Date()
      return this.getSiteDatabase(siteId)
    },
    async updateSiteDatabaseHostAndSize(siteId, hostId, sizeBytes, status, expected) {
      const d = dbs.get(siteId)
      if (!d || d.status !== expected.status || d.hostId !== expected.hostId) return null
      d.hostId = hostId
      d.sizeBytes = sizeBytes
      d.status = status
      return this.getSiteDatabase(siteId)
    },
    async deleteSiteDatabase(siteId) {
      return dbs.delete(siteId)
    },
  }
}

describe('SiteDbPoolService: host lifecycle, provisioning, runtime routing & cross-host migration', () => {
  test('encrypts and decrypts host secrets with AES-256-GCM', () => {
    const enc = encryptHostSecret(MASTER_SECRET, NODE_SECRET)
    assert.ok(!enc.includes(NODE_SECRET))
    assert.equal(decryptHostSecret(MASTER_SECRET, enc), NODE_SECRET)
  })

  test('provisions DB on least-loaded ready host, routes ctx.pg, migrates across hosts, and rolls back on failure', async () => {
    const repo = createInMemoryRepo()
    const frozenCalls: Array<{ url: string; siteKey: string; readOnly: boolean }> = []
    const deletedCalls: Array<{ url: string; siteKey: string }> = []
    let failTransfer = false
    let restored = false
    let sourceKey = ''
    let quota = 0
    const srcUrl = 'https://10.0.0.1:18990'

    const fakeClient: SiteDbAgentClient = {
      async getHealth(ep: SiteDbAgentEndpoint) {
        return {
          ok: true,
          version: '1.0.0',
          nodeName: ep.agentUrl,
          region: 'hk',
          pgOk: true,
          pgVersion: '16.16',
          pgbouncerOk: true,
          databaseCount: 1,
          supportsFreshRestore: true,
          pgDisk: { totalBytes: 100e9, usedBytes: 5e9, availBytes: 95e9, usedPercent: 5 },
          totalSiteDbBytes: 0,
          disk: { totalBytes: 100e9, usedBytes: 5e9, availBytes: 95e9, usedPercent: 5 },
          memoryTotalBytes: 16e9,
          memoryFreeBytes: 12e9,
          uptimeSec: 100,
          backup: await this.triggerBackup(ep),
          checkedAt: new Date().toISOString(),
        }
      },
      async listDbs(ep) {
        if (!sourceKey || (ep.agentUrl !== srcUrl && !restored)) return []
        return [
          {
            siteId: sourceKey,
            dbName: `site_${sourceKey}`,
            roleName: `site_u_${sourceKey}`,
            sizeBytes: 12_000_000,
            readOnly: false,
            maxBytes: quota,
            activeConnections: 0,
          },
        ]
      },
      async createDb(_ep, input) {
        sourceKey = input.siteId
        quota = input.maxBytes ?? 0
        return {
          siteId: input.siteId,
          dbName: `site_${input.siteId}`,
          roleName: `site_u_${input.siteId}`,
          created: true,
          sizeBytes: 8_388_608,
          maxBytes: input.maxBytes ?? 1024 * 1024 * 1024,
          readOnly: false,
        }
      },
      async deleteDb(ep, siteKey) {
        deletedCalls.push({ url: ep.agentUrl, siteKey })
        return { deleted: true, dbName: `site_${siteKey}` }
      },
      async setFreeze(ep, siteKey, readOnly) {
        frozenCalls.push({ url: ep.agentUrl, siteKey, readOnly })
        return { siteId: siteKey, dbName: `site_${siteKey}`, readOnly }
      },
      async query(ep, input) {
        return {
          columns: ['host', 'sql'],
          rows: [{ host: ep.agentUrl, sql: input.sql, n: 3 }],
          rowCount: 1,
          command: 'SELECT',
          truncated: false,
          durationMs: 3,
        }
      },
      async tx() {
        return { results: [], durationMs: 2 }
      },
      async triggerBackup() {
        return {
          lastRunAt: new Date().toISOString(),
          ok: true,
          remoteConfigured: true,
          remoteTarget: 'gdrive-crypt:openclaude-site-db',
          databaseCount: 1,
          totalDumpBytes: 4096,
          durationMs: 120,
          error: null,
        }
      },
      async transferDump(_src, _dst, siteKey, maxBytes) {
        assert.equal(siteKey, sourceKey)
        assert.equal(maxBytes, quota)
        if (failTransfer)
          throw new SiteDbPoolError('HOST_UNREACHABLE', 'simulated network drop', 502)
        restored = true
        return { tableCount: 3, sizeBytes: 12_000_000 }
      },
    }

    const svc = createSiteDbPoolService({
      repo,
      masterSecret: MASTER_SECRET,
      agentClient: fakeClient,
    })
    const h1 = await svc.addHost({
      name: 'hk-01',
      region: 'hk',
      agentUrl: 'https://10.0.0.1:18990',
      agentSecret: NODE_SECRET,
    })
    const h2 = await svc.addHost({
      name: 'sg-01',
      region: 'sg',
      agentUrl: 'https://10.0.0.2:18990',
      agentSecret: NODE_SECRET,
    })

    const siteId = randomUUID()
    const db = await svc.provisionSiteDb(siteId, { preferredRegion: 'hk' })
    assert.equal(db.hostId, h1.id)

    // Runtime query routes to h1
    const q1 = await svc.executeRuntimeQuery(siteId, { sql: 'SELECT 1' })
    assert.equal(q1.rows[0]?.host, 'https://10.0.0.1:18990')

    // Cannot remove non-empty or ready host
    await assert.rejects(
      () => svc.removeHost(h1.id),
      (e: unknown) => e instanceof SiteDbPoolError && e.status === 409,
    )
    await svc.setHostStatus(h1.id, 'draining')
    await assert.rejects(
      () => svc.removeHost(h1.id),
      (e: unknown) => e instanceof SiteDbPoolError && e.code === 'HOST_NOT_EMPTY',
    )

    // Failed migration rolls back freeze & keeps routing on h1
    failTransfer = true
    await assert.rejects(() => svc.migrateSiteDb(siteId, h2.id), /simulated network drop/)
    assert.equal(frozenCalls.at(-1)?.readOnly, false)
    const afterFail = await svc.getSitePgOverview(siteId)
    assert.equal(afterFail.database?.hostId, h1.id)
    assert.equal(afterFail.database?.status, 'active')

    // Successful migration flips the route but retains a frozen original.
    failTransfer = false
    const mig = await svc.migrateSiteDb(siteId, h2.id)
    assert.equal(mig.database.hostId, h2.id)
    assert.equal(mig.tableCount, 3)
    assert.equal(mig.sourceCleaned, false)
    assert.deepEqual(deletedCalls, [])
    assert.deepEqual(
      frozenCalls.map((f) => [f.url, f.readOnly]),
      [
        [srcUrl, true],
        [srcUrl, false],
        [srcUrl, true],
      ],
    )

    // Runtime query now immediately routes to h2!
    const q2 = await svc.executeRuntimeQuery(siteId, { sql: 'SELECT 2' })
    assert.equal(q2.rows[0]?.host, 'https://10.0.0.2:18990')

    await assert.rejects(() => svc.removeHost(h1.id), /保留|物理/)
  })
})

describe('migration safety and capacity', () => {
  const disk = { totalBytes: 1100, usedBytes: 700, availBytes: 300, usedPercent: 70 }
  test('uses effective disk capacity and full quota, never reserved blocks or missing samples', () => {
    assert.equal(fitsMigration(disk, 100), true)
    assert.equal(fitsMigration(disk, 101), false)
    assert.equal(fitsMigration(null, 1), false)
    assert.equal(fitsMigration({ ...disk, availBytes: Number.NaN }, 1), false)
    assert.equal(fitsMigration({ ...disk, availBytes: -1 }, 0), false)
    assert.equal(fitsMigration({ ...disk, totalBytes: 900 }, 10), false)
    assert.equal(fitsMigration(disk, -1), false)
  })

  async function setup() {
    const repo = createInMemoryRepo()
    const events: string[] = []
    const client = makeFakeAgentClient({ onDeleteDb: () => events.push('delete') })
    const service = createSiteDbPoolService({
      repo,
      agentClient: client,
      masterSecret: MASTER_SECRET,
    })
    const src = await service.addHost({
      name: 'source',
      region: 'hk',
      agentUrl: 'https://source.test',
      agentSecret: NODE_SECRET,
    })
    const dst = await service.addHost({
      name: 'target',
      region: 'sg',
      agentUrl: 'https://target.test',
      agentSecret: NODE_SECRET,
    })
    const siteId = randomUUID()
    const db = await service.provisionSiteDb(siteId, { preferredRegion: 'hk' })
    assert.equal(db.hostId, src.id)
    const current = (await repo.getSiteDatabase(siteId))!
    const sample = {
      siteId: current.siteKey,
      dbName: current.dbName,
      roleName: current.roleName,
      maxBytes: current.maxBytes,
      sizeBytes: current.sizeBytes,
      readOnly: false,
      activeConnections: 0,
    }
    const getHealth = client.getHealth
    client.getHealth = async (ep) => {
      const status = await getHealth(ep)
      return {
        ...status,
        pgDisk: status.disk,
        supportsFreshRestore: true,
        backup: {
          ...(await client.triggerBackup(ep)),
          remoteConfigured: true,
          totalDumpBytes: 2048,
          databaseCount: 1,
        },
      }
    }
    let copied = false
    client.listDbs = async (ep) => (ep.agentUrl.includes('source.test') || copied ? [sample] : [])
    client.setFreeze = async (_ep, key, readOnly) => {
      events.push(readOnly ? 'freeze' : 'thaw')
      return { siteId: key, dbName: current.dbName, readOnly }
    }
    client.query = async () => ({
      rows: [{ n: 1 }],
      columns: ['n'],
      rowCount: 1,
      command: 'SELECT',
      durationMs: 1,
      truncated: false,
    })
    client.transferDump = async () => {
      events.push('restore')
      copied = true
      return { sizeBytes: sample.sizeBytes, tableCount: 1 }
    }
    const run = () => service.migrateSiteDb(siteId, dst.id)
    return { repo, service, src, dst, siteId, client, events, sample, run }
  }

  for (const mode of [
    'stale',
    'no-backup',
    'old-agent',
    'missing-disk',
    'full',
    'occupied',
    'read-only',
  ]) {
    test(`preflight fails before freeze: ${mode}`, async () => {
      const { client, events, sample, run } = await setup()
      const probe = client.getHealth
      client.getHealth = async (ep) => {
        const s = await probe(ep)
        if (mode === 'stale') s.checkedAt = new Date(0).toISOString()
        if (mode === 'no-backup') s.backup = null
        if (mode === 'old-agent') s.supportsFreshRestore = false
        if (mode === 'missing-disk') s.pgDisk = null
        if (mode === 'full') s.pgDisk = { ...disk, usedBytes: 790, availBytes: 210 }
        return s
      }
      if (mode === 'occupied') client.listDbs = async () => [sample]
      if (mode === 'read-only') sample.readOnly = true
      await assert.rejects(
        run,
        (err: unknown) => err instanceof SiteDbPoolError && err.status === 409,
      )
      assert.deepEqual(events, [])
    })
  }

  test('migration fence blocks competing migration, destruction and reprovision during transfer', async () => {
    const { run, client, service, siteId, events } = await setup()
    const transfer = client.transferDump
    client.transferDump = async (...args) => {
      await assert.rejects(run, /正常读写/)
      await assert.rejects(() => service.destroySiteDb(siteId), /迁移/)
      await assert.rejects(() => service.provisionSiteDb(siteId), /迁移/)
      return transfer(...args)
    }
    await run()
    assert.deepEqual(events, ['freeze', 'restore'])
  })
  test('post-restore validation failure reopens only the confirmed source, never drops either db', async () => {
    const { run, client, repo, siteId, src, events } = await setup()
    const transfer = client.transferDump
    client.transferDump = async (...args) => ({ ...(await transfer(...args)), tableCount: 2 })
    await assert.rejects(run, /导入回执/)
    assert.deepEqual(events, ['freeze', 'restore', 'thaw'])
    assert.equal((await repo.getSiteDatabase(siteId))?.hostId, src.id)
    assert.equal((await repo.getSiteDatabase(siteId))?.status, 'active')
  })
  test('failed thaw must not advertise writable source', async () => {
    const { run, client, repo, siteId, events } = await setup()
    const freeze = client.setFreeze
    client.setFreeze = async (...args) => {
      if (!args[2]) throw Error('offline')
      return freeze(...args)
    }
    client.transferDump = async () => {
      throw Error('interrupted')
    }
    await assert.rejects(run, /未能确认源库恢复/)
    assert.deepEqual(events, ['freeze'])
    assert.equal((await repo.getSiteDatabase(siteId))?.status, 'migrating')
  })
  test('lost commit acknowledgement never thaws or deletes either copy', async () => {
    const { run, repo, siteId, dst, events } = await setup()
    const write = repo.updateSiteDatabaseHostAndSize.bind(repo)
    repo.updateSiteDatabaseHostAndSize = async (...args) => {
      const out = await write(...args)
      if (args[1] === dst.id) throw Error('reply lost')
      return out
    }
    await assert.rejects(run, /结果未确认/)
    assert.deepEqual(events, ['freeze', 'restore'])
    assert.equal((await repo.getSiteDatabase(siteId))?.hostId, dst.id)
  })
  test('null route confirmation cannot be treated as a cutover', async () => {
    const { run, repo, siteId, dst, events } = await setup()
    const write = repo.updateSiteDatabaseHostAndSize.bind(repo)
    repo.updateSiteDatabaseHostAndSize = async (...args) =>
      args[1] === dst.id ? null : write(...args)
    await assert.rejects(run, /结果未确认/)
    assert.deepEqual(events, ['freeze', 'restore'])
    assert.equal((await repo.getSiteDatabase(siteId))?.status, 'migrating')
  })
})

function makeFakeAgentClient(opts?: {
  onCreateDb?: (input: { siteId: string; maxBytes?: number }) => void
  onDeleteDb?: (siteKey: string) => void
}): SiteDbAgentClient {
  return {
    async getHealth(ep: SiteDbAgentEndpoint) {
      return {
        ok: true,
        version: '1.0.0',
        nodeName: ep.agentUrl,
        region: 'hk',
        pgOk: true,
        pgVersion: '16.16',
        pgbouncerOk: true,
        databaseCount: 0,
        totalSiteDbBytes: 0,
        disk: { totalBytes: 100e9, usedBytes: 5e9, availBytes: 95e9, usedPercent: 5 },
        memoryTotalBytes: 16e9,
        memoryFreeBytes: 12e9,
        uptimeSec: 100,
        backup: null,
        checkedAt: new Date().toISOString(),
      }
    },
    async listDbs() {
      return []
    },
    async createDb(_ep, input) {
      opts?.onCreateDb?.(input)
      return {
        siteId: input.siteId,
        dbName: `site_${input.siteId}`,
        roleName: `site_u_${input.siteId}`,
        created: true,
        sizeBytes: 8_388_608,
        maxBytes: input.maxBytes ?? 1024 * 1024 * 1024,
        readOnly: false,
      }
    },
    async deleteDb(_ep, siteKey) {
      opts?.onDeleteDb?.(siteKey)
      return { deleted: true, dbName: `site_${siteKey}` }
    },
    async setFreeze(_ep, siteKey, readOnly) {
      return { siteId: siteKey, dbName: `site_${siteKey}`, readOnly }
    },
    async query(ep, input) {
      return {
        columns: ['host', 'sql', 'params'],
        rows: [{ host: ep.agentUrl, sql: input.sql, params: input.params ?? [] }],
        rowCount: 1,
        command: 'SELECT',
        truncated: false,
        durationMs: 2,
      }
    },
    async tx() {
      return { results: [], durationMs: 1 }
    },
    async triggerBackup() {
      return {
        lastRunAt: new Date().toISOString(),
        ok: true,
        remoteConfigured: false,
        remoteTarget: null,
        databaseCount: 0,
        totalDumpBytes: 0,
        durationMs: 10,
        error: null,
      }
    },
    async transferDump() {
      return { tableCount: 0, sizeBytes: 0 }
    },
  }
}

describe('SitePg quotaPolicy', () => {
  test('resolves all personal, org, combined, free, and admin tiers accurately', () => {
    const free = resolveSitePgEntitlementFromPlans({})
    assert.equal(free.eligible, false)
    assert.equal(free.tierKey, 'free')
    assert.equal(free.planCode, 'free')
    assert.equal(free.planName, '免费版')
    assert.equal(free.maxBytes, 0)
    assert.equal(free.quotaLabel, '未包含')
    assert.equal(free.isAdmin, false)
    assert.equal(free.tiers.length, 4)

    const lite = resolveSitePgEntitlementFromPlans({ userPlanCode: 'lite' })
    assert.equal(lite.eligible, true)
    assert.equal(lite.tierKey, 'lite')
    assert.equal(lite.planCode, 'lite')
    assert.equal(lite.maxBytes, SITE_PG_QUOTA_BYTES.lite)
    assert.equal(lite.maxBytes, 500 * 1024 * 1024)
    assert.equal(lite.quotaLabel, '500 MiB')
    assert.equal(lite.isAdmin, false)

    const pro = resolveSitePgEntitlementFromPlans({ userPlanCode: 'pro' })
    assert.equal(pro.eligible, true)
    assert.equal(pro.tierKey, 'pro')
    assert.equal(pro.maxBytes, 1024 * 1024 * 1024)
    assert.equal(pro.quotaLabel, '1 GiB')

    const max = resolveSitePgEntitlementFromPlans({ userPlanCode: 'max' })
    assert.equal(max.eligible, true)
    assert.equal(max.tierKey, 'max')
    assert.equal(max.maxBytes, 2 * 1024 * 1024 * 1024)
    assert.equal(max.quotaLabel, '2 GiB')

    const ultra = resolveSitePgEntitlementFromPlans({ userPlanCode: 'ultra' })
    assert.equal(ultra.eligible, true)
    assert.equal(ultra.tierKey, 'ultra')
    assert.equal(ultra.maxBytes, 5 * 1024 * 1024 * 1024)
    assert.equal(ultra.quotaLabel, '5 GiB')

    const orgPro = resolveSitePgEntitlementFromPlans({ orgPlanCode: 'org-pro' })
    assert.equal(orgPro.eligible, true)
    assert.equal(orgPro.tierKey, 'pro')
    assert.equal(orgPro.planCode, 'org-pro')
    assert.equal(orgPro.maxBytes, 1024 * 1024 * 1024)

    const orgMax = resolveSitePgEntitlementFromPlans({ orgPlanCode: 'org-max' })
    assert.equal(orgMax.eligible, true)
    assert.equal(orgMax.tierKey, 'max')
    assert.equal(orgMax.planCode, 'org-max')
    assert.equal(orgMax.maxBytes, 2 * 1024 * 1024 * 1024)

    const orgUltra = resolveSitePgEntitlementFromPlans({ orgPlanCode: 'org-ultra' })
    assert.equal(orgUltra.eligible, true)
    assert.equal(orgUltra.tierKey, 'ultra')
    assert.equal(orgUltra.planCode, 'org-ultra')
    assert.equal(orgUltra.maxBytes, 5 * 1024 * 1024 * 1024)

    // Personal + Org picks higher quota
    const combinedOrgWins = resolveSitePgEntitlementFromPlans({
      userPlanCode: 'lite',
      orgPlanCode: 'org-max',
    })
    assert.equal(combinedOrgWins.tierKey, 'max')
    assert.equal(combinedOrgWins.planCode, 'org-max')
    assert.equal(combinedOrgWins.maxBytes, 2 * 1024 * 1024 * 1024)

    const combinedPersonalWins = resolveSitePgEntitlementFromPlans({
      userPlanCode: 'ultra',
      orgPlanCode: 'org-pro',
    })
    assert.equal(combinedPersonalWins.tierKey, 'ultra')
    assert.equal(combinedPersonalWins.planCode, 'ultra')
    assert.equal(combinedPersonalWins.maxBytes, 5 * 1024 * 1024 * 1024)

    // Admin always gets 5 GiB Ultra
    const admin = resolveSitePgEntitlementFromPlans({ role: 'admin', userPlanCode: null })
    assert.equal(admin.eligible, true)
    assert.equal(admin.isAdmin, true)
    assert.equal(admin.tierKey, 'ultra')
    assert.equal(admin.planCode, 'admin')
    assert.equal(admin.planName, '管理员 (Ultra)')
    assert.equal(admin.maxBytes, 5 * 1024 * 1024 * 1024)
    assert.equal(admin.quotaLabel, '5 GiB')
  })

  test('createPgSitePgQuotaResolver maps PG query rows and falls back to free on missing table', async () => {
    const okPool = {
      async query() {
        return { rows: [{ role: 'user', user_plan_code: 'lite', org_plan_code: 'org-ultra' }] }
      },
    } as unknown as Pool
    const resolveOk = createPgSitePgQuotaResolver(okPool)
    const ent = await resolveOk(42)
    assert.equal(ent.eligible, true)
    assert.equal(ent.tierKey, 'ultra')
    assert.equal(ent.maxBytes, 5 * 1024 * 1024 * 1024)

    const missingTablePool = {
      async query() {
        const err = new Error('relation "org_subscriptions" does not exist') as Error & {
          code: string
        }
        err.code = '42P01'
        throw err
      },
    } as unknown as Pool
    const resolveFallback = createPgSitePgQuotaResolver(missingTablePool)
    const fallbackEnt = await resolveFallback(42)
    assert.equal(fallbackEnt.eligible, false)
    assert.equal(fallbackEnt.tierKey, 'free')
  })
})

describe('SiteDbPoolService tier quota enforcement & idempotent upgrade', () => {
  test('blocks free user, provisions lite at 500 MiB, upgrades to max 2 GiB, and never shrinks on downgrade', async () => {
    const repo = createInMemoryRepo()
    const createCalls: Array<{ siteId: string; maxBytes?: number }> = []
    const deleteCalls: string[] = []
    let currentPlan: string | null = null

    const svc = createSiteDbPoolService({
      repo,
      masterSecret: MASTER_SECRET,
      agentClient: makeFakeAgentClient({
        onCreateDb: (input) => createCalls.push(input),
        onDeleteDb: (siteKey) => deleteCalls.push(siteKey),
      }),
      resolveUserQuota: async () =>
        resolveSitePgEntitlementFromPlans({ userPlanCode: currentPlan }),
    })

    await svc.addHost({
      name: 'hk-tier-01',
      region: 'hk',
      agentUrl: 'https://10.0.1.1:18990',
      agentSecret: NODE_SECRET,
    })

    const siteId = randomUUID()
    const userId = 101

    // 1. Free user blocked with 403 PLAN_UPGRADE_REQUIRED
    await assert.rejects(
      () => svc.provisionSiteDbWithEntitlement(siteId, { userId }),
      (e: unknown) =>
        e instanceof SiteDbPoolError && e.code === 'PLAN_UPGRADE_REQUIRED' && e.status === 403,
    )
    await assert.rejects(
      () => svc.provisionSiteDb(siteId, { userId }),
      (e: unknown) =>
        e instanceof SiteDbPoolError && e.code === 'PLAN_UPGRADE_REQUIRED' && e.status === 403,
    )
    assert.equal(createCalls.length, 0)

    // 2. Lite user provisions 500 MiB
    currentPlan = 'lite'
    const liteRes = await svc.provisionSiteDbWithEntitlement(siteId, { userId })
    assert.equal(liteRes.quotaUpgraded, false)
    assert.equal(liteRes.database.maxBytes, SITE_PG_QUOTA_BYTES.lite)
    assert.equal(liteRes.entitlement?.tierKey, 'lite')
    assert.equal(createCalls.length, 1)
    assert.equal(createCalls[0]?.maxBytes, SITE_PG_QUOTA_BYTES.lite)

    const ovLite = await svc.getSitePgOverview(siteId, userId)
    assert.equal(ovLite.provisioned, true)
    assert.equal(ovLite.canSyncQuota, false)
    assert.equal(ovLite.entitlement?.tierKey, 'lite')

    // 3. Upgrade to Max -> canSyncQuota=true, provision idempotently expands to 2 GiB
    currentPlan = 'max'
    const ovBeforeSync = await svc.getSitePgOverview(siteId, userId)
    assert.equal(ovBeforeSync.canSyncQuota, true)
    assert.equal(ovBeforeSync.entitlement?.maxBytes, SITE_PG_QUOTA_BYTES.max)

    const maxRes = await svc.provisionSiteDbWithEntitlement(siteId, { userId })
    assert.equal(maxRes.quotaUpgraded, true)
    assert.equal(maxRes.database.maxBytes, SITE_PG_QUOTA_BYTES.max)
    assert.equal(createCalls.length, 2)
    assert.equal(createCalls[1]?.maxBytes, SITE_PG_QUOTA_BYTES.max)
    assert.equal((await repo.getSiteDatabase(siteId))?.maxBytes, SITE_PG_QUOTA_BYTES.max)

    const ovAfterSync = await svc.getSitePgOverview(siteId, userId)
    assert.equal(ovAfterSync.canSyncQuota, false)

    // 4. Downgrade to Lite -> idempotent return, never shrinks or deletes
    currentPlan = 'lite'
    const downRes = await svc.provisionSiteDbWithEntitlement(siteId, { userId })
    assert.equal(downRes.quotaUpgraded, false)
    assert.equal(downRes.database.maxBytes, SITE_PG_QUOTA_BYTES.max)
    assert.equal(createCalls.length, 2)
    assert.equal(deleteCalls.length, 0)
    assert.equal((await repo.getSiteDatabase(siteId))?.maxBytes, SITE_PG_QUOTA_BYTES.max)
  })
})

describe('Sites internal HTTP API for Agent cloud PostgreSQL (/internal/v3/sites/:slug/pg*)', () => {
  const OWNER_SECRET = '1111111111111111111111111111111111111111111111111111111111111111'
  const EDITOR_SECRET = '2222222222222222222222222222222222222222222222222222222222222222'
  const HOST_UUID = 'host-test-01'

  function makeMockIdentityRepo(): ContainerIdentityRepo {
    const ownerHash = hashSecret(OWNER_SECRET)
    const editorHash = hashSecret(EDITOR_SECRET)
    return {
      async findActiveByHostAndBoundIp(hostUuid, boundIp) {
        if (hostUuid !== HOST_UUID) return null
        if (boundIp === '10.10.0.1') {
          return {
            id: 1,
            user_id: 1,
            bound_ip: boundIp,
            host_uuid: hostUuid,
            secret_hash: ownerHash,
          }
        }
        if (boundIp === '10.10.0.2') {
          return {
            id: 2,
            user_id: 2,
            bound_ip: boundIp,
            host_uuid: hostUuid,
            secret_hash: editorHash,
          }
        }
        return null
      },
    }
  }

  async function invokeInternal(
    handler: ReturnType<typeof makeSitesInternalHandler>,
    opts: {
      method: string
      path: string
      actor: 'owner' | 'editor'
      body?: unknown
    },
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : ''
    const stream = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : [])
    const basePrefix = SITES_AGENT_INTERNAL_PREFIX.replace(/\/$/, '')
    const req = Object.assign(stream, {
      method: opts.method,
      url: `${basePrefix}${opts.path}`,
      headers: {
        authorization:
          opts.actor === 'owner'
            ? `Bearer oc-v3.1.${OWNER_SECRET}`
            : `Bearer oc-v3.2.${EDITOR_SECRET}`,
        ...(payload ? { 'content-type': 'application/json' } : {}),
      },
    }) as unknown as IncomingMessage

    const headers = new Map<string, string>()
    let rawBody = ''
    const res = {
      statusCode: 200,
      setHeader(k: string, v: string) {
        headers.set(k.toLowerCase(), String(v))
      },
      getHeader(k: string) {
        return headers.get(k.toLowerCase())
      },
      end(chunk?: string | Buffer) {
        if (chunk) rawBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      },
    } as unknown as ServerResponse

    await handler(req, res, {
      hostUuid: HOST_UUID,
      boundIp: opts.actor === 'owner' ? '10.10.0.1' : '10.10.0.2',
    })
    return {
      status: res.statusCode,
      json: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {},
    }
  }

  test('enforces owner vs editor permissions, free plan gate, provision, sql, delete, and disabled pool', async () => {
    const siteId = randomUUID()
    const repo = createInMemoryRepo()
    let ownerPlan: string | null = null

    const poolService = createSiteDbPoolService({
      repo,
      masterSecret: MASTER_SECRET,
      agentClient: makeFakeAgentClient(),
      resolveUserQuota: async (uid) =>
        resolveSitePgEntitlementFromPlans({ userPlanCode: uid === 1 ? ownerPlan : 'pro' }),
    })
    await poolService.addHost({
      name: 'hk-agent-01',
      region: 'hk',
      agentUrl: 'https://10.0.2.1:18990',
      agentSecret: NODE_SECRET,
    })

    const mockSites = {
      async getSite(userId: number, slug: string) {
        if (slug !== 'demo-app') {
          throw new SitesError('SITE_NOT_FOUND', 'site not found', 404)
        }
        return {
          id: siteId,
          slug: 'demo-app',
          accessRole: userId === 1 ? 'owner' : 'editor',
        }
      },
    } as unknown as SitesService

    const handler = makeSitesInternalHandler({
      identityRepo: makeMockIdentityRepo(),
      sites: mockSites,
      siteDbPool: poolService,
    })

    // 1. GET /:slug/pg works for both owner & editor
    const gOwner = await invokeInternal(handler, {
      method: 'GET',
      path: '/demo-app/pg',
      actor: 'owner',
    })
    assert.equal(gOwner.status, 200)
    assert.equal(gOwner.json.provisioned, false)
    assert.equal((gOwner.json.entitlement as { eligible: boolean }).eligible, false)

    const gEditor = await invokeInternal(handler, {
      method: 'GET',
      path: '/demo-app/pg',
      actor: 'editor',
    })
    assert.equal(gEditor.status, 200)
    assert.equal(gEditor.json.provisioned, false)

    // 2. Free owner cannot provision (403 PLAN_UPGRADE_REQUIRED)
    const freeProv = await invokeInternal(handler, {
      method: 'POST',
      path: '/demo-app/pg/provision',
      actor: 'owner',
    })
    assert.equal(freeProv.status, 403)
    assert.equal((freeProv.json.error as { code: string }).code, 'PLAN_UPGRADE_REQUIRED')

    // 3. Editor cannot provision, run SQL, or delete (403 FORBIDDEN)
    const editorProv = await invokeInternal(handler, {
      method: 'POST',
      path: '/demo-app/pg/provision',
      actor: 'editor',
      body: { preferredRegion: 'hk' },
    })
    assert.equal(editorProv.status, 403)
    assert.equal((editorProv.json.error as { code: string }).code, 'FORBIDDEN')

    const editorSql = await invokeInternal(handler, {
      method: 'POST',
      path: '/demo-app/pg/sql',
      actor: 'editor',
      body: { sql: 'SELECT 1' },
    })
    assert.equal(editorSql.status, 403)

    const editorDel = await invokeInternal(handler, {
      method: 'DELETE',
      path: '/demo-app/pg',
      actor: 'editor',
    })
    assert.equal(editorDel.status, 403)

    // 4. Paid owner provisions 1 GiB Pro DB & runs SQL & deletes
    ownerPlan = 'pro'
    const okProv = await invokeInternal(handler, {
      method: 'POST',
      path: '/demo-app/pg/provision',
      actor: 'owner',
      body: { preferredRegion: 'hk' },
    })
    assert.equal(okProv.status, 200)
    assert.equal(okProv.json.quotaUpgraded, false)
    assert.equal((okProv.json.database as { maxBytes: number }).maxBytes, SITE_PG_QUOTA_BYTES.pro)
    assert.equal((okProv.json.entitlement as { tierKey: string }).tierKey, 'pro')

    const okSql = await invokeInternal(handler, {
      method: 'POST',
      path: '/demo-app/pg/sql',
      actor: 'owner',
      body: { sql: 'SELECT $1::int AS n', params: [7] },
    })
    assert.equal(okSql.status, 200)
    assert.equal(
      (okSql.json.result as { rows: Array<{ sql: string }> }).rows[0]?.sql,
      'SELECT $1::int AS n',
    )

    const okDel = await invokeInternal(handler, {
      method: 'DELETE',
      path: '/demo-app/pg',
      actor: 'owner',
    })
    assert.equal(okDel.status, 200)
    assert.equal(okDel.json.deleted, true)

    // 5. Disabled pool returns 503 SITE_DB_POOL_DISABLED
    const disabledHandler = makeSitesInternalHandler({
      identityRepo: makeMockIdentityRepo(),
      sites: mockSites,
    })
    const disabledRes = await invokeInternal(disabledHandler, {
      method: 'GET',
      path: '/demo-app/pg',
      actor: 'owner',
    })
    assert.equal(disabledRes.status, 503)
    assert.equal((disabledRes.json.error as { code: string }).code, 'SITE_DB_POOL_DISABLED')
  })
})

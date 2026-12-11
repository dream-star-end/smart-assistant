import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { describe, test } from 'node:test'
import type { SiteDbAgentClient, SiteDbAgentEndpoint } from '../agentClient.js'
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
          rows: [{ host: ep.agentUrl, sql: input.sql }],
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
      async transferDump() {
        if (failTransfer)
          throw new SiteDbPoolError('HOST_UNREACHABLE', 'simulated network drop', 502)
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

    // Successful migration flips route to h2 & cleans source h1
    failTransfer = false
    const mig = await svc.migrateSiteDb(siteId, h2.id)
    assert.equal(mig.database.hostId, h2.id)
    assert.equal(mig.tableCount, 3)
    assert.equal(mig.sourceCleaned, true)
    assert.ok(deletedCalls.some((d) => d.url === 'https://10.0.0.1:18990'))

    // Runtime query now immediately routes to h2!
    const q2 = await svc.executeRuntimeQuery(siteId, { sql: 'SELECT 2' })
    assert.equal(q2.rows[0]?.host, 'https://10.0.0.2:18990')

    // Now drained h1 is empty and can be safely removed
    const rem = await svc.removeHost(h1.id)
    assert.equal(rem.removed, true)
  })
})

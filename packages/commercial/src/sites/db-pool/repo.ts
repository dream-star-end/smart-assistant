import type { Pool, PoolClient } from 'pg'
import type { NodeBackupStatus, NodeHealthReport } from '../db-agent/types.js'
import {
  type SiteDatabaseStatus,
  type SiteDbHostStatus,
  SiteDbPoolError,
  type StoredSiteDatabaseRow,
  type StoredSiteDbHostRow,
} from './types.js'

export interface OwnerQuotaScope {
  ownerId: number
  client: PoolClient
  repo: SiteDbPoolRepo
  databases: StoredSiteDatabaseRow[]
}

export interface SiteDbPoolRepo {
  withOwnerLock?<T>(siteId: string, run: (scope: OwnerQuotaScope) => Promise<T>): Promise<T>
  lockMigrationHosts?(sourceId: string, targetId: string): Promise<void>
  listHosts(): Promise<StoredSiteDbHostRow[]>
  getHostById(id: string): Promise<StoredSiteDbHostRow | null>
  createHost(input: {
    name: string
    region: string
    agentUrl: string
    agentSecretEnc: string
    tlsCertPem: string | null
    sshHost: string | null
    sshPort: number
    status: SiteDbHostStatus
    maxDatabases: number
    expiresAt: Date | null
    note: string | null
  }): Promise<StoredSiteDbHostRow>
  updateHostHealth(
    id: string,
    health: NodeHealthReport | null,
    errorMsg: string | null,
  ): Promise<StoredSiteDbHostRow | null>
  updateHostBackupStatus(id: string, backup: NodeBackupStatus): Promise<void>
  updateHostStatus(id: string, status: SiteDbHostStatus): Promise<StoredSiteDbHostRow | null>
  updateHostMeta(
    id: string,
    patch: {
      maxDatabases?: number
      expiresAt?: Date | null
      note?: string | null
      tlsCertPem?: string | null
      agentUrl?: string
      agentSecretEnc?: string
    },
  ): Promise<StoredSiteDbHostRow | null>
  deleteHost(id: string): Promise<boolean>
  pickHostForNewSite(preferredRegion?: string): Promise<StoredSiteDbHostRow | null>
  listDatabasesByHost(hostId: string): Promise<StoredSiteDatabaseRow[]>
  getSiteDatabase(siteId: string): Promise<StoredSiteDatabaseRow | null>
  getSiteDatabaseWithHost(
    siteId: string,
  ): Promise<{ db: StoredSiteDatabaseRow; host: StoredSiteDbHostRow } | null>
  insertSiteDatabase(input: {
    siteId: string
    hostId: string
    siteKey: string
    dbName: string
    roleName: string
    maxBytes: number
    sizeBytes: number
  }): Promise<StoredSiteDatabaseRow>
  updateSiteDatabaseStatus(siteId: string, status: SiteDatabaseStatus): Promise<void>
  updateSiteDatabaseQuota(siteId: string, maxBytes: number): Promise<StoredSiteDatabaseRow | null>
  updateSiteDatabaseHostAndSize(
    siteId: string,
    hostId: string,
    sizeBytes: number,
    status: SiteDatabaseStatus,
    expected: StoredSiteDatabaseRow,
  ): Promise<StoredSiteDatabaseRow | null>
  deleteSiteDatabase(siteId: string): Promise<boolean>
}

interface RawHostRow {
  id: string
  name: string
  region: string
  agent_url: string
  agent_secret_enc: string
  tls_cert_pem: string | null
  ssh_host: string | null
  ssh_port: number
  status: SiteDbHostStatus
  max_databases: number
  active_databases: string
  total_site_db_bytes: string
  disk_total_bytes: string | null
  disk_used_bytes: string | null
  disk_avail_bytes: string | null
  pg_version: string | null
  pg_ok: boolean
  pgbouncer_ok: boolean
  last_health_at: Date | null
  last_health_error: string | null
  last_backup_at: Date | null
  last_backup_ok: boolean | null
  backup_remote_configured: boolean
  expires_at: Date | null
  note: string | null
  created_at: Date
  updated_at: Date
}

interface RawDbRow {
  site_id: string
  site_slug?: string | null
  site_title?: string | null
  host_id: string
  host_name?: string | null
  host_region?: string | null
  site_key: string
  db_name: string
  role_name: string
  max_bytes: string
  size_bytes: string
  status: SiteDatabaseStatus
  created_at: Date
  updated_at: Date
}

function mapHostRow(r: RawHostRow): StoredSiteDbHostRow {
  return {
    id: r.id,
    name: r.name,
    region: r.region,
    agentUrl: r.agent_url,
    agentSecretEnc: r.agent_secret_enc,
    tlsCertPem: r.tls_cert_pem,
    sshHost: r.ssh_host,
    sshPort: Number(r.ssh_port || 22),
    status: r.status,
    maxDatabases: Number(r.max_databases || 100),
    activeDatabases: Number(r.active_databases || 0),
    totalSiteDbBytes: Number(r.total_site_db_bytes || 0),
    diskTotalBytes: r.disk_total_bytes !== null ? Number(r.disk_total_bytes) : null,
    diskUsedBytes: r.disk_used_bytes !== null ? Number(r.disk_used_bytes) : null,
    diskAvailBytes: r.disk_avail_bytes !== null ? Number(r.disk_avail_bytes) : null,
    pgVersion: r.pg_version,
    pgOk: Boolean(r.pg_ok),
    pgbouncerOk: Boolean(r.pgbouncer_ok),
    lastHealthAt: r.last_health_at,
    lastHealthError: r.last_health_error,
    lastBackupAt: r.last_backup_at,
    lastBackupOk: r.last_backup_ok,
    backupRemoteConfigured: Boolean(r.backup_remote_configured),
    expiresAt: r.expires_at,
    note: r.note,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function mapDbRow(r: RawDbRow): StoredSiteDatabaseRow {
  return {
    siteId: r.site_id,
    ...(r.site_slug ? { siteSlug: r.site_slug } : {}),
    ...(r.site_title ? { siteTitle: r.site_title } : {}),
    hostId: r.host_id,
    ...(r.host_name ? { hostName: r.host_name } : {}),
    ...(r.host_region ? { hostRegion: r.host_region } : {}),
    siteKey: r.site_key,
    dbName: r.db_name,
    roleName: r.role_name,
    maxBytes: Number(r.max_bytes || 0),
    sizeBytes: Number(r.size_bytes || 0),
    status: r.status,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

const HOST_SELECT_SQL = `
  SELECT
    h.*,
    COALESCE(agg.db_count, 0)::text AS active_databases,
    COALESCE(agg.total_bytes, 0)::text AS total_site_db_bytes
  FROM site_db_hosts h
  LEFT JOIN (
    SELECT host_id, COUNT(*)::bigint AS db_count, COALESCE(SUM(size_bytes), 0)::bigint AS total_bytes
    FROM site_databases
    GROUP BY host_id
  ) agg ON agg.host_id = h.id
`

// Keep all catalog queries on the lock holder: no nested pool checkout under load.
export function createPgSiteDbPoolRepo(
  root: Pool,
  pool: Pick<Pool, 'query'> = root,
): SiteDbPoolRepo {
  async function withOwnerLock<T>(siteId: string, run: (scope: OwnerQuotaScope) => Promise<T>) {
    const client = await root.connect()
    let broken = false
    try {
      await client.query('BEGIN')
      await client.query("SET LOCAL lock_timeout = '4s'")
      const { rows } = await client.query<{ user_id: string }>(
        'SELECT user_id FROM user_sites WHERE id = $1 FOR SHARE',
        [siteId],
      )
      const ownerId = Number(rows[0]?.user_id)
      if (!Number.isSafeInteger(ownerId) || ownerId <= 0)
        throw new SiteDbPoolError('SITE_DB_NOT_PROVISIONED', '找不到站点所有者', 404)
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('site-pg-owner:' || $1::text, 0))",
        [ownerId],
      )
      // Fresh READ COMMITTED snapshot after the preceding owner operation committed.
      const owned = await client.query<RawDbRow>(
        'SELECT d.* FROM site_databases d JOIN user_sites s ON s.id = d.site_id WHERE s.user_id = $1',
        [ownerId],
      )
      const result = await run({
        ownerId,
        client,
        repo: createPgSiteDbPoolRepo(root, client),
        databases: owned.rows.map(mapDbRow),
      })
      await client.query('COMMIT')
      return result
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {
        broken = true
      })
      if ((err as { code?: string })?.code === '55P03')
        throw new SiteDbPoolError('TIMEOUT', '共享云端数据库繁忙，请稍后重试', 503)
      throw err
    } finally {
      client.release(broken)
    }
  }

  return {
    withOwnerLock,
    async lockMigrationHosts(sourceId, targetId) {
      // Only called on the owner transaction's client. Stable ordering also
      // serializes competing final slot checks for different site owners.
      await pool.query(
        'SELECT id FROM site_db_hosts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
        [[sourceId, targetId]],
      )
    },
    async listHosts() {
      const { rows } = await pool.query<RawHostRow>(`${HOST_SELECT_SQL} ORDER BY h.created_at ASC`)
      return rows.map(mapHostRow)
    },

    async getHostById(id) {
      const { rows } = await pool.query<RawHostRow>(`${HOST_SELECT_SQL} WHERE h.id = $1`, [id])
      return rows[0] ? mapHostRow(rows[0]) : null
    },

    async createHost(input) {
      try {
        const { rows } = await pool.query<{ id: string }>(
          `INSERT INTO site_db_hosts (
             name, region, agent_url, agent_secret_enc, tls_cert_pem, ssh_host, ssh_port,
             status, max_databases, expires_at, note
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           RETURNING id`,
          [
            input.name,
            input.region,
            input.agentUrl,
            input.agentSecretEnc,
            input.tlsCertPem,
            input.sshHost,
            input.sshPort,
            input.status,
            input.maxDatabases,
            input.expiresAt,
            input.note,
          ],
        )
        const created = await this.getHostById(rows[0]!.id)
        if (!created) throw new SiteDbPoolError('INTERNAL', '创建节点后无法回读', 500)
        return created
      } catch (err) {
        const pgCode = (err as { code?: string })?.code
        if (pgCode === '23505') {
          throw new SiteDbPoolError('CONFLICT', `节点名称 ${input.name} 已存在`, 409)
        }
        throw err
      }
    },

    async updateHostHealth(id, health, errorMsg) {
      if (health) {
        await pool.query(
          `UPDATE site_db_hosts
           SET pg_version = $2,
               pg_ok = $3,
               pgbouncer_ok = $4,
               disk_total_bytes = $5,
               disk_used_bytes = $6,
               disk_avail_bytes = $7,
               last_health_at = NOW(),
               last_health_error = $8,
               last_backup_at = COALESCE($9::timestamptz, last_backup_at),
               last_backup_ok = COALESCE($10, last_backup_ok),
               backup_remote_configured = COALESCE($11, backup_remote_configured),
               updated_at = NOW()
           WHERE id = $1`,
          [
            id,
            health.pgVersion,
            health.pgOk,
            health.pgbouncerOk,
            health.disk?.totalBytes ?? null,
            health.disk?.usedBytes ?? null,
            health.disk?.availBytes ?? null,
            errorMsg,
            health.backup?.lastRunAt ?? null,
            health.backup?.ok ?? null,
            health.backup?.remoteConfigured ?? null,
          ],
        )
      } else {
        await pool.query(
          `UPDATE site_db_hosts
           SET pg_ok = FALSE,
               pgbouncer_ok = FALSE,
               last_health_at = NOW(),
               last_health_error = $2,
               updated_at = NOW()
           WHERE id = $1`,
          [id, errorMsg],
        )
      }
      return this.getHostById(id)
    },

    async updateHostBackupStatus(id, backup) {
      await pool.query(
        `UPDATE site_db_hosts
         SET last_backup_at = COALESCE($2::timestamptz, NOW()),
             last_backup_ok = $3,
             backup_remote_configured = $4,
             updated_at = NOW()
         WHERE id = $1`,
        [id, backup.lastRunAt, backup.ok, backup.remoteConfigured],
      )
    },

    async updateHostStatus(id, status) {
      const { rowCount } = await pool.query(
        'UPDATE site_db_hosts SET status = $2, updated_at = NOW() WHERE id = $1',
        [id, status],
      )
      if (!rowCount) return null
      return this.getHostById(id)
    },

    async updateHostMeta(id, patch) {
      const cur = await this.getHostById(id)
      if (!cur) return null
      await pool.query(
        `UPDATE site_db_hosts
         SET max_databases = $2,
             expires_at = $3,
             note = $4,
             tls_cert_pem = $5,
             agent_url = $6,
             agent_secret_enc = $7,
             updated_at = NOW()
         WHERE id = $1`,
        [
          id,
          patch.maxDatabases ?? cur.maxDatabases,
          patch.expiresAt !== undefined ? patch.expiresAt : cur.expiresAt,
          patch.note !== undefined ? patch.note : cur.note,
          patch.tlsCertPem !== undefined ? patch.tlsCertPem : cur.tlsCertPem,
          patch.agentUrl ?? cur.agentUrl,
          patch.agentSecretEnc ?? cur.agentSecretEnc,
        ],
      )
      return this.getHostById(id)
    },

    async deleteHost(id) {
      try {
        const { rowCount } = await pool.query('DELETE FROM site_db_hosts WHERE id = $1', [id])
        return Boolean(rowCount && rowCount > 0)
      } catch (err) {
        if ((err as { code?: string })?.code === '23503') {
          throw new SiteDbPoolError(
            'HOST_NOT_EMPTY',
            '该节点上仍有未迁出的站点数据库，无法删除',
            409,
          )
        }
        throw err
      }
    },

    async pickHostForNewSite(preferredRegion) {
      const { rows } = await pool.query<RawHostRow>(
        `${HOST_SELECT_SQL}
         WHERE h.status = 'ready'
           AND COALESCE(agg.db_count, 0) < h.max_databases
         ORDER BY
           CASE WHEN $1::text IS NOT NULL AND h.region = $1 THEN 0 ELSE 1 END ASC,
           CASE WHEN h.pg_ok AND h.pgbouncer_ok THEN 0 ELSE 1 END ASC,
           COALESCE(agg.db_count, 0) ASC,
           COALESCE(h.disk_avail_bytes, 0) DESC
         LIMIT 1`,
        [preferredRegion ?? null],
      )
      return rows[0] ? mapHostRow(rows[0]) : null
    },

    async listDatabasesByHost(hostId) {
      const { rows } = await pool.query<RawDbRow>(
        `SELECT d.*, s.slug AS site_slug, s.title AS site_title, h.name AS host_name, h.region AS host_region
         FROM site_databases d
         JOIN site_db_hosts h ON h.id = d.host_id
         LEFT JOIN user_sites s ON s.id = d.site_id
         WHERE d.host_id = $1
         ORDER BY d.created_at DESC`,
        [hostId],
      )
      return rows.map(mapDbRow)
    },

    async getSiteDatabase(siteId) {
      const { rows } = await pool.query<RawDbRow>(
        `SELECT d.*, s.slug AS site_slug, s.title AS site_title, h.name AS host_name, h.region AS host_region
         FROM site_databases d
         JOIN site_db_hosts h ON h.id = d.host_id
         LEFT JOIN user_sites s ON s.id = d.site_id
         WHERE d.site_id = $1`,
        [siteId],
      )
      return rows[0] ? mapDbRow(rows[0]) : null
    },

    async getSiteDatabaseWithHost(siteId) {
      const db = await this.getSiteDatabase(siteId)
      if (!db) return null
      const host = await this.getHostById(db.hostId)
      if (!host) return null
      return { db, host }
    },

    async insertSiteDatabase(input) {
      await pool.query(
        `INSERT INTO site_databases (site_id, host_id, site_key, db_name, role_name, max_bytes, size_bytes, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'active')
         ON CONFLICT (site_id) DO UPDATE
           SET host_id = EXCLUDED.host_id,
               max_bytes = EXCLUDED.max_bytes,
               size_bytes = EXCLUDED.size_bytes,
               status = 'active',
               updated_at = NOW()`,
        [
          input.siteId,
          input.hostId,
          input.siteKey,
          input.dbName,
          input.roleName,
          input.maxBytes,
          input.sizeBytes,
        ],
      )
      const row = await this.getSiteDatabase(input.siteId)
      if (!row) throw new SiteDbPoolError('INTERNAL', '站点库登记后无法回读', 500)
      return row
    },

    async updateSiteDatabaseStatus(siteId, status) {
      await pool.query(
        'UPDATE site_databases SET status = $2, updated_at = NOW() WHERE site_id = $1',
        [siteId, status],
      )
    },

    async updateSiteDatabaseQuota(siteId, maxBytes) {
      const { rowCount } = await pool.query(
        `UPDATE site_databases
         SET max_bytes = $2, updated_at = NOW()
         WHERE site_id = $1`,
        [siteId, maxBytes],
      )
      if (!rowCount) return null
      return this.getSiteDatabase(siteId)
    },

    async updateSiteDatabaseHostAndSize(siteId, hostId, sizeBytes, status, expected) {
      const { rowCount } = await pool.query(
        `UPDATE site_databases
         SET host_id = $2, size_bytes = $3, status = $4, updated_at = NOW()
         WHERE site_id = $1 AND host_id = $5 AND status = $6 AND site_key = $7 AND max_bytes = $8`,
        [
          siteId,
          hostId,
          sizeBytes,
          status,
          expected.hostId,
          expected.status,
          expected.siteKey,
          expected.maxBytes,
        ],
      )
      if (rowCount !== 1) return null
      return this.getSiteDatabase(siteId)
    },

    async deleteSiteDatabase(siteId) {
      const { rowCount } = await pool.query('DELETE FROM site_databases WHERE site_id = $1', [
        siteId,
      ])
      return Boolean(rowCount && rowCount > 0)
    },
  }
}

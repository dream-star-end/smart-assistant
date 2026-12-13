import type { NodeBackupStatus, SiteSqlQueryResult, SiteSqlTxResult } from '../db-agent/types.js'
import {
  type SiteDbAgentClient,
  type SiteDbAgentEndpoint,
  createSiteDbAgentClient,
} from './agentClient.js'
import type { SitePgQuotaEntitlement } from './quotaPolicy.js'
import type { OwnerQuotaScope, SiteDbPoolRepo } from './repo.js'
import {
  type AddSiteDbHostInput,
  type ProvisionSiteDbResult,
  type SiteDatabaseDto,
  type SiteDbHostDto,
  type SiteDbHostStatus,
  SiteDbPoolError,
  type SitePgOverviewDto,
  type StoredSiteDatabaseRow,
  type StoredSiteDbHostRow,
  type UpdateSiteDbHostMetaInput,
  decryptHostSecret,
  encryptHostSecret,
  siteKeyFromSiteId,
  toSiteDatabaseDto,
  toSiteDbHostDto,
  validateAgentUrl,
  validateHostName,
  validateHostRegion,
} from './types.js'

function quotaExceeded(): SiteDbPoolError {
  return new SiteDbPoolError(
    'QUOTA_EXCEEDED',
    '该账户所有站点共享的 PostgreSQL 空间不足，请释放空间或升级套餐',
    413,
  )
}

function withUsage(plan: SitePgQuotaEntitlement, usedBytes: number, siteCount: number) {
  return {
    ...plan,
    sharedUsage: { usedBytes, siteCount, remainingBytes: Math.max(0, plan.maxBytes - usedBytes) },
  }
}

const ROUTE_CACHE_TTL_MS = 2_000
const DEFAULT_SITE_QUOTA_BYTES = 1024 * 1024 * 1024 // 1 GiB
export const OWNER_USAGE_CACHE_TTL_MS = 5_000
export const OWNER_USAGE_CACHE_MIN_REMAINING_BYTES = 32 * 1024 * 1024 // 32 MiB

const PG_READONLY_LEADING_RE = /^(?:SELECT|WITH|SHOW|EXPLAIN)\b/i
const PG_WRITE_OR_LOCK_KEYWORD_RE =
  /\b(?:INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|COPY|GRANT|REVOKE|VACUUM|ANALYZE|REINDEX|CALL|DO|INTO|LOCK|EXECUTE|REFRESH|NEXTVAL|SETVAL|SET_CONFIG|LO_CREATE|LO_IMPORT|LO_UNLINK|LO_PUT|LO_FROM_BYTEA)\b/i
const PG_ROW_LOCK_CLAUSE_RE = /\bFOR\s+(?:(?:NO\s+KEY\s+)?UPDATE|(?:KEY\s+)?SHARE)\b/i

function isIdentChar(ch: string | undefined): boolean {
  if (!ch) return false
  const code = ch.charCodeAt(0)
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 36 // $
  )
}

function matchDollarQuoteTag(sql: string, start: number): string | null {
  if (sql[start] !== '$') return null
  let i = start + 1
  if (sql[i] === '$') return '$$'
  if (i >= sql.length) return null
  const first = sql.charCodeAt(i)
  const isFirstValid = (first >= 65 && first <= 90) || (first >= 97 && first <= 122) || first === 95
  if (!isFirstValid) return null
  i += 1
  while (i < sql.length) {
    const c = sql.charCodeAt(i)
    if (c === 36) return sql.slice(start, i + 1)
    const isBodyValid =
      (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95
    if (!isBodyValid) return null
    i += 1
  }
  return null
}

/**
 * Strip PostgreSQL comments, string literals, dollar-quoted strings, and
 * double-quoted identifiers. Returns `null` on any unterminated construct or
 * ambiguous backslash-quote escape so callers fail closed.
 */
function stripPgSqlCommentsAndLiterals(sql: string): string | null {
  let out = ''
  let i = 0
  const n = sql.length

  while (i < n) {
    const ch = sql[i]!
    const next = sql[i + 1]

    // Line comment: -- ...\n
    if (ch === '-' && next === '-') {
      i += 2
      while (i < n && sql[i] !== '\n') i += 1
      out += ' '
      continue
    }

    // Nested block comment: /* ... /* ... */ ... */
    if (ch === '/' && next === '*') {
      let depth = 1
      i += 2
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1
          i += 2
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1
          i += 2
        } else {
          i += 1
        }
      }
      if (depth !== 0) return null
      out += ' '
      continue
    }

    // Escape string literal: E'...' / e'...'
    if ((ch === 'e' || ch === 'E') && next === "'" && !isIdentChar(sql[i - 1])) {
      i += 2
      let closed = false
      while (i < n) {
        if (sql[i] === '\\') {
          if (i + 1 >= n) return null
          i += 2
        } else if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2
          } else {
            i += 1
            closed = true
            break
          }
        } else {
          i += 1
        }
      }
      if (!closed) return null
      out += ' '
      continue
    }

    // Standard single-quoted string literal: '...'
    if (ch === "'") {
      i += 1
      let closed = false
      while (i < n) {
        if (sql[i] === '\\' && sql[i + 1] === "'") {
          // Fail closed on ambiguous backslash-quote inside plain string
          return null
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2
          } else {
            i += 1
            closed = true
            break
          }
        } else {
          i += 1
        }
      }
      if (!closed) return null
      out += ' '
      continue
    }

    // Double-quoted identifier: "..."
    if (ch === '"') {
      i += 1
      let closed = false
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2
          } else {
            i += 1
            closed = true
            break
          }
        } else {
          i += 1
        }
      }
      if (!closed) return null
      out += ' __ident__ '
      continue
    }

    // Dollar-quoted string literal: $$...$$ or $tag$...$tag$
    if (ch === '$') {
      const tag = matchDollarQuoteTag(sql, i)
      if (tag) {
        const endIdx = sql.indexOf(tag, i + tag.length)
        if (endIdx === -1) return null
        i = endIdx + tag.length
        out += ' '
        continue
      }
    }

    out += ch
    i += 1
  }

  return out
}

/**
 * Strict, fail-closed detector for single-statement read-only PostgreSQL SQL.
 * Any uncertainty returns `false` so the query takes the serialized owner-lock path.
 * Even when `true`, the agent executes inside `BEGIN TRANSACTION READ ONLY` so
 * PostgreSQL itself rejects any hidden write side-effects in user functions.
 */
export function isProvablyReadOnlyPgSql(sql: unknown): boolean {
  if (typeof sql !== 'string') return false
  const stripped = stripPgSqlCommentsAndLiterals(sql)
  if (stripped === null) return false
  const trimmed = stripped.trim()
  if (!trimmed) return false
  const single = trimmed.endsWith(';') ? trimmed.slice(0, -1).trimEnd() : trimmed
  if (!single || single.includes(';')) return false
  if (!PG_READONLY_LEADING_RE.test(single)) return false
  if (PG_WRITE_OR_LOCK_KEYWORD_RE.test(single)) return false
  if (PG_ROW_LOCK_CLAUSE_RE.test(single)) return false
  return true
}

function ownerTopologyKey(databases: StoredSiteDatabaseRow[]): string {
  return databases
    .map((db) => `${db.siteId}:${db.hostId}:${db.siteKey}`)
    .sort()
    .join('|')
}

interface CachedSiteRoute {
  expiresAtMs: number
  db: StoredSiteDatabaseRow
  endpoint: SiteDbAgentEndpoint
}

interface CachedOwnerUsage {
  expiresAtMs: number
  topologyKey: string
  sizes: Map<string, number>
  dirtySiteId: string | null
}

export interface SiteDbPoolServiceDeps {
  repo: SiteDbPoolRepo
  masterSecret: string
  agentClient?: SiteDbAgentClient
  ownerUsageCacheTtlMs?: number
  resolveUserQuota?: (
    userId: number,
    runner?: OwnerQuotaScope['client'],
  ) => Promise<SitePgQuotaEntitlement>
}

export class SiteDbPoolService {
  private readonly repo: SiteDbPoolRepo
  private readonly masterSecret: string
  private readonly client: SiteDbAgentClient
  private readonly ownerUsageCacheTtlMs: number
  private readonly resolveUserQuota?: (
    userId: number,
    runner?: OwnerQuotaScope['client'],
  ) => Promise<SitePgQuotaEntitlement>
  private readonly routeCache = new Map<string, CachedSiteRoute>()
  private readonly ownerUsageCache = new Map<number, CachedOwnerUsage>()

  constructor(deps: SiteDbPoolServiceDeps) {
    this.repo = deps.repo
    this.masterSecret = deps.masterSecret
    this.client = deps.agentClient ?? createSiteDbAgentClient()
    this.ownerUsageCacheTtlMs = deps.ownerUsageCacheTtlMs ?? OWNER_USAGE_CACHE_TTL_MS
    this.resolveUserQuota = deps.resolveUserQuota
  }

  private toEndpoint(host: StoredSiteDbHostRow): SiteDbAgentEndpoint {
    return {
      agentUrl: host.agentUrl,
      agentSecret: decryptHostSecret(this.masterSecret, host.agentSecretEnc),
      tlsCertPem: host.tlsCertPem,
    }
  }

  private invalidateOwnerUsage(ownerId: number): void {
    this.ownerUsageCache.delete(ownerId)
  }

  private invalidateOwnerUsageBySite(siteId: string): void {
    for (const [ownerId, entry] of this.ownerUsageCache) {
      if (entry.sizes.has(siteId)) {
        this.ownerUsageCache.delete(ownerId)
      }
    }
  }

  private invalidateRoute(siteId: string): void {
    this.routeCache.delete(siteId)
    this.invalidateOwnerUsageBySite(siteId)
  }

  private async resolveRuntimeRoute(siteId: string): Promise<CachedSiteRoute> {
    const now = Date.now()
    const hit = this.routeCache.get(siteId)
    if (hit && hit.expiresAtMs > now) return hit
    const found = await this.repo.getSiteDatabaseWithHost(siteId)
    if (!found) {
      throw new SiteDbPoolError(
        'SITE_DB_NOT_PROVISIONED',
        '该站点尚未开通云端 PostgreSQL，请先在站点「数据库」页一键升级',
        404,
      )
    }
    const entry: CachedSiteRoute = {
      expiresAtMs: now + ROUTE_CACHE_TTL_MS,
      db: found.db,
      endpoint: this.toEndpoint(found.host),
    }
    this.routeCache.set(siteId, entry)
    return entry
  }

  // ─── Admin Host Pool Lifecycle ───────────────────────────────────

  async listHosts(): Promise<SiteDbHostDto[]> {
    const rows = await this.repo.listHosts()
    return rows.map(toSiteDbHostDto)
  }

  async addHost(input: AddSiteDbHostInput): Promise<SiteDbHostDto> {
    const name = validateHostName(input.name)
    const region = validateHostRegion(input.region)
    const agentUrl = validateAgentUrl(input.agentUrl)
    const secret = typeof input.agentSecret === 'string' ? input.agentSecret.trim() : ''
    if (secret.length < 32) {
      throw new SiteDbPoolError('INVALID_INPUT', 'agentSecret 至少需要 32 位字符', 400)
    }
    const tlsCertPem =
      typeof input.tlsCertPem === 'string' && input.tlsCertPem.trim()
        ? input.tlsCertPem.trim()
        : null
    const sshHost =
      typeof input.sshHost === 'string' && input.sshHost.trim()
        ? input.sshHost.trim().slice(0, 255)
        : null
    const sshPort =
      typeof input.sshPort === 'number' &&
      Number.isInteger(input.sshPort) &&
      input.sshPort >= 1 &&
      input.sshPort <= 65535
        ? input.sshPort
        : 22
    const maxDatabases =
      typeof input.maxDatabases === 'number' && Number.isFinite(input.maxDatabases)
        ? Math.max(1, Math.min(5000, Math.trunc(input.maxDatabases)))
        : 100
    const expiresAt =
      typeof input.expiresAt === 'string' && input.expiresAt.trim()
        ? new Date(input.expiresAt.trim())
        : null
    if (expiresAt && Number.isNaN(expiresAt.getTime())) {
      throw new SiteDbPoolError('INVALID_INPUT', 'expiresAt 时间格式非法', 400)
    }
    const note =
      typeof input.note === 'string' && input.note.trim() ? input.note.trim().slice(0, 500) : null

    // Probe before persisting unless explicitly skipped
    let initialHealth = null
    if (!input.skipInitialProbe) {
      initialHealth = await this.client.getHealth({ agentUrl, agentSecret: secret, tlsCertPem })
      if (!initialHealth.ok) {
        throw new SiteDbPoolError(
          'HOST_UNREACHABLE',
          `节点健康探活未通过 (pgOk=${initialHealth.pgOk}, pgbouncerOk=${initialHealth.pgbouncerOk})`,
          502,
        )
      }
    }

    const created = await this.repo.createHost({
      name,
      region,
      agentUrl,
      agentSecretEnc: encryptHostSecret(this.masterSecret, secret),
      tlsCertPem,
      sshHost,
      sshPort,
      status: 'ready',
      maxDatabases,
      expiresAt,
      note,
    })

    if (initialHealth) {
      const updated = await this.repo.updateHostHealth(created.id, initialHealth, null)
      if (updated) return toSiteDbHostDto(updated)
    }
    return toSiteDbHostDto(created)
  }

  async probeHost(hostId: string): Promise<SiteDbHostDto> {
    const host = await this.repo.getHostById(hostId)
    if (!host) throw new SiteDbPoolError('NOT_FOUND', '数据库节点不存在', 404)
    try {
      const health = await this.client.getHealth(this.toEndpoint(host))
      const updated = await this.repo.updateHostHealth(
        host.id,
        health,
        health.ok ? null : 'PostgreSQL 或 PgBouncer 探活异常',
      )
      return toSiteDbHostDto(updated ?? host)
    } catch (err) {
      const msg = err instanceof Error ? err.message : '探活失败'
      const updated = await this.repo.updateHostHealth(host.id, null, msg.slice(0, 400))
      return toSiteDbHostDto(updated ?? host)
    }
  }

  async setHostStatus(hostId: string, status: SiteDbHostStatus): Promise<SiteDbHostDto> {
    const updated = await this.repo.updateHostStatus(hostId, status)
    if (!updated) throw new SiteDbPoolError('NOT_FOUND', '数据库节点不存在', 404)
    return toSiteDbHostDto(updated)
  }

  async updateHostMeta(hostId: string, input: UpdateSiteDbHostMetaInput): Promise<SiteDbHostDto> {
    const patch: Parameters<SiteDbPoolRepo['updateHostMeta']>[1] = {}
    if (input.maxDatabases !== undefined) {
      patch.maxDatabases = Math.max(1, Math.min(5000, Math.trunc(input.maxDatabases)))
    }
    if (input.expiresAt !== undefined) {
      if (input.expiresAt === null || input.expiresAt === '') {
        patch.expiresAt = null
      } else {
        const d = new Date(input.expiresAt)
        if (Number.isNaN(d.getTime())) {
          throw new SiteDbPoolError('INVALID_INPUT', 'expiresAt 时间格式非法', 400)
        }
        patch.expiresAt = d
      }
    }
    if (input.note !== undefined) {
      patch.note = input.note ? input.note.trim().slice(0, 500) : null
    }
    if (input.tlsCertPem !== undefined) {
      patch.tlsCertPem = input.tlsCertPem ? input.tlsCertPem.trim() : null
    }
    if (input.agentUrl !== undefined) {
      patch.agentUrl = validateAgentUrl(input.agentUrl)
    }
    if (input.agentSecret !== undefined) {
      const s = input.agentSecret.trim()
      if (s.length < 32)
        throw new SiteDbPoolError('INVALID_INPUT', 'agentSecret 至少需要 32 位字符', 400)
      patch.agentSecretEnc = encryptHostSecret(this.masterSecret, s)
    }
    const updated = await this.repo.updateHostMeta(hostId, patch)
    if (!updated) throw new SiteDbPoolError('NOT_FOUND', '数据库节点不存在', 404)
    this.routeCache.clear()
    this.ownerUsageCache.clear()
    return toSiteDbHostDto(updated)
  }

  async removeHost(hostId: string): Promise<{ removed: boolean }> {
    const host = await this.repo.getHostById(hostId)
    if (!host) throw new SiteDbPoolError('NOT_FOUND', '数据库节点不存在', 404)
    if (host.status === 'ready') {
      throw new SiteDbPoolError('CONFLICT', '请先将节点设为 draining（停止接新站）后再删除', 409)
    }
    if (host.activeDatabases > 0) {
      throw new SiteDbPoolError(
        'HOST_NOT_EMPTY',
        `该节点仍有 ${host.activeDatabases} 个托管站点库，请先迁移或清理后再删除`,
        409,
      )
    }
    const removed = await this.repo.deleteHost(hostId)
    this.routeCache.clear()
    this.ownerUsageCache.clear()
    return { removed }
  }

  async listHostDatabases(hostId: string): Promise<SiteDatabaseDto[]> {
    const host = await this.repo.getHostById(hostId)
    if (!host) throw new SiteDbPoolError('NOT_FOUND', '数据库节点不存在', 404)
    const rows = await this.repo.listDatabasesByHost(hostId)
    return rows.map(toSiteDatabaseDto)
  }

  async triggerHostBackup(hostId: string): Promise<NodeBackupStatus> {
    const host = await this.repo.getHostById(hostId)
    if (!host) throw new SiteDbPoolError('NOT_FOUND', '数据库节点不存在', 404)
    const status = await this.client.triggerBackup(this.toEndpoint(host))
    await this.repo.updateHostBackupStatus(host.id, status)
    return status
  }

  // ─── Per-Site DB Provisioning & Cross-Host Live Migration ────────

  // size_bytes in the registry is only a creation/migration snapshot. Match live
  // agent measurements by BOTH host and site key, never sum another user's DBs.
  private async ownerUsage(
    scope: OwnerQuotaScope,
    opts?: { allowCache?: boolean; targetSiteId?: string },
  ) {
    if (!this.resolveUserQuota) throw new SiteDbPoolError('INTERNAL', '未配置账户额度', 503)
    const plan = await this.resolveUserQuota(scope.ownerId, scope.client)
    const topologyKey = ownerTopologyKey(scope.databases)
    const now = Date.now()

    if (opts?.allowCache && this.ownerUsageCacheTtlMs > 0) {
      const hit = this.ownerUsageCache.get(scope.ownerId)
      if (
        hit &&
        hit.expiresAtMs > now &&
        hit.topologyKey === topologyKey &&
        (!opts.targetSiteId ||
          (hit.sizes.has(opts.targetSiteId) &&
            (hit.dirtySiteId === null || hit.dirtySiteId === opts.targetSiteId)))
      ) {
        const used = [...hit.sizes.values()].reduce((a, b) => a + b, 0)
        const remainingBytes = Math.max(0, plan.maxBytes - used)
        if (remainingBytes >= OWNER_USAGE_CACHE_MIN_REMAINING_BYTES) {
          return {
            sizes: new Map(hit.sizes),
            entitlement: withUsage(plan, used, hit.sizes.size),
          }
        }
      }
    }

    const sizes = new Map<string, number>()
    const hosts = new Set(scope.databases.map((db) => db.hostId))
    await Promise.all(
      [...hosts].map(async (hostId) => {
        const host = await scope.repo.getHostById(hostId)
        if (!host) throw new SiteDbPoolError('HOST_UNREACHABLE', '无法定位数据库节点', 503)
        const info = await this.client.listDbs(this.toEndpoint(host))
        const live = new Map(info.map((row) => [row.siteId, row.sizeBytes]))
        for (const db of scope.databases) {
          if (db.hostId !== hostId) continue
          const size = live.get(db.siteKey)
          if (size === undefined || !Number.isSafeInteger(size) || size < 0)
            throw new SiteDbPoolError('HOST_UNREACHABLE', '无法核实共享存储用量，请稍后重试', 503)
          sizes.set(db.siteId, size)
        }
      }),
    )
    const used = [...sizes.values()].reduce((a, b) => a + b, 0)
    if (this.ownerUsageCacheTtlMs > 0) {
      this.ownerUsageCache.set(scope.ownerId, {
        expiresAtMs: Date.now() + this.ownerUsageCacheTtlMs,
        topologyKey,
        sizes: new Map(sizes),
        dirtySiteId: null,
      })
    }
    return { sizes, entitlement: withUsage(plan, used, sizes.size) }
  }

  async getSitePgOverview(siteId: string, userId?: number): Promise<SitePgOverviewDto> {
    if (this.repo.withOwnerLock) {
      return this.repo.withOwnerLock(siteId, async (scope) => {
        const existing = await scope.repo.getSiteDatabase(siteId)
        const poolAvailable = Boolean(existing || (await scope.repo.pickHostForNewSite()))
        const database = existing ? toSiteDatabaseDto(existing) : null
        const result = { poolAvailable, provisioned: Boolean(existing), database }
        // A collaborator may see this DB but not the owner's other sites or plan.
        if (scope.ownerId !== userId) return result
        const { sizes, entitlement } = await this.ownerUsage(scope)
        if (database) database.sizeBytes = sizes.get(siteId) ?? database.sizeBytes
        return {
          ...result,
          entitlement,
          canSyncQuota: Boolean(existing && entitlement.maxBytes > existing.maxBytes),
        }
      })
    }
    const [existing, candidate, entitlement] = await Promise.all([
      this.repo.getSiteDatabase(siteId),
      this.repo.pickHostForNewSite(),
      userId !== undefined && this.resolveUserQuota
        ? this.resolveUserQuota(userId)
        : Promise.resolve(undefined),
    ])
    const canSyncQuota = Boolean(
      existing && entitlement && entitlement.eligible && entitlement.maxBytes > existing.maxBytes,
    )
    return {
      poolAvailable: Boolean(existing || candidate),
      provisioned: Boolean(existing),
      database: existing ? toSiteDatabaseDto(existing) : null,
      ...(entitlement ? { entitlement, canSyncQuota } : {}),
    }
  }

  async provisionSiteDbWithEntitlement(
    siteId: string,
    opts?: { preferredRegion?: string; maxBytes?: number; userId?: number },
  ): Promise<ProvisionSiteDbResult> {
    if (this.repo.withOwnerLock) {
      return this.repo.withOwnerLock(siteId, async (scope) => {
        if (opts?.userId !== undefined && opts.userId !== scope.ownerId)
          throw new SiteDbPoolError('INVALID_INPUT', '仅站点所有者可以开通数据库', 403)
        const { entitlement, sizes } = await this.ownerUsage(scope)
        const out = await this.provisionLocked(scope.repo, siteId, opts, entitlement)
        this.invalidateOwnerUsage(scope.ownerId)
        const previous = sizes.get(siteId)
        if (previous === undefined) {
          out.entitlement = withUsage(
            entitlement,
            entitlement.sharedUsage.usedBytes + out.database.sizeBytes,
            sizes.size + 1,
          )
        } else {
          out.database.sizeBytes = previous
        }
        return out
      })
    }
    const entitlement =
      opts?.userId !== undefined && this.resolveUserQuota
        ? await this.resolveUserQuota(opts.userId)
        : undefined
    return this.provisionLocked(this.repo, siteId, opts, entitlement)
  }

  private async provisionLocked(
    repo: SiteDbPoolRepo,
    siteId: string,
    opts?: { preferredRegion?: string; maxBytes?: number; userId?: number },
    entitlement?: SitePgQuotaEntitlement,
  ): Promise<ProvisionSiteDbResult> {
    if (entitlement && !entitlement.eligible)
      throw new SiteDbPoolError(
        'PLAN_UPGRADE_REQUIRED',
        '云端 PostgreSQL 为会员专属能力，请先升级至 Lite 或以上会员',
        403,
      )
    const existing = await repo.getSiteDatabase(siteId)
    const desiredMaxBytes = entitlement?.maxBytes ?? opts?.maxBytes

    if (existing) {
      if (desiredMaxBytes !== undefined && desiredMaxBytes > existing.maxBytes) {
        const found = await repo.getSiteDatabaseWithHost(siteId)
        if (!found) {
          throw new SiteDbPoolError('INTERNAL', '无法定位站点数据库所在节点', 500)
        }
        const synced = await this.client.createDb(this.toEndpoint(found.host), {
          siteId: found.db.siteKey,
          maxBytes: desiredMaxBytes,
        })
        const effectiveMaxBytes = synced.maxBytes || desiredMaxBytes
        const updated = await repo.updateSiteDatabaseQuota(siteId, effectiveMaxBytes)
        this.invalidateRoute(siteId)
        return {
          database: toSiteDatabaseDto(updated ?? { ...existing, maxBytes: effectiveMaxBytes }),
          ...(entitlement ? { entitlement } : {}),
          quotaUpgraded: true,
        }
      }
      return {
        database: toSiteDatabaseDto(existing),
        ...(entitlement ? { entitlement } : {}),
        quotaUpgraded: false,
      }
    }

    const remaining = entitlement?.sharedUsage?.remainingBytes
    if (remaining !== undefined && remaining <= 0) throw quotaExceeded()
    const host = await repo.pickHostForNewSite(opts?.preferredRegion)
    if (!host) {
      throw new SiteDbPoolError(
        'NO_READY_HOST',
        '当前没有可用的云端 PostgreSQL 节点，请联系管理员添加节点',
        503,
      )
    }
    const siteKey = siteKeyFromSiteId(siteId)
    const maxBytes = desiredMaxBytes ?? DEFAULT_SITE_QUOTA_BYTES
    const created = await this.client.createDb(this.toEndpoint(host), {
      siteId: siteKey,
      maxBytes,
    })
    // Empty PostgreSQL databases already occupy space. Only compensate a DB
    // created by this request, never a pre-existing remote database.
    if (remaining !== undefined && created.sizeBytes > remaining) {
      if (created.created) await this.client.deleteDb(this.toEndpoint(host), siteKey)
      throw quotaExceeded()
    }
    const saved = await repo.insertSiteDatabase({
      siteId,
      hostId: host.id,
      siteKey,
      dbName: created.dbName,
      roleName: created.roleName,
      maxBytes: created.maxBytes,
      sizeBytes: created.sizeBytes,
    })
    this.invalidateRoute(siteId)
    return {
      database: toSiteDatabaseDto(saved),
      ...(entitlement ? { entitlement } : {}),
      quotaUpgraded: false,
    }
  }

  async provisionSiteDb(
    siteId: string,
    opts?: { preferredRegion?: string; maxBytes?: number; userId?: number },
  ): Promise<SiteDatabaseDto> {
    const res = await this.provisionSiteDbWithEntitlement(siteId, opts)
    return res.database
  }

  async destroySiteDb(siteId: string): Promise<{ deleted: boolean }> {
    if (this.repo.withOwnerLock)
      return this.repo.withOwnerLock(siteId, async (scope) => {
        const res = await this.destroyLocked(scope.repo, siteId)
        this.invalidateOwnerUsage(scope.ownerId)
        return res
      })
    return this.destroyLocked(this.repo, siteId)
  }

  private async destroyLocked(repo: SiteDbPoolRepo, siteId: string) {
    const found = await repo.getSiteDatabaseWithHost(siteId)
    if (!found) return { deleted: false }
    await this.client.deleteDb(this.toEndpoint(found.host), found.db.siteKey)
    await repo.deleteSiteDatabase(siteId)
    this.invalidateRoute(siteId)
    return { deleted: true }
  }

  async migrateSiteDb(
    siteId: string,
    targetHostId: string,
  ): Promise<{
    database: SiteDatabaseDto
    tableCount: number
    sizeBytes: number
    sourceCleaned: boolean
  }> {
    const found = await this.repo.getSiteDatabaseWithHost(siteId)
    if (!found) throw new SiteDbPoolError('NOT_FOUND', '该站点尚未开通云端 PostgreSQL', 404)
    if (found.host.id === targetHostId) {
      throw new SiteDbPoolError('INVALID_INPUT', '目标节点与当前所在节点相同', 400)
    }
    const targetHost = await this.repo.getHostById(targetHostId)
    if (!targetHost) throw new SiteDbPoolError('NOT_FOUND', '目标数据库节点不存在', 404)
    if (targetHost.status !== 'ready') {
      throw new SiteDbPoolError(
        'CONFLICT',
        `目标节点 ${targetHost.name} 当前状态为 ${targetHost.status}，无法迁入`,
        409,
      )
    }
    if (targetHost.activeDatabases >= targetHost.maxDatabases) {
      throw new SiteDbPoolError('CONFLICT', `目标节点 ${targetHost.name} 库数量已达上限`, 409)
    }

    const srcEp = this.toEndpoint(found.host)
    const dstEp = this.toEndpoint(targetHost)
    const siteKey = found.db.siteKey

    // 1. Mark migrating & freeze source read-only (blocks writes immediately)
    await this.repo.updateSiteDatabaseStatus(siteId, 'migrating')
    this.invalidateRoute(siteId)

    let transferRes: { tableCount: number; sizeBytes: number }
    try {
      await this.client.setFreeze(srcEp, siteKey, true)
      await this.client.createDb(dstEp, { siteId: siteKey, maxBytes: found.db.maxBytes })
      transferRes = await this.client.transferDump(srcEp, dstEp, siteKey)
      await this.client.setFreeze(dstEp, siteKey, false)
    } catch (err) {
      // Roll back: unfreeze source & restore active routing so traffic resumes without data loss
      await this.client.setFreeze(srcEp, siteKey, false).catch(() => {})
      await this.client.deleteDb(dstEp, siteKey).catch(() => {})
      await this.repo.updateSiteDatabaseStatus(siteId, 'active').catch(() => {})
      this.invalidateRoute(siteId)
      throw err
    }

    // 2. Atomically flip authoritative routing pointer to target host
    const updated = await this.repo.updateSiteDatabaseHostAndSize(
      siteId,
      targetHost.id,
      transferRes.sizeBytes,
      'active',
    )
    this.invalidateRoute(siteId)

    // 3. Best-effort cleanup of old database on source host
    let sourceCleaned = false
    try {
      await this.client.deleteDb(srcEp, siteKey)
      sourceCleaned = true
    } catch {
      sourceCleaned = false
    }

    if (!updated) throw new SiteDbPoolError('INTERNAL', '迁移后回读站点路由失败', 500)
    return {
      database: toSiteDatabaseDto(updated),
      tableCount: transferRes.tableCount,
      sizeBytes: transferRes.sizeBytes,
      sourceCleaned,
    }
  }

  // ─── Edge Runtime Proxy (ctx.pg) ─────────────────────────────────

  private async executeSharedTx(
    siteId: string,
    scope: OwnerQuotaScope,
    input: {
      statements: Array<{ sql: string; params?: unknown[] }>
      timeoutMs?: number
      maxRows?: number
    },
  ): Promise<SiteSqlTxResult> {
    const db = scope.databases.find((row) => row.siteId === siteId)
    if (!db)
      throw new SiteDbPoolError('SITE_DB_NOT_PROVISIONED', '该站点尚未开通云端 PostgreSQL', 404)
    if (db.status !== 'active')
      throw new SiteDbPoolError('SITE_DB_MIGRATING', '站点数据库暂时只读', 503)
    const statements = input.statements
    if (!Array.isArray(statements) || !statements.length)
      throw new SiteDbPoolError('INVALID_INPUT', 'statements 不能为空数组', 400)
    // The agent owns BEGIN/COMMIT. Never allow an early commit or multiple
    // commands in a step before the final in-transaction quota check.
    for (const step of statements) {
      const sql = step?.sql
      if (
        typeof sql !== 'string' ||
        !sql.trim() ||
        sql.trimEnd().replace(/;$/, '').includes(';') ||
        !/^\s*(?:select|with|show|explain|values|table|insert|update|delete|merge|create|alter|drop|truncate|grant|revoke|comment|analyze|refresh|reindex|lock|set|reset|notify|call)\b/i.test(
          sql,
        )
      )
        throw new SiteDbPoolError('INVALID_INPUT', '请使用单条 SQL，批量操作请使用 pg.tx', 400)
    }
    const { sizes, entitlement } = await this.ownerUsage(scope, {
      allowCache: true,
      targetSiteId: siteId,
    })
    const current = sizes.get(siteId)!
    const { remainingBytes } = entitlement.sharedUsage
    const full = remainingBytes === 0
    if (
      full &&
      !statements.every((step) =>
        /^\s*(?:select|show|values|table|delete|drop|truncate)\b/i.test(step.sql),
      )
    )
      throw quotaExceeded()
    const host = await scope.repo.getHostById(db.hostId)
    if (!host) throw new SiteDbPoolError('HOST_UNREACHABLE', '无法定位数据库节点', 503)
    const endpoint = this.toEndpoint(host)
    // The node rejects tx at its legacy physical ceiling. Keep ordinary
    // reads available for pre-existing databases at that ceiling.
    if (
      current >= db.maxBytes &&
      statements.length === 1 &&
      /^\s*(select|show)\b/i.test(statements[0]!.sql) &&
      !/\binto\b/i.test(statements[0]!.sql)
    ) {
      const result = await this.client.query(endpoint, {
        siteId: db.siteKey,
        sql: statements[0]!.sql,
        params: statements[0]!.params,
        timeoutMs: input.timeoutMs,
        maxRows: input.maxRows,
      })
      return { results: [result], durationMs: result.durationMs }
    }
    // All other sites are fenced by the owner lock. Check the actual
    // PostgreSQL size *before* COMMIT, even for CTEs and function calls.
    const ceiling = current + remainingBytes
    if (!Number.isSafeInteger(ceiling)) throw quotaExceeded()
    const guard = {
      sql: `DO $quota$ BEGIN
      IF pg_catalog.pg_database_size(pg_catalog.current_database()) OPERATOR(pg_catalog.>) ${ceiling}
      THEN RAISE EXCEPTION 'SITE_OWNER_QUOTA' USING ERRCODE = 'P5121'; END IF;
    END $quota$`,
    }
    try {
      const out = await this.client.tx(endpoint, {
        siteId: db.siteKey,
        statements: [...statements, guard],
        timeoutMs: input.timeoutMs,
        maxRows: input.maxRows,
      })
      const cached = this.ownerUsageCache.get(scope.ownerId)
      if (cached) cached.dirtySiteId = siteId
      return { ...out, results: out.results.slice(0, statements.length) }
    } catch (err) {
      if (err instanceof SiteDbPoolError && err.pgCode === 'P5121') {
        this.invalidateOwnerUsage(scope.ownerId)
        throw quotaExceeded()
      }
      if (err instanceof SiteDbPoolError && err.code === 'QUOTA_EXCEEDED') {
        this.invalidateOwnerUsage(scope.ownerId)
      }
      throw err
    }
  }

  async executeRuntimeQuery(
    siteId: string,
    input: { sql: string; params?: unknown[]; timeoutMs?: number; maxRows?: number },
  ): Promise<SiteSqlQueryResult> {
    const provablyReadOnly = isProvablyReadOnlyPgSql(input.sql)
    if (this.repo.withOwnerLock && !provablyReadOnly) {
      const result = await this.repo.withOwnerLock(siteId, (scope) =>
        this.executeSharedTx(siteId, scope, {
          statements: [{ sql: input.sql, params: input.params }],
          timeoutMs: input.timeoutMs,
          maxRows: input.maxRows,
        }),
      )
      return result.results[0]!
    }
    const route = await this.resolveRuntimeRoute(siteId)
    if (route.db.status === 'migrating') {
      throw new SiteDbPoolError(
        'SITE_DB_MIGRATING',
        '站点数据库正在跨节点热迁移中，请稍后重试',
        503,
      )
    }
    return this.client.query(route.endpoint, {
      siteId: route.db.siteKey,
      sql: input.sql,
      params: input.params,
      timeoutMs: input.timeoutMs,
      maxRows: input.maxRows,
      ...(provablyReadOnly ? { readOnly: true } : {}),
    })
  }

  async executeRuntimeTx(
    siteId: string,
    input: {
      statements: Array<{ sql: string; params?: unknown[] }>
      timeoutMs?: number
      maxRows?: number
    },
  ): Promise<SiteSqlTxResult> {
    const allProvablyReadOnly =
      Array.isArray(input.statements) &&
      input.statements.length > 0 &&
      input.statements.every((step) => isProvablyReadOnlyPgSql(step?.sql))
    if (this.repo.withOwnerLock && !allProvablyReadOnly)
      return this.repo.withOwnerLock(siteId, (scope) => this.executeSharedTx(siteId, scope, input))
    const route = await this.resolveRuntimeRoute(siteId)
    if (route.db.status === 'migrating') {
      throw new SiteDbPoolError(
        'SITE_DB_MIGRATING',
        '站点数据库正在跨节点热迁移中，请稍后重试',
        503,
      )
    }
    return this.client.tx(route.endpoint, {
      siteId: route.db.siteKey,
      statements: input.statements,
      timeoutMs: input.timeoutMs,
      maxRows: input.maxRows,
      ...(allProvablyReadOnly ? { readOnly: true } : {}),
    })
  }
}

export function createSiteDbPoolService(deps: SiteDbPoolServiceDeps): SiteDbPoolService {
  return new SiteDbPoolService(deps)
}

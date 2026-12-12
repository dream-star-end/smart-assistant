import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import type { SitePgQuotaEntitlement } from './quotaPolicy.js'

export type SiteDbHostStatus = 'bootstrapping' | 'ready' | 'draining' | 'offline'
export type SiteDatabaseStatus = 'active' | 'migrating' | 'readonly'

export type SiteDbPoolErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'NO_READY_HOST'
  | 'HOST_UNREACHABLE'
  | 'HOST_NOT_EMPTY'
  | 'SITE_DB_NOT_PROVISIONED'
  | 'SITE_DB_MIGRATING'
  | 'READ_ONLY'
  | 'QUOTA_EXCEEDED'
  | 'PLAN_UPGRADE_REQUIRED'
  | 'TIMEOUT'
  | 'SQL_ERROR'
  | 'INTERNAL'

export class SiteDbPoolError extends Error {
  readonly code: SiteDbPoolErrorCode
  readonly status: number
  readonly pgCode?: string

  constructor(code: SiteDbPoolErrorCode, message: string, status: number, pgCode?: string) {
    super(message)
    this.name = 'SiteDbPoolError'
    this.code = code
    this.status = status
    if (pgCode) this.pgCode = pgCode
  }
}

const HOST_NAME_RE = /^[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$/
const REGION_RE = /^[a-z0-9_-]{1,32}$/

export function validateHostName(raw: unknown): string {
  if (typeof raw !== 'string')
    throw new SiteDbPoolError('INVALID_INPUT', '节点名称必须是字符串', 400)
  const v = raw.trim().toLowerCase()
  if (!HOST_NAME_RE.test(v)) {
    throw new SiteDbPoolError('INVALID_INPUT', '节点名称需为 3–64 位小写字母、数字或 ._ -', 400)
  }
  return v
}

export function validateHostRegion(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') return 'default'
  if (typeof raw !== 'string')
    throw new SiteDbPoolError('INVALID_INPUT', '地区标签必须是字符串', 400)
  const v = raw.trim().toLowerCase()
  if (!REGION_RE.test(v)) {
    throw new SiteDbPoolError(
      'INVALID_INPUT',
      '地区标签仅允许 1–32 位小写字母、数字、下划线或连字符',
      400,
    )
  }
  return v
}

export function validateAgentUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new SiteDbPoolError('INVALID_INPUT', 'agentUrl 不能为空', 400)
  }
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new SiteDbPoolError('INVALID_INPUT', 'agentUrl 不是合法 URL', 400)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new SiteDbPoolError('INVALID_INPUT', 'agentUrl 仅支持 http/https 协议', 400)
  }
  return parsed.origin
}

export function siteKeyFromSiteId(siteId: string): string {
  const hex = siteId.replace(/[^a-fA-F0-9]/g, '').toLowerCase()
  if (hex.length < 16) {
    throw new SiteDbPoolError('INVALID_INPUT', '无效站点 siteId', 400)
  }
  return `s_${hex.slice(0, 20)}`
}

function deriveHostSecretKey(masterSecret: string): Buffer {
  return createHash('sha256').update(`oc-sitedb-host-secret-v1:${masterSecret}`, 'utf8').digest()
}

export function encryptHostSecret(masterSecret: string, plainSecret: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', deriveHostSecretKey(masterSecret), iv)
  const enc = Buffer.concat([cipher.update(plainSecret, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([Buffer.from('OCSH1', 'ascii'), iv, tag, enc]).toString('base64')
}

export function decryptHostSecret(masterSecret: string, encB64: string): string {
  const raw = Buffer.from(encB64, 'base64')
  if (raw.length < 5 + 12 + 16 || raw.subarray(0, 5).toString('ascii') !== 'OCSH1') {
    throw new SiteDbPoolError('INTERNAL', '节点凭据密文损坏', 500)
  }
  const iv = raw.subarray(5, 17)
  const tag = raw.subarray(17, 33)
  const enc = raw.subarray(33)
  const decipher = createDecipheriv('aes-256-gcm', deriveHostSecretKey(masterSecret), iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8')
}

export interface StoredSiteDbHostRow {
  id: string
  name: string
  region: string
  agentUrl: string
  agentSecretEnc: string
  tlsCertPem: string | null
  sshHost: string | null
  sshPort: number
  status: SiteDbHostStatus
  maxDatabases: number
  activeDatabases: number
  totalSiteDbBytes: number
  diskTotalBytes: number | null
  diskUsedBytes: number | null
  diskAvailBytes: number | null
  pgVersion: string | null
  pgOk: boolean
  pgbouncerOk: boolean
  lastHealthAt: Date | null
  lastHealthError: string | null
  lastBackupAt: Date | null
  lastBackupOk: boolean | null
  backupRemoteConfigured: boolean
  expiresAt: Date | null
  note: string | null
  createdAt: Date
  updatedAt: Date
}

export interface SiteDbHostDto {
  id: string
  name: string
  region: string
  agentUrl: string
  hasTlsCert: boolean
  sshHost: string | null
  sshPort: number
  status: SiteDbHostStatus
  maxDatabases: number
  activeDatabases: number
  totalSiteDbBytes: number
  diskTotalBytes: number | null
  diskUsedBytes: number | null
  diskAvailBytes: number | null
  pgVersion: string | null
  pgOk: boolean
  pgbouncerOk: boolean
  lastHealthAt: string | null
  lastHealthError: string | null
  lastBackupAt: string | null
  lastBackupOk: boolean | null
  backupRemoteConfigured: boolean
  expiresAt: string | null
  note: string | null
  createdAt: string
  updatedAt: string
}

export interface StoredSiteDatabaseRow {
  siteId: string
  siteSlug?: string
  siteTitle?: string
  hostId: string
  hostName?: string
  hostRegion?: string
  siteKey: string
  dbName: string
  roleName: string
  maxBytes: number
  sizeBytes: number
  status: SiteDatabaseStatus
  createdAt: Date
  updatedAt: Date
}

export interface SiteDatabaseDto {
  siteId: string
  siteSlug?: string
  siteTitle?: string
  hostId: string
  hostName: string
  hostRegion: string
  siteKey: string
  dbName: string
  roleName: string
  maxBytes: number
  sizeBytes: number
  status: SiteDatabaseStatus
  createdAt: string
  updatedAt: string
}

export interface SitePgOverviewDto {
  poolAvailable: boolean
  provisioned: boolean
  database: SiteDatabaseDto | null
  entitlement?: SitePgQuotaEntitlement
  canSyncQuota?: boolean
}

export interface ProvisionSiteDbResult {
  database: SiteDatabaseDto
  entitlement?: SitePgQuotaEntitlement
  quotaUpgraded: boolean
}

export interface AddSiteDbHostInput {
  name: string
  region?: string
  agentUrl: string
  agentSecret: string
  tlsCertPem?: string | null
  sshHost?: string | null
  sshPort?: number
  maxDatabases?: number
  expiresAt?: string | null
  note?: string | null
  skipInitialProbe?: boolean
}

export interface UpdateSiteDbHostMetaInput {
  maxDatabases?: number
  expiresAt?: string | null
  note?: string | null
  tlsCertPem?: string | null
  agentUrl?: string
  agentSecret?: string
}

export function toSiteDbHostDto(row: StoredSiteDbHostRow): SiteDbHostDto {
  return {
    id: row.id,
    name: row.name,
    region: row.region,
    agentUrl: row.agentUrl,
    hasTlsCert: Boolean(row.tlsCertPem),
    sshHost: row.sshHost,
    sshPort: row.sshPort,
    status: row.status,
    maxDatabases: row.maxDatabases,
    activeDatabases: row.activeDatabases,
    totalSiteDbBytes: row.totalSiteDbBytes,
    diskTotalBytes: row.diskTotalBytes,
    diskUsedBytes: row.diskUsedBytes,
    diskAvailBytes: row.diskAvailBytes,
    pgVersion: row.pgVersion,
    pgOk: row.pgOk,
    pgbouncerOk: row.pgbouncerOk,
    lastHealthAt: row.lastHealthAt ? row.lastHealthAt.toISOString() : null,
    lastHealthError: row.lastHealthError,
    lastBackupAt: row.lastBackupAt ? row.lastBackupAt.toISOString() : null,
    lastBackupOk: row.lastBackupOk,
    backupRemoteConfigured: row.backupRemoteConfigured,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    note: row.note,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

export function toSiteDatabaseDto(row: StoredSiteDatabaseRow): SiteDatabaseDto {
  return {
    siteId: row.siteId,
    ...(row.siteSlug ? { siteSlug: row.siteSlug } : {}),
    ...(row.siteTitle ? { siteTitle: row.siteTitle } : {}),
    hostId: row.hostId,
    hostName: row.hostName ?? '',
    hostRegion: row.hostRegion ?? 'default',
    siteKey: row.siteKey,
    dbName: row.dbName,
    roleName: row.roleName,
    maxBytes: row.maxBytes,
    sizeBytes: row.sizeBytes,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

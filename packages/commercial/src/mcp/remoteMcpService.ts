/**
 * Master-side Remote MCP server persistence, credential encryption, and tool execution service.
 *
 * Security invariants ("credentials never enter containers"):
 * - Credentials (Bearer token, custom headers, or query parameters) are encrypted with
 *   AES-256-GCM via `crypto/aead.ts` + `OPENCLAUDE_KMS_KEY`, bound with per-write AAD
 *   `remote-mcp:{aadSeed}:{userId}:{serverId}`.
 * - Plaintext credentials and KMS key buffers are zeroed in `finally` blocks after use.
 * - Public API projections NEVER return ciphertext or decrypted secrets; they expose only
 *   `hasCredentials: boolean`, non-secret `headerKeys: string[]`, and `queryParamKeys: string[]`.
 * - Container internal proxy (`listEnabledForContainer` / `callTool`) strictly checks
 *   ownership (`user_id = $userId`) and `enabled = TRUE`.
 */

import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool, PoolClient, QueryResultRow } from 'pg'
import { decryptToBuffer, encrypt } from '../crypto/aead.js'
import { loadKmsKey, zeroBuffer } from '../crypto/keys.js'
import { getPool } from '../db/index.js'
import type { QueryRunner } from '../db/queries.js'
import {
  acquireDomainQuotaLock,
  REMOTE_MCP_QUOTA_LOCK_DOMAIN,
} from '../system-assistant/pgReceipts.js'
import {
  type RemoteMcpAuthType,
  type RemoteMcpCallResult,
  type RemoteMcpClientDeps,
  type RemoteMcpCredentials,
  RemoteMcpError,
  type RemoteMcpProbeResult,
  type RemoteMcpToolSummary,
  type RemoteMcpTransport,
  buildAuthHeaders,
  buildAuthQueryParams,
  callRemoteMcpTool,
  probeRemoteMcpServer,
  validateRemoteMcpUrl,
} from './remoteMcpClient.js'

const MAX_SERVERS_PER_USER = 50
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const QUERY_PARAM_KEY_PREFIX = 'query:'

export interface RemoteMcpQueryPool {
  query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>
  connect?: () => Promise<PoolClient>
}

export interface RemoteMcpServerRow {
  id: string
  user_id: number
  name: string
  slug: string
  url: string
  transport: RemoteMcpTransport
  auth_type: RemoteMcpAuthType
  encrypted_credentials: Buffer | null
  credentials_nonce: Buffer | null
  credentials_aad_seed: string | null
  credential_header_keys: unknown
  enabled: boolean
  tools_snapshot_json: unknown
  last_probed_at: Date | string | null
  last_probe_error: string | null
  created_at: Date | string
  updated_at: Date | string
}

/** Sanitized server representation safe for browser responses (never contains secret values). */
export interface RemoteMcpServerView {
  id: string
  name: string
  slug: string
  url: string
  transport: RemoteMcpTransport
  authType: RemoteMcpAuthType
  hasCredentials: boolean
  headerKeys: string[]
  queryParamKeys: string[]
  enabled: boolean
  tools: RemoteMcpToolSummary[]
  toolCount: number
  lastProbedAt: string | null
  lastProbeError: string | null
  createdAt: string
  updatedAt: string
}

/** Container-facing view: enabled servers + tool definitions only (zero credential info). */
export interface ContainerRemoteMcpServerView {
  slug: string
  name: string
  transport: RemoteMcpTransport
  tools: RemoteMcpToolSummary[]
  lastProbedAt: string | null
}

export interface CreateRemoteMcpServerInput {
  name: string
  slug?: string
  url: string
  transport?: RemoteMcpTransport
  authType?: RemoteMcpAuthType
  bearerToken?: string
  headers?: Record<string, string>
  queryParams?: Record<string, string>
  enabled?: boolean
  autoProbe?: boolean
}

export interface UpdateRemoteMcpServerInput {
  name?: string
  url?: string
  transport?: RemoteMcpTransport
  authType?: RemoteMcpAuthType
  bearerToken?: string
  headers?: Record<string, string>
  queryParams?: Record<string, string>
  clearCredentials?: boolean
  enabled?: boolean
  autoProbe?: boolean
}

export interface ProbePreviewInput {
  serverId?: string
  url: string
  transport?: RemoteMcpTransport
  authType?: RemoteMcpAuthType
  bearerToken?: string
  headers?: Record<string, string>
  queryParams?: Record<string, string>
}

export interface RemoteMcpServiceDeps {
  pool?: RemoteMcpQueryPool
  env?: NodeJS.ProcessEnv
  clientDeps?: RemoteMcpClientDeps
}

function remoteMcpAad(aadSeed: string, userId: number, serverId: string): Buffer {
  return Buffer.from(`remote-mcp:${aadSeed}:${userId}:${serverId}`, 'utf8')
}

export function normalizeRemoteMcpSlug(rawSlug: string | undefined, name: string): string {
  const source = (rawSlug?.trim() ? rawSlug : name)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
  if (source && SLUG_RE.test(source)) return source
  return `mcp-${randomBytes(4).toString('hex')}`
}

function validateTransport(raw: unknown): RemoteMcpTransport {
  if (raw === undefined || raw === null || raw === '') return 'streamable-http'
  if (raw === 'streamable-http' || raw === 'sse') return raw
  throw new RemoteMcpError('BAD_REQUEST', "transport must be 'streamable-http' or 'sse'")
}

function validateAuthType(raw: unknown): RemoteMcpAuthType {
  if (raw === undefined || raw === null || raw === '') return 'none'
  if (raw === 'none' || raw === 'bearer' || raw === 'headers') return raw
  throw new RemoteMcpError('BAD_REQUEST', "authType must be 'none', 'bearer', or 'headers'")
}

function normalizeQueryParamsInput(
  queryParams: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (queryParams === undefined) return undefined
  if (typeof queryParams !== 'object' || queryParams === null || Array.isArray(queryParams)) {
    throw new RemoteMcpError('BAD_REQUEST', 'queryParams must be a key-value object')
  }
  const clean = buildAuthQueryParams({ authType: 'none', queryParams })
  return Object.keys(clean).length > 0 ? clean : undefined
}

function hasNonEmptyQueryParams(creds: RemoteMcpCredentials): boolean {
  return Boolean(creds.queryParams && Object.keys(creds.queryParams).length > 0)
}

function buildCredentialsFromInput(
  authType: RemoteMcpAuthType,
  bearerToken: string | undefined,
  headers: Record<string, string> | undefined,
  queryParams?: Record<string, string>,
): RemoteMcpCredentials {
  const cleanQueryParams = normalizeQueryParamsInput(queryParams)
  const queryPart = cleanQueryParams ? { queryParams: cleanQueryParams } : {}
  if (authType === 'none') return { authType: 'none', ...queryPart }
  if (authType === 'bearer') {
    const token = typeof bearerToken === 'string' ? bearerToken.trim() : ''
    if (!token) {
      throw new RemoteMcpError('BAD_REQUEST', 'bearerToken is required when authType is bearer')
    }
    const creds: RemoteMcpCredentials = { authType: 'bearer', token, ...queryPart }
    buildAuthHeaders(creds) // validate no CRLF / control chars
    return creds
  }
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    throw new RemoteMcpError('BAD_REQUEST', 'headers object is required when authType is headers')
  }
  const clean: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v !== 'string') {
      throw new RemoteMcpError('BAD_REQUEST', `header '${k}' must be a string`)
    }
    clean[k.trim()] = v
  }
  const creds: RemoteMcpCredentials = { authType: 'headers', headers: clean, ...queryPart }
  buildAuthHeaders(creds)
  return creds
}

function headerKeysOf(creds: RemoteMcpCredentials): string[] {
  const headerKeys =
    creds.authType === 'none'
      ? []
      : creds.authType === 'bearer'
        ? ['Authorization']
        : Object.keys(creds.headers).sort()
  const queryKeys = creds.queryParams
    ? Object.keys(creds.queryParams)
        .sort()
        .map((k) => `${QUERY_PARAM_KEY_PREFIX}${k}`)
    : []
  return [...headerKeys, ...queryKeys]
}

/**
 * Canonical origin (`protocol + hostname + effective port`) for binding stored
 * Remote MCP credentials strictly to their intended destination origin (P1-5).
 */
export function canonicalRemoteMcpOrigin(rawUrl: string | URL): string {
  const u = rawUrl instanceof URL ? rawUrl : new URL(rawUrl)
  const protocol = u.protocol.toLowerCase()
  const hostname = u.hostname.toLowerCase()
  const effectivePort =
    u.port !== '' ? u.port : protocol === 'https:' ? '443' : protocol === 'http:' ? '80' : ''
  return `${protocol}//${hostname}:${effectivePort}`
}

export function isSameRemoteMcpOrigin(a: string | URL, b: string | URL): boolean {
  try {
    return canonicalRemoteMcpOrigin(a) === canonicalRemoteMcpOrigin(b)
  } catch {
    return false
  }
}

type StoredCredentialsEnvelope = RemoteMcpCredentials & {
  boundOrigin?: string
}

function encryptCredentialsForRow(
  creds: RemoteMcpCredentials,
  userId: number,
  serverId: string,
  env: NodeJS.ProcessEnv | undefined,
  boundOrigin: string,
): {
  encrypted: Buffer | null
  nonce: Buffer | null
  aadSeed: string | null
  headerKeys: string[]
} {
  if (creds.authType === 'none' && !hasNonEmptyQueryParams(creds)) {
    return { encrypted: null, nonce: null, aadSeed: null, headerKeys: [] }
  }
  const aadSeed = randomBytes(16).toString('hex')
  const key = loadKmsKey(env)
  const envelope: StoredCredentialsEnvelope = { ...creds, boundOrigin }
  const plaintext = Buffer.from(JSON.stringify(envelope), 'utf8')
  try {
    const { ciphertext, nonce } = encrypt(plaintext, key, remoteMcpAad(aadSeed, userId, serverId))
    return {
      encrypted: ciphertext,
      nonce,
      aadSeed,
      headerKeys: headerKeysOf(creds),
    }
  } finally {
    zeroBuffer(plaintext)
    zeroBuffer(key)
  }
}

function decryptCredentialsFromRow(
  row: RemoteMcpServerRow,
  env: NodeJS.ProcessEnv | undefined,
  targetUrl?: string | URL,
): RemoteMcpCredentials {
  if (!row.encrypted_credentials || !row.credentials_nonce) {
    return { authType: 'none' }
  }
  if (!row.credentials_aad_seed) {
    throw new RemoteMcpError('UPSTREAM_AUTH_FAILED', 'Stored credentials metadata incomplete', 500)
  }
  const key = loadKmsKey(env)
  let plainBuf: Buffer | null = null
  try {
    plainBuf = decryptToBuffer(
      Buffer.isBuffer(row.encrypted_credentials)
        ? row.encrypted_credentials
        : Buffer.from(row.encrypted_credentials),
      Buffer.isBuffer(row.credentials_nonce)
        ? row.credentials_nonce
        : Buffer.from(row.credentials_nonce),
      key,
      remoteMcpAad(row.credentials_aad_seed, row.user_id, row.id),
    )
    const parsed = JSON.parse(plainBuf.toString('utf8')) as StoredCredentialsEnvelope
    if (!parsed || typeof parsed !== 'object') {
      throw new RemoteMcpError('UPSTREAM_AUTH_FAILED', 'Corrupted credential payload', 500)
    }
    if (typeof parsed.boundOrigin === 'string' && parsed.boundOrigin.length > 0) {
      let targetOrigin: string
      try {
        targetOrigin = canonicalRemoteMcpOrigin(targetUrl ?? row.url)
      } catch {
        throw new RemoteMcpError(
          'UPSTREAM_AUTH_FAILED',
          'Stored credentials origin could not be verified against target URL',
          400,
        )
      }
      if (parsed.boundOrigin !== targetOrigin) {
        throw new RemoteMcpError(
          'UPSTREAM_AUTH_FAILED',
          'Stored credentials are bound to a different origin and cannot be forwarded',
          400,
        )
      }
    }
    const { boundOrigin: _ignoredOrigin, ...cleanCreds } = parsed
    return cleanCreds as RemoteMcpCredentials
  } finally {
    if (plainBuf) zeroBuffer(plainBuf)
    zeroBuffer(key)
  }
}

function toIsoOrNull(v: Date | string | null | undefined): string | null {
  if (!v) return null
  return v instanceof Date ? v.toISOString() : String(v)
}

function parseToolsSnapshot(raw: unknown): RemoteMcpToolSummary[] {
  if (!Array.isArray(raw)) return []
  const out: RemoteMcpToolSummary[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const o = item as Record<string, unknown>
    if (typeof o.name !== 'string' || !o.name) continue
    out.push({
      name: o.name,
      description: typeof o.description === 'string' ? o.description : '',
      ...(o.inputSchema && typeof o.inputSchema === 'object' && !Array.isArray(o.inputSchema)
        ? { inputSchema: o.inputSchema as Record<string, unknown> }
        : {}),
    })
  }
  return out
}

function parseHeaderKeys(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (v): v is string =>
      typeof v === 'string' && v.length > 0 && !v.startsWith(QUERY_PARAM_KEY_PREFIX),
  )
}

function parseQueryParamKeys(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(
      (v): v is string =>
        typeof v === 'string' &&
        v.startsWith(QUERY_PARAM_KEY_PREFIX) &&
        v.length > QUERY_PARAM_KEY_PREFIX.length,
    )
    .map((v) => v.slice(QUERY_PARAM_KEY_PREFIX.length))
    .sort()
}

export function toPublicServerView(row: RemoteMcpServerRow): RemoteMcpServerView {
  const tools = parseToolsSnapshot(row.tools_snapshot_json)
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    url: row.url,
    transport: row.transport,
    authType: row.auth_type,
    hasCredentials: Boolean(row.encrypted_credentials && row.credentials_nonce),
    headerKeys: parseHeaderKeys(row.credential_header_keys),
    queryParamKeys: parseQueryParamKeys(row.credential_header_keys),
    enabled: Boolean(row.enabled),
    tools,
    toolCount: tools.length,
    lastProbedAt: toIsoOrNull(row.last_probed_at),
    lastProbeError: row.last_probe_error ?? null,
    createdAt: toIsoOrNull(row.created_at) ?? new Date(0).toISOString(),
    updatedAt: toIsoOrNull(row.updated_at) ?? new Date(0).toISOString(),
  }
}

export function toContainerServerView(row: RemoteMcpServerRow): ContainerRemoteMcpServerView {
  return {
    slug: row.slug,
    name: row.name,
    transport: row.transport,
    tools: parseToolsSnapshot(row.tools_snapshot_json),
    lastProbedAt: toIsoOrNull(row.last_probed_at),
  }
}

export class RemoteMcpService {
  private readonly poolProvider: () => RemoteMcpQueryPool
  private readonly env: NodeJS.ProcessEnv | undefined
  private readonly clientDeps: RemoteMcpClientDeps

  constructor(deps: RemoteMcpServiceDeps = {}) {
    this.poolProvider = deps.pool ? () => deps.pool! : () => getPool() as unknown as Pool
    // Resolve defaults at the owning consumers (loadKmsKey and the MCP URL policy).
    // Never store the ambient process dictionary or a snapshot of KMS material.
    this.env = deps.env
    this.clientDeps = { env: this.env, ...(deps.clientDeps ?? {}) }
  }

  private get db(): RemoteMcpQueryPool {
    return this.poolProvider()
  }

  async listServers(userId: number): Promise<RemoteMcpServerView[]> {
    const res = await this.db.query<RemoteMcpServerRow>(
      `SELECT id, user_id, name, slug, url, transport, auth_type,
              encrypted_credentials, credentials_nonce, credentials_aad_seed,
              credential_header_keys, enabled, tools_snapshot_json,
              last_probed_at, last_probe_error, created_at, updated_at
         FROM user_remote_mcp_servers
        WHERE user_id = $1
        ORDER BY created_at DESC`,
      [userId],
    )
    return res.rows.map(toPublicServerView)
  }

  async listEnabledForContainer(userId: number): Promise<ContainerRemoteMcpServerView[]> {
    const res = await this.db.query<RemoteMcpServerRow>(
      `SELECT id, user_id, name, slug, url, transport, auth_type,
              NULL::bytea AS encrypted_credentials,
              NULL::bytea AS credentials_nonce,
              NULL::text AS credentials_aad_seed,
              '[]'::jsonb AS credential_header_keys,
              enabled, tools_snapshot_json,
              last_probed_at, last_probe_error, created_at, updated_at
         FROM user_remote_mcp_servers
        WHERE user_id = $1 AND enabled = TRUE
        ORDER BY created_at DESC`,
      [userId],
    )
    return res.rows.map(toContainerServerView)
  }

  async createServer(
    userId: number,
    input: CreateRemoteMcpServerInput,
  ): Promise<{ server: RemoteMcpServerView; probe?: RemoteMcpProbeResult }> {
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name || name.length > 120) {
      throw new RemoteMcpError('BAD_REQUEST', 'name must be 1-120 characters')
    }
    const transport = validateTransport(input.transport)
    const authType = validateAuthType(input.authType)
    const { url } = validateRemoteMcpUrl(input.url, this.clientDeps)
    const creds = buildCredentialsFromInput(
      authType,
      input.bearerToken,
      input.headers,
      input.queryParams,
    )

    const insertWithQuotaCheck = async (
      runner: RemoteMcpQueryPool,
    ): Promise<RemoteMcpServerRow> => {
      const countRes = await runner.query<{ cnt: string | number }>(
        'SELECT COUNT(*)::int AS cnt FROM user_remote_mcp_servers WHERE user_id = $1',
        [userId],
      )
      const count = Number(countRes.rows[0]?.cnt ?? 0)
      if (count >= MAX_SERVERS_PER_USER) {
        throw new RemoteMcpError(
          'LIMIT_EXCEEDED',
          `Maximum of ${MAX_SERVERS_PER_USER} Remote MCP servers reached`,
        )
      }

      const slug = normalizeRemoteMcpSlug(input.slug, name)
      const serverId = randomUUID()
      const enc = encryptCredentialsForRow(
        creds,
        userId,
        serverId,
        this.env,
        canonicalRemoteMcpOrigin(url),
      )
      const enabled = input.enabled !== false

      try {
        const insertRes = await runner.query<RemoteMcpServerRow>(
          `INSERT INTO user_remote_mcp_servers (
             id, user_id, name, slug, url, transport, auth_type,
             encrypted_credentials, credentials_nonce, credentials_aad_seed,
             credential_header_keys, enabled
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)
           RETURNING id, user_id, name, slug, url, transport, auth_type,
                     encrypted_credentials, credentials_nonce, credentials_aad_seed,
                     credential_header_keys, enabled, tools_snapshot_json,
                     last_probed_at, last_probe_error, created_at, updated_at`,
          [
            serverId,
            userId,
            name,
            slug,
            url.toString(),
            transport,
            authType,
            enc.encrypted,
            enc.nonce,
            enc.aadSeed,
            JSON.stringify(enc.headerKeys),
            enabled,
          ],
        )
        return insertRes.rows[0]!
      } catch (err) {
        if ((err as { code?: string })?.code === '23505') {
          throw new RemoteMcpError('CONFLICT', `A Remote MCP server with slug '${slug}' already exists`)
        }
        throw err
      }
    }

    let row: RemoteMcpServerRow
    const db = this.db
    if (typeof db.connect === 'function') {
      const client = await db.connect()
      let discard = false
      try {
        await client.query('BEGIN')
        await client.query("SET LOCAL lock_timeout = '5s'")
        // Align with §3.5 lock order (Stage 2 users -> Stage 6 quotaLock -> Stage 7 INSERT):
        // acquiring users(id) FOR KEY SHARE before the domain quota lock prevents AB-BA 40P01
        // deadlocks against withPgActionReceipt (users FOR UPDATE -> quotaLock) when the
        // INSERT FK check implicitly locks users(id) FOR KEY SHARE.
        await client.query('SELECT id FROM users WHERE id = $1::bigint FOR KEY SHARE', [userId])
        await acquireDomainQuotaLock(
          client as unknown as QueryRunner,
          REMOTE_MCP_QUOTA_LOCK_DOMAIN,
          String(userId),
        )
        row = await insertWithQuotaCheck(client as unknown as RemoteMcpQueryPool)
        await client.query('COMMIT')
      } catch (err) {
        try {
          await client.query('ROLLBACK')
        } catch {
          discard = true
        }
        throw err
      } finally {
        client.release(discard)
      }
    } else {
      row = await insertWithQuotaCheck(db)
    }

    if (input.autoProbe) {
      try {
        const probed = await this.probeServer(userId, row.id)
        return { server: probed.server, probe: probed.probe }
      } catch {
        // Auto-probe failure is recorded in last_probe_error; still return created server.
        const fresh = await this.getRowForUser(userId, row.id)
        return { server: toPublicServerView(fresh) }
      }
    }

    return { server: toPublicServerView(row) }
  }

  async updateServer(
    userId: number,
    id: string,
    patch: UpdateRemoteMcpServerInput,
  ): Promise<RemoteMcpServerView> {
    this.assertUuid(id)
    const existing = await this.getRowForUser(userId, id)

    const nextName =
      patch.name !== undefined ? String(patch.name).trim() : existing.name
    if (!nextName || nextName.length > 120) {
      throw new RemoteMcpError('BAD_REQUEST', 'name must be 1-120 characters')
    }
    const nextUrl =
      patch.url !== undefined
        ? validateRemoteMcpUrl(patch.url, this.clientDeps).url.toString()
        : existing.url
    const nextTransport =
      patch.transport !== undefined ? validateTransport(patch.transport) : existing.transport
    let nextAuthType =
      patch.authType !== undefined ? validateAuthType(patch.authType) : existing.auth_type
    const nextEnabled =
      patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled
    const originChanged = !isSameRemoteMcpOrigin(existing.url, nextUrl)
    const nextOrigin = canonicalRemoteMcpOrigin(nextUrl)

    let encPayload: {
      encrypted: Buffer | null
      nonce: Buffer | null
      aadSeed: string | null
      headerKeys: string[]
    } | null = null

    const hasNewHeaderAuthInput =
      patch.bearerToken !== undefined || patch.headers !== undefined
    const hasNewQueryInput = patch.queryParams !== undefined

    if (patch.clearCredentials) {
      encPayload = { encrypted: null, nonce: null, aadSeed: null, headerKeys: [] }
      if (originChanged && patch.authType === undefined) {
        nextAuthType = 'none'
      }
    } else if (originChanged) {
      // P1-5: Cross-origin URL updates must NEVER inherit or forward prior credentials
      // (bearer token, auth headers, or secret query params). Caller must either re-enter
      // credentials for the new origin, clear them, or switch to authType='none'.
      if (nextAuthType === 'none') {
        if (hasNewQueryInput) {
          const creds = buildCredentialsFromInput('none', undefined, undefined, patch.queryParams)
          encPayload = encryptCredentialsForRow(creds, userId, existing.id, this.env, nextOrigin)
        } else {
          encPayload = { encrypted: null, nonce: null, aadSeed: null, headerKeys: [] }
        }
      } else {
        if (!hasNewHeaderAuthInput) {
          throw new RemoteMcpError(
            'BAD_REQUEST',
            'Credentials must be re-entered or cleared when changing URL to a different origin',
          )
        }
        const creds = buildCredentialsFromInput(
          nextAuthType,
          patch.bearerToken,
          patch.headers,
          patch.queryParams,
        )
        encPayload = encryptCredentialsForRow(creds, userId, existing.id, this.env, nextOrigin)
      }
    } else if (
      patch.authType === 'none' &&
      existing.auth_type !== 'none' &&
      !hasNewQueryInput
    ) {
      encPayload = { encrypted: null, nonce: null, aadSeed: null, headerKeys: [] }
    } else if (hasNewHeaderAuthInput || hasNewQueryInput) {
      if (nextAuthType === 'none') {
        if (hasNewQueryInput) {
          const creds = buildCredentialsFromInput('none', undefined, undefined, patch.queryParams)
          encPayload = encryptCredentialsForRow(creds, userId, existing.id, this.env, nextOrigin)
        }
      } else if (nextAuthType === existing.auth_type) {
        let nextBearerToken = patch.bearerToken
        let nextHeaders = patch.headers
        let nextQueryParams = patch.queryParams
        if (!hasNewHeaderAuthInput || !hasNewQueryInput) {
          const existingCreds = decryptCredentialsFromRow(existing, this.env, nextUrl)
          if (!hasNewHeaderAuthInput) {
            if (existingCreds.authType === 'bearer') {
              nextBearerToken = existingCreds.token
            } else if (existingCreds.authType === 'headers') {
              nextHeaders = existingCreds.headers
            }
          }
          if (!hasNewQueryInput) {
            nextQueryParams = existingCreds.queryParams
          }
        }
        const creds = buildCredentialsFromInput(
          nextAuthType,
          nextBearerToken,
          nextHeaders,
          nextQueryParams,
        )
        encPayload = encryptCredentialsForRow(creds, userId, existing.id, this.env, nextOrigin)
      } else {
        if (!hasNewHeaderAuthInput) {
          throw new RemoteMcpError(
            'BAD_REQUEST',
            `Credentials must be provided when switching authType to '${nextAuthType}'`,
          )
        }
        const creds = buildCredentialsFromInput(
          nextAuthType,
          patch.bearerToken,
          patch.headers,
          patch.queryParams,
        )
        encPayload = encryptCredentialsForRow(creds, userId, existing.id, this.env, nextOrigin)
      }
    } else if (nextAuthType !== existing.auth_type) {
      // Switching authType to bearer/headers requires providing credentials for that mode.
      throw new RemoteMcpError(
        'BAD_REQUEST',
        `Credentials must be provided when switching authType to '${nextAuthType}'`,
      )
    }

    const connectionConfigChanged =
      nextUrl !== existing.url ||
      nextTransport !== existing.transport ||
      nextAuthType !== existing.auth_type ||
      encPayload !== null

    const res = await this.db.query<RemoteMcpServerRow>(
      `UPDATE user_remote_mcp_servers
          SET name = $3,
              url = $4,
              transport = $5,
              auth_type = $6,
              encrypted_credentials = CASE WHEN $7::boolean THEN $8 ELSE encrypted_credentials END,
              credentials_nonce = CASE WHEN $7::boolean THEN $9 ELSE credentials_nonce END,
              credentials_aad_seed = CASE WHEN $7::boolean THEN $10 ELSE credentials_aad_seed END,
              credential_header_keys = CASE WHEN $7::boolean THEN $11::jsonb ELSE credential_header_keys END,
              enabled = $12,
              tools_snapshot_json = CASE WHEN $13::boolean THEN '[]'::jsonb ELSE tools_snapshot_json END,
              last_probed_at = CASE WHEN $13::boolean THEN NULL ELSE last_probed_at END,
              last_probe_error = CASE WHEN $13::boolean THEN NULL ELSE last_probe_error END,
              updated_at = NOW()
        WHERE id = $1 AND user_id = $2
        RETURNING id, user_id, name, slug, url, transport, auth_type,
                  encrypted_credentials, credentials_nonce, credentials_aad_seed,
                  credential_header_keys, enabled, tools_snapshot_json,
                  last_probed_at, last_probe_error, created_at, updated_at`,
      [
        id,
        userId,
        nextName,
        nextUrl,
        nextTransport,
        nextAuthType,
        encPayload !== null,
        encPayload?.encrypted ?? null,
        encPayload?.nonce ?? null,
        encPayload?.aadSeed ?? null,
        JSON.stringify(encPayload?.headerKeys ?? []),
        nextEnabled,
        connectionConfigChanged,
      ],
    )
    const updated = res.rows[0]
    if (!updated) throw new RemoteMcpError('NOT_FOUND', 'Remote MCP server not found')

    const shouldAutoProbe = patch.autoProbe ?? connectionConfigChanged
    if (shouldAutoProbe) {
      try {
        const probed = await this.probeServer(userId, updated.id)
        return probed.server
      } catch {
        // Auto-probe failure is recorded in last_probe_error; still return latest server view.
        const fresh = await this.getRowForUser(userId, updated.id)
        return toPublicServerView(fresh)
      }
    }

    return toPublicServerView(updated)
  }

  async deleteServer(userId: number, id: string): Promise<void> {
    this.assertUuid(id)
    const res = await this.db.query(
      'DELETE FROM user_remote_mcp_servers WHERE id = $1 AND user_id = $2',
      [id, userId],
    )
    if (!res.rowCount) {
      throw new RemoteMcpError('NOT_FOUND', 'Remote MCP server not found')
    }
  }

  async probePreview(input: ProbePreviewInput, userId?: number): Promise<RemoteMcpProbeResult> {
    const transport = validateTransport(input.transport)
    const authType = validateAuthType(input.authType)
    const { url } = validateRemoteMcpUrl(input.url, this.clientDeps)

    const cleanServerId = typeof input.serverId === 'string' ? input.serverId.trim() : ''
    let credentials: RemoteMcpCredentials
    if (cleanServerId) {
      if (typeof userId !== 'number' || !Number.isFinite(userId)) {
        throw new RemoteMcpError(
          'BAD_REQUEST',
          'Authenticated user context is required when serverId is provided',
        )
      }
      this.assertUuid(cleanServerId)
      const existing = await this.getRowForUser(userId, cleanServerId)
      const sameOrigin = isSameRemoteMcpOrigin(existing.url, url)

      const hasNewHeaderAuthInput =
        (typeof input.bearerToken === 'string' && input.bearerToken.length > 0) ||
        input.headers !== undefined
      const hasNewQueryInput = input.queryParams !== undefined

      if (!sameOrigin) {
        // P1-5: Cross-origin preview must NEVER inherit or forward stored credentials
        // (bearer token, auth headers, or secret query params) from the existing server.
        if (authType !== 'none' && !hasNewHeaderAuthInput) {
          throw new RemoteMcpError(
            'BAD_REQUEST',
            'Cross-origin preview cannot reuse stored credentials; provide credentials explicitly',
          )
        }
        credentials = buildCredentialsFromInput(
          authType,
          input.bearerToken,
          input.headers,
          input.queryParams,
        )
      } else if (authType === 'none') {
        if (hasNewQueryInput) {
          credentials = buildCredentialsFromInput('none', undefined, undefined, input.queryParams)
        } else if (existing.auth_type === 'none' && existing.encrypted_credentials) {
          credentials = decryptCredentialsFromRow(existing, this.env, url)
        } else {
          credentials = { authType: 'none' }
        }
      } else if (authType === existing.auth_type) {
        let nextBearerToken = input.bearerToken
        let nextHeaders = input.headers
        let nextQueryParams = input.queryParams
        if (!hasNewHeaderAuthInput || !hasNewQueryInput) {
          const existingCreds = decryptCredentialsFromRow(existing, this.env, url)
          if (!hasNewHeaderAuthInput) {
            if (existingCreds.authType === 'bearer') {
              nextBearerToken = existingCreds.token
            } else if (existingCreds.authType === 'headers') {
              nextHeaders = existingCreds.headers
            }
          }
          if (!hasNewQueryInput) {
            nextQueryParams = existingCreds.queryParams
          }
        }
        credentials = buildCredentialsFromInput(
          authType,
          nextBearerToken,
          nextHeaders,
          nextQueryParams,
        )
      } else {
        credentials = buildCredentialsFromInput(
          authType,
          input.bearerToken,
          input.headers,
          input.queryParams,
        )
      }
    } else {
      credentials = buildCredentialsFromInput(
        authType,
        input.bearerToken,
        input.headers,
        input.queryParams,
      )
    }

    return probeRemoteMcpServer({ url: url.toString(), transport, credentials }, this.clientDeps)
  }

  async probeServer(
    userId: number,
    id: string,
  ): Promise<{ server: RemoteMcpServerView; probe: RemoteMcpProbeResult }> {
    this.assertUuid(id)
    const row = await this.getRowForUser(userId, id)
    const credentials = decryptCredentialsFromRow(row, this.env, row.url)

    try {
      const probe = await probeRemoteMcpServer(
        { url: row.url, transport: row.transport, credentials },
        this.clientDeps,
      )
      const updated = await this.db.query<RemoteMcpServerRow>(
        `UPDATE user_remote_mcp_servers
            SET tools_snapshot_json = $3::jsonb,
                last_probed_at = NOW(),
                last_probe_error = NULL,
                updated_at = NOW()
          WHERE id = $1 AND user_id = $2
          RETURNING id, user_id, name, slug, url, transport, auth_type,
                    encrypted_credentials, credentials_nonce, credentials_aad_seed,
                    credential_header_keys, enabled, tools_snapshot_json,
                    last_probed_at, last_probe_error, created_at, updated_at`,
        [id, userId, JSON.stringify(probe.tools)],
      )
      const saved = updated.rows[0] ?? row
      return { server: toPublicServerView(saved), probe }
    } catch (err) {
      const errMsg =
        err instanceof Error ? err.message.slice(0, 500) : 'Remote MCP probe failed'
      await this.db.query(
        `UPDATE user_remote_mcp_servers
            SET last_probed_at = NOW(),
                last_probe_error = $3,
                updated_at = NOW()
          WHERE id = $1 AND user_id = $2`,
        [id, userId, errMsg],
      )
      throw err
    }
  }

  async callTool(
    userId: number,
    slug: string,
    toolName: string,
    args: Record<string, unknown> = {},
  ): Promise<RemoteMcpCallResult> {
    const cleanSlug = typeof slug === 'string' ? slug.trim().toLowerCase() : ''
    if (!cleanSlug || !SLUG_RE.test(cleanSlug)) {
      throw new RemoteMcpError('BAD_REQUEST', 'Invalid Remote MCP server slug')
    }
    const res = await this.db.query<RemoteMcpServerRow>(
      `SELECT id, user_id, name, slug, url, transport, auth_type,
              encrypted_credentials, credentials_nonce, credentials_aad_seed,
              credential_header_keys, enabled, tools_snapshot_json,
              last_probed_at, last_probe_error, created_at, updated_at
         FROM user_remote_mcp_servers
        WHERE user_id = $1 AND slug = $2
        LIMIT 1`,
      [userId, cleanSlug],
    )
    const row = res.rows[0]
    if (!row) {
      throw new RemoteMcpError('NOT_FOUND', `Remote MCP server '${cleanSlug}' not found`)
    }
    if (!row.enabled) {
      throw new RemoteMcpError('DISABLED', `Remote MCP server '${cleanSlug}' is disabled`)
    }
    const credentials = decryptCredentialsFromRow(row, this.env, row.url)
    return callRemoteMcpTool(
      { url: row.url, transport: row.transport, credentials },
      toolName,
      args,
      this.clientDeps,
    )
  }

  private assertUuid(id: string): void {
    if (!UUID_RE.test(id)) {
      throw new RemoteMcpError('NOT_FOUND', 'Invalid server id')
    }
  }

  private async getRowForUser(userId: number, id: string): Promise<RemoteMcpServerRow> {
    const res = await this.db.query<RemoteMcpServerRow>(
      `SELECT id, user_id, name, slug, url, transport, auth_type,
              encrypted_credentials, credentials_nonce, credentials_aad_seed,
              credential_header_keys, enabled, tools_snapshot_json,
              last_probed_at, last_probe_error, created_at, updated_at
         FROM user_remote_mcp_servers
        WHERE id = $1 AND user_id = $2
        LIMIT 1`,
      [id, userId],
    )
    const row = res.rows[0]
    if (!row) throw new RemoteMcpError('NOT_FOUND', 'Remote MCP server not found')
    return row
  }
}

export const defaultRemoteMcpService = new RemoteMcpService()

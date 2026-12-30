/** Remote MCP server list (read) and lifecycle writes (create/update/toggle/delete). Never handles secret values. */
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { SystemActionResult } from '@openclaude/protocol'
import { query, type QueryRunner } from '../db/queries.js'
import { RemoteMcpError, validateRemoteMcpUrl } from '../mcp/remoteMcpClient.js'
import {
  isSameRemoteMcpOrigin,
  normalizeRemoteMcpSlug,
  RemoteMcpService,
  type RemoteMcpServerView,
} from '../mcp/remoteMcpService.js'
import {
  acquireDomainQuotaLock,
  MAX_PG_RECEIPT_RESULT_BYTES,
  type PgActionReceiptTxOptions,
  REMOTE_MCP_QUOTA_LOCK_DOMAIN,
  withPgActionReceipt,
} from './pgReceipts.js'
import {
  adaptCapabilitySpecToOperation,
  type SystemActionExecutionContext,
  SystemOperationRejected,
  type SystemActor,
  type SystemOperation,
  type WriteCapabilitySpec,
} from './operations.js'
import {
  boundOptionalUntrustedText,
  boundUntrustedText,
  READ_TEXT_BYTE_LIMITS,
  sanitizeUntrustedUrl,
} from './readBounds.js'

const MAX_SERVERS_PER_USER = 50
const URL_DISPLAY_SUMMARY_MAX_BYTES = 160

const SQL_SELECT_REMOTE_MCP_SERVER_ROW = `SELECT id, name, slug, url, transport, enabled, xmin::text AS version
  FROM user_remote_mcp_servers
 WHERE id = $1 AND user_id = $2::bigint`

const SQL_COUNT_USER_REMOTE_MCP_SERVERS =
  'SELECT COUNT(*)::int AS cnt FROM user_remote_mcp_servers WHERE user_id = $1::bigint'

const SQL_INSERT_REMOTE_MCP_SERVER_DISABLED_NO_AUTH = `INSERT INTO user_remote_mcp_servers (
  id, user_id, name, slug, url, transport, auth_type,
  encrypted_credentials, credentials_nonce, credentials_aad_seed,
  credential_header_keys, enabled
) VALUES ($1, $2::bigint, $3, $4, $5, $6, 'none', NULL, NULL, NULL, '[]'::jsonb, FALSE)`

const BLOCKED_INTERNAL_HOST_SUFFIXES: readonly string[] = Object.freeze([
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
  '.intranet',
  '.corp',
  '.lan',
])

const uuidSchema = z.string().uuid()
const versionSchema = z.string().regex(/^[0-9]{1,10}$/)
const transportSchema = z.enum(['streamable-http', 'sse'])
const slugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
const singleLine = (value: string) => ![...value].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
const nameSchema = z.string().trim().min(1).max(120).refine(singleLine)
const urlSchema = z.string().trim().min(1).max(2048).refine(singleLine)

function hasDisallowedControlChar(value: string, allowWhitespace: boolean): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code === 127) return true
    if (code < 32 && (!allowWhitespace || (code !== 9 && code !== 10 && code !== 13))) return true
  }
  return false
}

const listInput = z.object({
  includeTools: z.boolean().default(false),
  enabledOnly: z.boolean().default(false),
}).strict()

/**
 * P0 v2.1 §4.2 card #3 public input:
 * - Strictly enforces `enabled: false` (default false; passing `enabled: true` fails closed with `INVALID_INPUT`).
 * - Strictly enforces `auth_type: 'none'` when specified (no credentials accepted).
 */
export const mcpRemoteCreatePublicInputSchema = z
  .object({
    name: nameSchema,
    url: urlSchema,
    slug: slugSchema.optional(),
    transport: transportSchema.default('streamable-http'),
    enabled: z.literal(false).default(false),
    auth_type: z.literal('none').optional(),
  })
  .strict()

export type McpRemoteCreatePublicInput = z.infer<typeof mcpRemoteCreatePublicInputSchema>

export const mcpRemoteCreateFrozenArgsSchema = z
  .object({
    serverId: uuidSchema,
    name: nameSchema,
    slug: slugSchema,
    url: urlSchema,
    urlDisplaySummary: z
      .string()
      .min(1)
      .max(URL_DISPLAY_SUMMARY_MAX_BYTES)
      .refine(singleLine),
    transport: transportSchema,
    authType: z.literal('none'),
    enabled: z.literal(false),
  })
  .strict()

export type McpRemoteCreateFrozenArgs = z.infer<typeof mcpRemoteCreateFrozenArgsSchema>

const receiptChangeSchema = z
  .object({
    label: z
      .string()
      .min(1)
      .max(200)
      .refine(s => !hasDisallowedControlChar(s, false)),
    before: z
      .string()
      .max(500)
      .refine(s => !hasDisallowedControlChar(s, true))
      .optional(),
    after: z
      .string()
      .max(500)
      .refine(s => !hasDisallowedControlChar(s, true)),
  })
  .strict()

export const mcpRemoteCreateReceiptSchema = z
  .object({
    summary: z
      .string()
      .min(1)
      .max(4000)
      .refine(s => !hasDisallowedControlChar(s, false)),
    completion: z.literal('done'),
    effectReference: z.string().regex(/^remote-mcp:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
    code: z
      .string()
      .min(1)
      .max(200)
      .refine(s => !hasDisallowedControlChar(s, false))
      .optional(),
    changes: z.array(receiptChangeSchema).max(16).optional(),
  })
  .strict()
  .refine(
    receipt => Buffer.byteLength(JSON.stringify(receipt), 'utf8') <= MAX_PG_RECEIPT_RESULT_BYTES,
    'mcp.remote.create receipt exceeds 8 KiB UTF-8 ceiling',
  )

const updatePatchSchema = z.object({
  name: nameSchema.optional(),
  url: urlSchema.optional(),
  transport: transportSchema.optional(),
  enabled: z.boolean().optional(),
  clearCredentials: z.boolean().optional(),
}).strict().refine(v => Object.keys(v).length > 0, 'empty patch')

const updateInput = z.object({ serverId: uuidSchema, patch: updatePatchSchema }).strict()
const updateFrozen = z.object({
  serverId: uuidSchema,
  patch: updatePatchSchema,
  version: versionSchema,
  clearCredentials: z.boolean().optional(),
}).strict()

const toggleInput = z.object({ serverId: uuidSchema, enabled: z.boolean() }).strict()
const toggleFrozen = z.object({ serverId: uuidSchema, enabled: z.boolean(), version: versionSchema }).strict()

const deleteInput = z.object({ serverId: uuidSchema }).strict()
const deleteFrozen = z.object({ serverId: uuidSchema, version: versionSchema }).strict()

export interface RemoteMcpRowSnapshot {
  id: string
  name: string
  slug: string
  url: string
  transport: 'streamable-http' | 'sse'
  enabled: boolean
  version: string
}

export interface RemoteMcpOperationDeps {
  authorize(actor: SystemActor): Promise<void>
  runner?: QueryRunner
  env?: NodeJS.ProcessEnv
  listServers?: (userId: number) => Promise<RemoteMcpServerView[]>
  readServer?: (userId: string, serverId: string) => Promise<RemoteMcpRowSnapshot | null>
  countServers?: (userId: string) => Promise<number>
  effect?: (
    actor: SystemActor,
    execution: SystemActionExecutionContext,
    work: (runner: QueryRunner) => Promise<SystemActionResult>,
    options?: PgActionReceiptTxOptions,
  ) => Promise<SystemActionResult>
  /** Optional same-connection pre-commit audit hook forwarded to `withPgActionReceipt`. */
  preCommitAudit?: PgActionReceiptTxOptions['preCommitAudit']
}

function buildRemoteMcpReceiptOptions(
  execution: SystemActionExecutionContext,
  extra?: Partial<PgActionReceiptTxOptions>,
): PgActionReceiptTxOptions {
  return {
    ...(execution.proposalSource === 'pg' ? { proposalId: execution.id } : {}),
    ...(execution.idempotencyKey !== undefined ? { idempotencyKey: execution.idempotencyKey } : {}),
    ...(execution.requestBindingHash !== undefined ? { requestBindingHash: execution.requestBindingHash } : {}),
    ...(execution.frozenInputHash !== undefined ? { frozenInputHash: execution.frozenInputHash } : {}),
    ...(execution.admissionSnapshot !== undefined ? { admissionSnapshot: execution.admissionSnapshot } : {}),
    defaultChangesFromPreview: execution.preview,
    ...extra,
  }
}

function safeLabel(raw: string | null | undefined, fallback: string, max = 120): string {
  const cleaned = Array.from(raw ?? '', ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch).join('').trim().slice(0, max)
  return cleaned || fallback
}

/**
 * Produce a sanitized origin-only display summary for confirmation previews and receipts.
 * Never echoes raw untrusted paths, query parameters, fragments, or userinfo credentials.
 */
export function summarizeRemoteMcpUrlForDisplay(input: URL | string): string {
  const parsed = typeof input === 'string' ? new URL(input) : input
  const origin = `${parsed.protocol}//${parsed.host}`
  const hasPath = parsed.pathname !== '' && parsed.pathname !== '/'
  const hasQuery = parsed.search !== ''
  const suffix =
    hasPath && hasQuery
      ? '（已省略路径与查询参数）'
      : hasPath
        ? '（已省略路径）'
        : hasQuery
          ? '（已省略查询参数）'
          : ''
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  const originBudget = Math.max(16, URL_DISPLAY_SUMMARY_MAX_BYTES - suffixBytes)
  const boundedOrigin = boundUntrustedText(origin, originBudget, { singleLine: true })
  return `${boundedOrigin}${suffix}`
}

function assertNoAmbiguousOrInternalUrl(rawUrl: string, parsed: URL, allowPlainHttp: boolean): void {
  const trimmed = rawUrl.trim()
  // Reject backslashes and embedded whitespace to prevent parser/proxy authority ambiguity.
  if (trimmed.includes('\\') || /\s/.test(trimmed)) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  // Reject any '@' in the authority segment (also blocks empty-userinfo ambiguity like https://@host/).
  const schemeSep = trimmed.indexOf('://')
  if (schemeSep < 0) throw new SystemOperationRejected('INVALID_INPUT')
  const afterScheme = trimmed.slice(schemeSep + 3)
  const authorityEnd = afterScheme.search(/[/?#]/)
  const authority = authorityEnd >= 0 ? afterScheme.slice(0, authorityEnd) : afterScheme
  if (authority.includes('@')) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  if (!allowPlainHttp) {
    const host = parsed.hostname.toLowerCase()
    if (
      host.length === 0 ||
      host.endsWith('.') ||
      !host.includes('.') ||
      host === 'localhost' ||
      BLOCKED_INTERNAL_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))
    ) {
      throw new SystemOperationRejected('INVALID_INPUT')
    }
  }
}

function validateCreateUrlOrReject(
  rawUrl: string,
  env?: NodeJS.ProcessEnv,
): { normalizedUrl: string; urlDisplaySummary: string } {
  try {
    const validated = validateRemoteMcpUrl(rawUrl, { env })
    assertNoAmbiguousOrInternalUrl(rawUrl, validated.url, validated.allowPlainHttp)
    const normalizedUrl = validated.url.toString()
    return {
      normalizedUrl,
      urlDisplaySummary: summarizeRemoteMcpUrlForDisplay(validated.url),
    }
  } catch (err) {
    if (err instanceof SystemOperationRejected) throw err
    if (err instanceof RemoteMcpError) throw new SystemOperationRejected('INVALID_INPUT')
    throw err
  }
}

function validateUrlOrReject(rawUrl: string, env?: NodeJS.ProcessEnv): string {
  return validateCreateUrlOrReject(rawUrl, env).normalizedUrl
}

async function defaultReadServer(userId: string, serverId: string, runner?: QueryRunner): Promise<RemoteMcpRowSnapshot | null> {
  const res = await query<{
    id: string; name: string; slug: string; url: string; transport: 'streamable-http' | 'sse'
    enabled: boolean; version: string
  }>(
    SQL_SELECT_REMOTE_MCP_SERVER_ROW,
    [serverId, userId],
    runner,
  )
  const r = res.rows[0]
  if (!r) return null
  return { id: r.id, name: r.name, slug: r.slug, url: r.url, transport: r.transport, enabled: Boolean(r.enabled), version: r.version }
}

async function defaultCountServers(userId: string, runner?: QueryRunner): Promise<number> {
  const res = await query<{ cnt: string | number }>(SQL_COUNT_USER_REMOTE_MCP_SERVERS, [userId], runner)
  return Number(res.rows[0]?.cnt ?? 0)
}

interface RemoteMcpCreateSnapshot {
  serverCount: number
  normalizedUrl: string
  urlDisplaySummary: string
}

export function createRemoteMcpCreateSpec(
  deps: RemoteMcpOperationDeps,
): WriteCapabilitySpec<McpRemoteCreatePublicInput, RemoteMcpCreateSnapshot, McpRemoteCreateFrozenArgs> {
  const env = deps.env
  const countServers = deps.countServers ?? (uid => defaultCountServers(uid, deps.runner))
  const effectPool: Pick<Pool, 'connect'> | undefined =
    deps.runner && typeof (deps.runner as Partial<Pool>).connect === 'function'
      ? (deps.runner as unknown as Pick<Pool, 'connect'>)
      : undefined
  const runEffect = (
    actor: SystemActor,
    execution: SystemActionExecutionContext,
    work: (runner: QueryRunner) => Promise<SystemActionResult>,
    txOptions?: PgActionReceiptTxOptions,
  ): Promise<SystemActionResult> =>
    deps.effect
      ? deps.effect(actor, execution, work, txOptions)
      : withPgActionReceipt(actor, execution, work, effectPool, txOptions)

  return {
    effect: 'write',
    id: 'mcp.remote.create',
    operationVersion: 1,
    title: '新增远程 MCP 服务',
    topic: 'plugins',
    executor: 'master',
    roles: ['user', 'admin'],
    policyId: 'mcp.remote.create',
    uiRefresh: ['plugins'],
    input: {
      name: '1..120 chars',
      url: 'https:// remote MCP endpoint (SSRF-validated; no internal hosts or userinfo)',
      slug: 'optional lowercase slug',
      transport: ['streamable-http', 'sse'],
      enabled: 'must be false (default false; enable manually in browser UI after verification)',
      auth_type: 'optional "none" only (credentials must be added in browser UI)',
    },
    publicInputSchema: mcpRemoteCreatePublicInputSchema,
    frozenArgsSchema: mcpRemoteCreateFrozenArgsSchema,
    receiptSchema: mcpRemoteCreateReceiptSchema,
    maxRiskTier: 'medium',
    baseRiskTier: 'medium',
    concurrencyPolicy: 'quota_serial',
    auditSpec: {
      action: 'system_action.mcp.remote.create',
      targetType: 'user_remote_mcp_servers',
      requireSameTxAudit: true,
    },
    authorizeSubject: async actor => {
      await deps.authorize(actor)
    },
    loadSnapshot: async (actor, input) => {
      const { normalizedUrl, urlDisplaySummary } = validateCreateUrlOrReject(input.url, env)
      const serverCount = await countServers(actor.userId)
      return { serverCount, normalizedUrl, urlDisplaySummary }
    },
    evaluateRiskTier: (_actor, _input, _snapshot) => 'medium',
    freeze: (actor, input, snapshot, riskTier) => {
      if (snapshot.serverCount >= MAX_SERVERS_PER_USER) {
        throw new SystemOperationRejected('CONFLICT')
      }
      const slug = normalizeRemoteMcpSlug(input.slug, input.name)
      const serverId = randomUUID()
      const displayName = boundUntrustedText(input.name, 80, { singleLine: true }) || slug
      const frozen: McpRemoteCreateFrozenArgs = {
        serverId,
        name: input.name,
        slug,
        url: snapshot.normalizedUrl,
        urlDisplaySummary: snapshot.urlDisplaySummary,
        transport: input.transport,
        authType: 'none',
        enabled: false,
      }
      return {
        args: frozen,
        resourceKey: `remote-mcp-list:${actor.userId}`,
        preview: {
          title: '新增远程 MCP 服务',
          description:
            '将以停用且无鉴权模式登记此外部 MCP 服务（不会发起任何外部探测请求；如需凭证或启用，请在浏览器「插件 → 远程 MCP」页面手动完成）。',
          scope: '本人远程 MCP 列表',
          before: [],
          after: [
            { label: '名称', value: displayName },
            { label: 'Slug', value: frozen.slug },
            { label: '服务源摘要', value: frozen.urlDisplaySummary },
            { label: '传输协议', value: frozen.transport },
            { label: '鉴权模式', value: 'none（无凭证）' },
            { label: '初始状态', value: '停用（需在设置页手动启用）' },
          ],
          consequences: [
            '本次仅以停用且无鉴权模式保存配置，不发起任何外部网络探测请求。',
            '停用状态下 AI 回合无法调用该服务；后续可在设置页核验地址、补充加密凭证后手动启用。',
          ],
          price: { kind: 'none', label: '添加远程 MCP 不收费' },
          destructive: false,
          riskTier,
        },
      }
    },
    evaluateExecutionRiskTier: () => 'medium',
    recheckRiskOnExecute: false,
    authorizeExecution: async (actor, execution) => {
      await deps.authorize(actor)
      const args = execution.args
      if (args.enabled !== false || args.authType !== 'none') {
        throw new SystemOperationRejected('INVALID_INPUT')
      }
      const validated = validateCreateUrlOrReject(args.url, env)
      if (validated.urlDisplaySummary !== args.urlDisplaySummary) {
        throw new SystemOperationRejected('CONFLICT')
      }
    },
    execute: async (actor, execution) =>
      runEffect(
        actor,
        execution,
        async runner => {
          const args = execution.args
          if (args.enabled !== false || args.authType !== 'none') {
            throw new SystemOperationRejected('INVALID_INPUT')
          }
          await acquireDomainQuotaLock(runner, REMOTE_MCP_QUOTA_LOCK_DOMAIN, actor.userId)
          const countRes = await query<{ cnt: string | number }>(
            SQL_COUNT_USER_REMOTE_MCP_SERVERS,
            [actor.userId],
            runner,
          )
          if (Number(countRes.rows[0]?.cnt ?? 0) >= MAX_SERVERS_PER_USER) {
            throw new SystemOperationRejected('CONFLICT')
          }
          try {
            await query(
              SQL_INSERT_REMOTE_MCP_SERVER_DISABLED_NO_AUTH,
              [args.serverId, actor.userId, args.name, args.slug, args.url, args.transport],
              runner,
            )
          } catch (err) {
            if ((err as { code?: string })?.code === '23505') throw new SystemOperationRejected('CONFLICT')
            throw err
          }
          const displayName = boundUntrustedText(args.name, 80, { singleLine: true }) || args.slug
          return {
            completion: 'done',
            summary: `已添加远程 MCP 服务「${displayName}」（源 ${args.urlDisplaySummary}，初始停用且无鉴权凭证）。`,
            effectReference: `remote-mcp:${args.serverId}`,
          }
        },
        buildRemoteMcpReceiptOptions(execution, {
          quotaLock: { domain: REMOTE_MCP_QUOTA_LOCK_DOMAIN, key: actor.userId },
          ...(deps.preCommitAudit ? { preCommitAudit: deps.preCommitAudit } : {}),
        }),
      ),
  }
}

export function remoteMcpOperations(deps: RemoteMcpOperationDeps): SystemOperation[] {
  const env = deps.env
  const listServers = deps.listServers ?? (uid => new RemoteMcpService({ pool: deps.runner, env }).listServers(uid))
  const readServer = deps.readServer ?? ((uid, id) => defaultReadServer(uid, id, deps.runner))
  const effectPool: Pick<Pool, 'connect'> | undefined =
    deps.runner && typeof (deps.runner as Partial<Pool>).connect === 'function'
      ? (deps.runner as unknown as Pick<Pool, 'connect'>)
      : undefined
  const runEffect = (
    actor: SystemActor,
    execution: SystemActionExecutionContext,
    work: (runner: QueryRunner) => Promise<SystemActionResult>,
    txOptions?: PgActionReceiptTxOptions,
  ): Promise<SystemActionResult> =>
    deps.effect
      ? deps.effect(actor, execution, work, txOptions)
      : withPgActionReceipt(actor, execution, work, effectPool, txOptions)

  return [
    {
      id: 'mcp.remote.list', version: 1, topic: 'plugins', title: '查看本人远程 MCP 服务',
      executor: 'master', effect: 'read', roles: ['user', 'admin'],
      schema: listInput, input: {
        includeTools: 'boolean; default false; include tool names/descriptions',
        enabledOnly: 'boolean; default false; return only enabled servers',
      },
      authorize: deps.authorize,
      read: async (actor, raw) => {
        const { includeTools, enabledOnly } = listInput.parse(raw)
        const allServers = await listServers(Number(actor.userId))
        const servers = enabledOnly ? allServers.filter(s => Boolean(s.enabled)) : allServers
        return {
          servers: servers.map(s => ({
            id: s.id,
            name: boundUntrustedText(s.name, READ_TEXT_BYTE_LIMITS.remoteMcpName, { singleLine: true }),
            slug: boundUntrustedText(s.slug, READ_TEXT_BYTE_LIMITS.remoteMcpName, { singleLine: true }),
            url: sanitizeUntrustedUrl(s.url, READ_TEXT_BYTE_LIMITS.remoteMcpUrl),
            transport: s.transport,
            auth_type: s.authType,
            has_credentials: Boolean(s.hasCredentials),
            header_keys: (s.headerKeys ?? [])
              .slice(0, READ_TEXT_BYTE_LIMITS.remoteMcpMaxKeyCount)
              .map(k => boundUntrustedText(k, READ_TEXT_BYTE_LIMITS.remoteMcpKeyName, { singleLine: true })),
            query_param_keys: (s.queryParamKeys ?? [])
              .slice(0, READ_TEXT_BYTE_LIMITS.remoteMcpMaxKeyCount)
              .map(k => boundUntrustedText(k, READ_TEXT_BYTE_LIMITS.remoteMcpKeyName, { singleLine: true })),
            enabled: Boolean(s.enabled),
            tool_count: s.toolCount,
            ...(includeTools
              ? {
                  tools: (s.tools ?? [])
                    .slice(0, READ_TEXT_BYTE_LIMITS.remoteMcpMaxTools)
                    .map(t => ({
                      name: boundUntrustedText(t.name, READ_TEXT_BYTE_LIMITS.remoteMcpToolName, { singleLine: true }),
                      description: boundUntrustedText(t.description, READ_TEXT_BYTE_LIMITS.remoteMcpToolDescription),
                    })),
                }
              : {}),
            last_probed_at: s.lastProbedAt,
            last_probe_error: s.lastProbeError == null
              ? null
              : (boundOptionalUntrustedText(s.lastProbeError, READ_TEXT_BYTE_LIMITS.remoteMcpLastError, { singleLine: true })?.text ?? null),
            created_at: s.createdAt,
            updated_at: s.updatedAt,
          })),
        }
      },
    },
    adaptCapabilitySpecToOperation(createRemoteMcpCreateSpec(deps)),
    {
      id: 'mcp.remote.update', version: 1, topic: 'plugins', title: '修改远程 MCP 配置',
      executor: 'master', effect: 'write', riskTier: 'medium', roles: ['user', 'admin'],
      uiRefresh: ['plugins'],
      schema: updateInput, frozenSchema: updateFrozen,
      input: {
        serverId: 'owned remote MCP UUID',
        patch: {
          name: 'optional string (1..120 chars)',
          url: 'optional https URL (SSRF-validated)',
          transport: ['streamable-http', 'sse'],
          enabled: 'optional boolean',
          clearCredentials: 'optional boolean (true clears stored encrypted credentials and resets auth_type to none)',
        },
      },
      authorize: deps.authorize,
      prepare: async (actor, raw) => {
        const parsed = updateInput.parse(raw)
        const current = await readServer(actor.userId, parsed.serverId)
        if (!current) throw new SystemOperationRejected('NOT_FOUND')
        const patch: z.infer<typeof updatePatchSchema> = { ...parsed.patch }
        if (patch.url !== undefined) patch.url = validateUrlOrReject(patch.url, env)
        const originChanged =
          patch.url !== undefined && !isSameRemoteMcpOrigin(current.url, patch.url)
        const clearCredentials = originChanged || patch.clearCredentials === true
        const before: { label: string; value: string }[] = []
        const after: { label: string; value: string }[] = []
        if (patch.name !== undefined) { before.push({ label: '名称', value: safeLabel(current.name, current.slug) }); after.push({ label: '名称', value: safeLabel(patch.name, current.slug) }) }
        if (patch.url !== undefined) { before.push({ label: '服务地址', value: current.url }); after.push({ label: '服务地址', value: patch.url }) }
        if (patch.transport !== undefined) { before.push({ label: '传输协议', value: current.transport }); after.push({ label: '传输协议', value: patch.transport }) }
        if (patch.enabled !== undefined) { before.push({ label: '启用状态', value: current.enabled ? '启用' : '停用' }); after.push({ label: '启用状态', value: patch.enabled ? '启用' : '停用' }) }
        if (clearCredentials) {
          before.push({ label: '鉴权凭证', value: originChanged ? '绑定于原服务源' : '已保存（加密）' })
          after.push({
            label: '鉴权凭证',
            value: originChanged
              ? '跨源修改将清空旧凭证并重置为无鉴权（需重新录入）'
              : '清空已保存凭证并重置为无鉴权（需重新录入）',
          })
        }
        return {
          args: {
            serverId: parsed.serverId,
            patch,
            version: current.version,
            clearCredentials,
          },
          expectedVersion: current.version,
          resourceKey: `remote-mcp:${actor.userId}:${parsed.serverId}`,
          preview: {
            title: '修改远程 MCP 配置',
            description: originChanged
              ? `更新远程 MCP 服务「${safeLabel(current.name, current.slug)}」的基础配置（跨源更改服务地址将清空已保存的加密凭证，防止旧密钥转发到新目标）。`
              : clearCredentials
                ? `更新远程 MCP 服务「${safeLabel(current.name, current.slug)}」的配置并清空已保存的加密凭证。`
                : `更新远程 MCP 服务「${safeLabel(current.name, current.slug)}」的基础配置（同源修改，不改动已保存的加密凭证）。`,
            scope: parsed.serverId,
            before, after,
            consequences: clearCredentials
              ? [
                  originChanged
                    ? '服务源（协议/主机/端口）发生变更，已保存的 Token、鉴权 Header 和秘密查询参数将被强制清空并重置为无鉴权，保存后请在设置页重新录入凭证。'
                    : '已保存的 Token、鉴权 Header 和秘密查询参数将被清空并重置为无鉴权，如需认证请在设置页重新录入凭证。',
                  '旧的工具列表快照将被清空，需重新探测。',
                ]
              : [
                  '若更改地址或协议，旧的工具列表快照将被清空，需重新探测。',
                  '同源修改不会暴露或修改已加密存储的鉴权凭证。',
                ],
            price: { kind: 'none', label: '修改远程 MCP 不收费' },
            destructive: clearCredentials,
          },
        }
      },
      authorizeExecution: async (actor, execution) => {
        await deps.authorize(actor)
        const args = updateFrozen.parse(execution.args)
        if (args.patch.url !== undefined) {
          validateUrlOrReject(args.patch.url, env)
          const current = await readServer(actor.userId, args.serverId)
          if (
            current &&
            !isSameRemoteMcpOrigin(current.url, args.patch.url) &&
            args.clearCredentials !== true
          ) {
            throw new SystemOperationRejected('CONFLICT')
          }
        }
        if (execution.expectedVersion !== args.version) throw new SystemOperationRejected('CONFLICT')
      },
      execute: async (actor, execution) => runEffect(actor, execution, async runner => {
        const args = updateFrozen.parse(execution.args)
        const connChanged = args.patch.url !== undefined || args.patch.transport !== undefined || args.clearCredentials === true
        const clearCredentials = args.clearCredentials === true
        const res = await query(
          `UPDATE user_remote_mcp_servers
              SET name = COALESCE($3, name),
                  url = COALESCE($4, url),
                  transport = COALESCE($5, transport),
                  enabled = COALESCE($6, enabled),
                  auth_type = CASE WHEN $8::boolean THEN 'none' ELSE auth_type END,
                  encrypted_credentials = CASE WHEN $8::boolean THEN NULL ELSE encrypted_credentials END,
                  credentials_nonce = CASE WHEN $8::boolean THEN NULL ELSE credentials_nonce END,
                  credentials_aad_seed = CASE WHEN $8::boolean THEN NULL ELSE credentials_aad_seed END,
                  credential_header_keys = CASE WHEN $8::boolean THEN '[]'::jsonb ELSE credential_header_keys END,
                  tools_snapshot_json = CASE WHEN $7::boolean THEN '[]'::jsonb ELSE tools_snapshot_json END,
                  last_probed_at = CASE WHEN $7::boolean THEN NULL ELSE last_probed_at END,
                  last_probe_error = CASE WHEN $7::boolean THEN NULL ELSE last_probe_error END,
                  updated_at = NOW()
            WHERE id = $1 AND user_id = $2::bigint AND xmin::text = $9`,
          [
            args.serverId,
            actor.userId,
            args.patch.name ?? null,
            args.patch.url ?? null,
            args.patch.transport ?? null,
            args.patch.enabled ?? null,
            connChanged,
            clearCredentials,
            args.version,
          ],
          runner,
        )
        if ((res.rowCount ?? 0) === 0) {
          const exists = await query('SELECT 1 FROM user_remote_mcp_servers WHERE id = $1 AND user_id = $2::bigint', [args.serverId, actor.userId], runner)
          throw new SystemOperationRejected((exists.rowCount ?? 0) > 0 ? 'CONFLICT' : 'NOT_FOUND')
        }
        const targetLabel = safeLabel(
          args.patch.name ?? execution.preview?.before?.find(f => f.label === '名称')?.value,
          execution.preview?.description?.match(/「([^」]+)」/)?.[1] ?? args.serverId,
          80,
        )
        return {
          completion: 'done',
          summary: clearCredentials
            ? `已更新远程 MCP 服务「${targetLabel}」的配置；因目标源变更已清空旧凭证，请重新录入。`
            : `已更新远程 MCP 服务「${targetLabel}」的配置。`,
          effectReference: `remote-mcp:${args.serverId}`,
        }
      }, buildRemoteMcpReceiptOptions(execution)),
    },
    {
      id: 'mcp.remote.toggle', version: 1, topic: 'plugins', title: '启用或停用远程 MCP 服务',
      executor: 'master', effect: 'write', riskTier: 'medium', roles: ['user', 'admin'],
      uiRefresh: ['plugins'],
      schema: toggleInput, frozenSchema: toggleFrozen,
      input: { serverId: 'owned remote MCP UUID', enabled: 'boolean' },
      authorize: deps.authorize,
      prepare: async (actor, raw) => {
        const parsed = toggleInput.parse(raw)
        const current = await readServer(actor.userId, parsed.serverId)
        if (!current) throw new SystemOperationRejected('NOT_FOUND')
        const label = safeLabel(current.name, current.slug)
        return {
          args: { serverId: parsed.serverId, enabled: parsed.enabled, version: current.version },
          expectedVersion: current.version,
          resourceKey: `remote-mcp:${actor.userId}:${parsed.serverId}`,
          preview: {
            title: parsed.enabled ? '启用远程 MCP 服务' : '停用远程 MCP 服务',
            description: `切换远程 MCP 服务「${label}」的启用状态。`,
            scope: parsed.serverId,
            before: [{ label: '服务', value: label }, { label: '状态', value: current.enabled ? '已启用' : '已停用' }],
            after: [{ label: '服务', value: label }, { label: '状态', value: parsed.enabled ? '已启用' : '已停用' }],
            consequences: [
              parsed.enabled ? '启用后新回合中 AI 可调用该远程 MCP 提供的工具。' : '停用后新回合将无法调用该服务，但配置和凭证会保留。',
            ],
            price: { kind: 'none', label: '开关远程 MCP 不收费' },
            destructive: false,
          },
        }
      },
      authorizeExecution: async (actor, execution) => {
        await deps.authorize(actor)
        const args = toggleFrozen.parse(execution.args)
        if (execution.expectedVersion !== args.version) throw new SystemOperationRejected('CONFLICT')
      },
      execute: async (actor, execution) => runEffect(actor, execution, async runner => {
        const args = toggleFrozen.parse(execution.args)
        const res = await query(
          'UPDATE user_remote_mcp_servers SET enabled = $3, updated_at = NOW() WHERE id = $1 AND user_id = $2::bigint AND xmin::text = $4',
          [args.serverId, actor.userId, args.enabled, args.version],
          runner,
        )
        if ((res.rowCount ?? 0) === 0) {
          const exists = await query('SELECT 1 FROM user_remote_mcp_servers WHERE id = $1 AND user_id = $2::bigint', [args.serverId, actor.userId], runner)
          throw new SystemOperationRejected((exists.rowCount ?? 0) > 0 ? 'CONFLICT' : 'NOT_FOUND')
        }
        const targetLabel = safeLabel(execution.preview.before.find(f => f.label === '服务')?.value, args.serverId, 80)
        return {
          completion: 'done',
          summary: args.enabled ? `已启用远程 MCP 服务「${targetLabel}」。` : `已停用远程 MCP 服务「${targetLabel}」。`,
          effectReference: `remote-mcp:${args.serverId}`,
        }
      }, buildRemoteMcpReceiptOptions(execution)),
    },
    {
      id: 'mcp.remote.delete', version: 1, topic: 'plugins', title: '删除远程 MCP 服务',
      executor: 'master', effect: 'write', riskTier: 'high', roles: ['user', 'admin'],
      uiRefresh: ['plugins'],
      schema: deleteInput, frozenSchema: deleteFrozen,
      input: { serverId: 'owned remote MCP UUID to delete permanently' },
      authorize: deps.authorize,
      prepare: async (actor, raw) => {
        const parsed = deleteInput.parse(raw)
        const current = await readServer(actor.userId, parsed.serverId)
        if (!current) throw new SystemOperationRejected('NOT_FOUND')
        const label = safeLabel(current.name, current.slug)
        return {
          args: { serverId: parsed.serverId, version: current.version },
          expectedVersion: current.version,
          resourceKey: `remote-mcp:${actor.userId}:${parsed.serverId}`,
          preview: {
            title: '删除远程 MCP 服务（不可恢复）',
            description: '删除后该远程 MCP 配置及已保存的加密凭证将被永久清除。',
            scope: parsed.serverId,
            before: [
              { label: '服务名称', value: label },
              { label: '服务地址', value: current.url },
            ],
            after: [{ label: '操作结果', value: '永久删除' }],
            consequences: [
              '此操作不可恢复，如需再次使用需重新配置地址与凭证。',
              '不会影响其他远程 MCP 或本机插件。',
            ],
            price: { kind: 'none', label: '删除远程 MCP 不收费' },
            destructive: true,
          },
        }
      },
      authorizeExecution: async (actor, execution) => {
        await deps.authorize(actor)
        const args = deleteFrozen.parse(execution.args)
        if (execution.expectedVersion !== args.version) throw new SystemOperationRejected('CONFLICT')
      },
      execute: async (actor, execution) => runEffect(actor, execution, async runner => {
        const args = deleteFrozen.parse(execution.args)
        const res = await query(
          'DELETE FROM user_remote_mcp_servers WHERE id = $1 AND user_id = $2::bigint AND xmin::text = $3',
          [args.serverId, actor.userId, args.version],
          runner,
        )
        if ((res.rowCount ?? 0) === 0) {
          const exists = await query('SELECT 1 FROM user_remote_mcp_servers WHERE id = $1 AND user_id = $2::bigint', [args.serverId, actor.userId], runner)
          throw new SystemOperationRejected((exists.rowCount ?? 0) > 0 ? 'CONFLICT' : 'NOT_FOUND')
        }
        const deletedLabel = safeLabel(execution.preview.before.find(f => f.label === '服务名称')?.value, args.serverId, 80)
        return { completion: 'done', summary: `已永久删除远程 MCP 服务「${deletedLabel}」。`, effectReference: `remote-mcp:${args.serverId}` }
      }, buildRemoteMcpReceiptOptions(execution)),
    },
  ]
}

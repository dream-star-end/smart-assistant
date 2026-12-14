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
  type PgActionReceiptTxOptions,
  REMOTE_MCP_QUOTA_LOCK_DOMAIN,
  withPgActionReceipt,
} from './pgReceipts.js'
import {
  type SystemActionExecutionContext,
  SystemOperationRejected,
  type SystemActor,
  type SystemOperation,
} from './operations.js'
import {
  boundOptionalUntrustedText,
  boundUntrustedText,
  READ_TEXT_BYTE_LIMITS,
  sanitizeUntrustedUrl,
} from './readBounds.js'

const MAX_SERVERS_PER_USER = 50
const uuidSchema = z.string().uuid()
const versionSchema = z.string().regex(/^[0-9]{1,10}$/)
const transportSchema = z.enum(['streamable-http', 'sse'])
const slugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
const singleLine = (value: string) => ![...value].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
const nameSchema = z.string().trim().min(1).max(120).refine(singleLine)
const urlSchema = z.string().trim().min(1).max(2048).refine(singleLine)

const listInput = z.object({ includeTools: z.boolean().default(false) }).strict()

const createInput = z.object({
  name: nameSchema,
  url: urlSchema,
  slug: slugSchema.optional(),
  transport: transportSchema.default('streamable-http'),
  enabled: z.boolean().default(true),
}).strict()

const createFrozen = z.object({
  serverId: uuidSchema,
  name: nameSchema,
  slug: slugSchema,
  url: urlSchema,
  transport: transportSchema,
  enabled: z.boolean(),
}).strict()

const updatePatchSchema = z.object({
  name: nameSchema.optional(),
  url: urlSchema.optional(),
  transport: transportSchema.optional(),
  enabled: z.boolean().optional(),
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

function validateUrlOrReject(rawUrl: string, env?: NodeJS.ProcessEnv): string {
  try {
    return validateRemoteMcpUrl(rawUrl, { env }).url.toString()
  } catch (err) {
    if (err instanceof RemoteMcpError) throw new SystemOperationRejected('INVALID_INPUT')
    throw err
  }
}

async function defaultReadServer(userId: string, serverId: string, runner?: QueryRunner): Promise<RemoteMcpRowSnapshot | null> {
  const res = await query<{
    id: string; name: string; slug: string; url: string; transport: 'streamable-http' | 'sse'
    enabled: boolean; version: string
  }>(
    `SELECT id, name, slug, url, transport, enabled, xmin::text AS version
       FROM user_remote_mcp_servers
      WHERE id = $1 AND user_id = $2::bigint`,
    [serverId, userId],
    runner,
  )
  const r = res.rows[0]
  if (!r) return null
  return { id: r.id, name: r.name, slug: r.slug, url: r.url, transport: r.transport, enabled: Boolean(r.enabled), version: r.version }
}

async function defaultCountServers(userId: string, runner?: QueryRunner): Promise<number> {
  const res = await query<{ cnt: string | number }>('SELECT COUNT(*)::int AS cnt FROM user_remote_mcp_servers WHERE user_id = $1::bigint', [userId], runner)
  return Number(res.rows[0]?.cnt ?? 0)
}

export function remoteMcpOperations(deps: RemoteMcpOperationDeps): SystemOperation[] {
  const env = deps.env ?? process.env
  const listServers = deps.listServers ?? (uid => new RemoteMcpService({ pool: deps.runner, env }).listServers(uid))
  const readServer = deps.readServer ?? ((uid, id) => defaultReadServer(uid, id, deps.runner))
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

  return [
    {
      id: 'mcp.remote.list', version: 1, topic: 'plugins', title: '查看本人远程 MCP 服务',
      executor: 'master', effect: 'read', roles: ['user', 'admin'],
      schema: listInput, input: { includeTools: 'boolean; default false; include tool names/descriptions' },
      authorize: deps.authorize,
      read: async (actor, raw) => {
        const { includeTools } = listInput.parse(raw)
        const servers = await listServers(Number(actor.userId))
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
    {
      id: 'mcp.remote.create', version: 1, topic: 'plugins', title: '新增远程 MCP 服务',
      executor: 'master', effect: 'write', riskTier: 'medium', roles: ['user', 'admin'],
      schema: createInput, frozenSchema: createFrozen,
      input: { name: '1..120 chars', url: 'https:// remote MCP endpoint (SSRF-validated)', slug: 'optional lowercase slug', transport: ['streamable-http', 'sse'], enabled: 'boolean; default true; note: credentials must be added in browser UI' },
      authorize: deps.authorize,
      prepare: async (actor, raw) => {
        const parsed = createInput.parse(raw)
        const normalizedUrl = validateUrlOrReject(parsed.url, env)
        if (await countServers(actor.userId) >= MAX_SERVERS_PER_USER) throw new SystemOperationRejected('CONFLICT')
        const slug = normalizeRemoteMcpSlug(parsed.slug, parsed.name)
        const serverId = randomUUID()
        const frozen = { serverId, name: parsed.name, slug, url: normalizedUrl, transport: parsed.transport, enabled: parsed.enabled }
        return {
          args: frozen,
          resourceKey: `remote-mcp-list:${actor.userId}`,
          preview: {
            title: '新增远程 MCP 服务',
            description: '将此外部 MCP 服务接入本人账号（无鉴权模式；若需 Token/Header 凭证请在浏览器「插件 → 远程 MCP」页面安全录入）。',
            scope: '本人远程 MCP 列表',
            before: [],
            after: [
              { label: '名称', value: safeLabel(frozen.name, frozen.slug) },
              { label: 'Slug', value: frozen.slug },
              { label: '服务地址', value: frozen.url },
              { label: '传输协议', value: frozen.transport },
              { label: '初始状态', value: frozen.enabled ? '启用' : '停用' },
            ],
            consequences: [
              '启用后新回合中 AI 可调用该远程 MCP 暴露的工具，数据会发送至目标地址。',
              '本次创建不含任何鉴权密钥，后续可在设置页补充加密凭证并执行探测。',
            ],
            price: { kind: 'none', label: '添加远程 MCP 不收费' },
            destructive: false,
          },
        }
      },
      authorizeExecution: async (actor, execution) => {
        await deps.authorize(actor)
        const args = createFrozen.parse(execution.args)
        validateUrlOrReject(args.url, env)
      },
      execute: async (actor, execution) =>
        runEffect(
          actor,
          execution,
          async runner => {
            const args = createFrozen.parse(execution.args)
            await acquireDomainQuotaLock(runner, REMOTE_MCP_QUOTA_LOCK_DOMAIN, actor.userId)
            const countRes = await query<{ cnt: string | number }>('SELECT COUNT(*)::int AS cnt FROM user_remote_mcp_servers WHERE user_id = $1::bigint', [actor.userId], runner)
            if (Number(countRes.rows[0]?.cnt ?? 0) >= MAX_SERVERS_PER_USER) throw new SystemOperationRejected('CONFLICT')
            try {
              await query(
                `INSERT INTO user_remote_mcp_servers (
                   id, user_id, name, slug, url, transport, auth_type,
                   encrypted_credentials, credentials_nonce, credentials_aad_seed,
                   credential_header_keys, enabled
                 ) VALUES ($1, $2::bigint, $3, $4, $5, $6, 'none', NULL, NULL, NULL, '[]'::jsonb, $7)`,
                [args.serverId, actor.userId, args.name, args.slug, args.url, args.transport, args.enabled],
                runner,
              )
            } catch (err) {
              if ((err as { code?: string })?.code === '23505') throw new SystemOperationRejected('CONFLICT')
              throw err
            }
            return { completion: 'done', summary: `已添加远程 MCP 服务「${safeLabel(args.name, args.slug)}」。`, effectReference: `remote-mcp:${args.serverId}` }
          },
          buildRemoteMcpReceiptOptions(execution, {
            quotaLock: { domain: REMOTE_MCP_QUOTA_LOCK_DOMAIN, key: actor.userId },
          }),
        ),
    },
    {
      id: 'mcp.remote.update', version: 1, topic: 'plugins', title: '修改远程 MCP 配置',
      executor: 'master', effect: 'write', riskTier: 'medium', roles: ['user', 'admin'],
      schema: updateInput, frozenSchema: updateFrozen,
      input: { serverId: 'owned remote MCP UUID', patch: { name: 'optional string', url: 'optional https URL', transport: ['streamable-http', 'sse'], enabled: 'optional boolean' } },
      authorize: deps.authorize,
      prepare: async (actor, raw) => {
        const parsed = updateInput.parse(raw)
        const current = await readServer(actor.userId, parsed.serverId)
        if (!current) throw new SystemOperationRejected('NOT_FOUND')
        const patch: z.infer<typeof updatePatchSchema> = { ...parsed.patch }
        if (patch.url !== undefined) patch.url = validateUrlOrReject(patch.url, env)
        const originChanged =
          patch.url !== undefined && !isSameRemoteMcpOrigin(current.url, patch.url)
        const before: { label: string; value: string }[] = []
        const after: { label: string; value: string }[] = []
        if (patch.name !== undefined) { before.push({ label: '名称', value: safeLabel(current.name, current.slug) }); after.push({ label: '名称', value: safeLabel(patch.name, current.slug) }) }
        if (patch.url !== undefined) { before.push({ label: '服务地址', value: current.url }); after.push({ label: '服务地址', value: patch.url }) }
        if (patch.transport !== undefined) { before.push({ label: '传输协议', value: current.transport }); after.push({ label: '传输协议', value: patch.transport }) }
        if (patch.enabled !== undefined) { before.push({ label: '启用状态', value: current.enabled ? '启用' : '停用' }); after.push({ label: '启用状态', value: patch.enabled ? '启用' : '停用' }) }
        if (originChanged) {
          before.push({ label: '鉴权凭证', value: '绑定于原服务源' })
          after.push({ label: '鉴权凭证', value: '跨源修改将清空旧凭证并重置为无鉴权（需重新录入）' })
        }
        return {
          args: {
            serverId: parsed.serverId,
            patch,
            version: current.version,
            clearCredentials: originChanged,
          },
          expectedVersion: current.version,
          resourceKey: `remote-mcp:${actor.userId}:${parsed.serverId}`,
          preview: {
            title: '修改远程 MCP 配置',
            description: originChanged
              ? `更新远程 MCP 服务「${safeLabel(current.name, current.slug)}」的基础配置（跨源更改服务地址将清空已保存的加密凭证，防止旧密钥转发到新目标）。`
              : `更新远程 MCP 服务「${safeLabel(current.name, current.slug)}」的基础配置（同源修改，不改动已保存的加密凭证）。`,
            scope: parsed.serverId,
            before, after,
            consequences: originChanged
              ? [
                  '服务源（协议/主机/端口）发生变更，已保存的 Token、鉴权 Header 和秘密查询参数将被强制清空并重置为无鉴权，保存后请在设置页重新录入凭证。',
                  '旧的工具列表快照将被清空，需重新探测。',
                ]
              : [
                  '若更改地址或协议，旧的工具列表快照将被清空，需重新探测。',
                  '同源修改不会暴露或修改已加密存储的鉴权凭证。',
                ],
            price: { kind: 'none', label: '修改远程 MCP 不收费' },
            destructive: originChanged,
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
        const connChanged = args.patch.url !== undefined || args.patch.transport !== undefined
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

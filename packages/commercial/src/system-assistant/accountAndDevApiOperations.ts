/** Account profile read and Developer API key list/usage/update/revoke (zero secrets, never returns keyHash/password/tokens). */
import { z } from 'zod'
import type { Pool } from 'pg'
import type { SystemActionExecution } from '@openclaude/storage'
import type { SystemActionResult } from '@openclaude/protocol'
import {
  ApiKeyRepoError,
  makePgApiKeyRepo,
  type ApiKeyPatch,
  type ApiKeySummary,
} from '../auth/apiKeyRepo.js'
import { isDeveloperApiPublic } from '../auth/developerApiPolicy.js'
import {
  getApiKeyUsageReport,
  type ApiKeyUsageReport,
  type UsageWindow,
} from '../billing/apiKeyUsageReport.js'
import { getPool } from '../db/index.js'
import { query, type QueryRunner } from '../db/queries.js'
import { readWechatBindingStatus } from '../db/sessions/pgSystemAssistantStore.js'
import { withPgActionReceipt } from './pgReceipts.js'
import { boundUntrustedText } from './readBounds.js'
import { SystemOperationRejected, type SystemActor, type SystemOperation } from './operations.js'

const PG_BIGINT_MAX = 9223372036854775807n
const singleLine = (v: string) => ![...v].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)

const emptySchema = z.object({}).strict()
const keyIdSchema = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(v => BigInt(v) <= PG_BIGINT_MAX)
const versionSchema = z.string().regex(/^[0-9]{1,10}$/)
const revokeInput = z.object({ keyId: keyIdSchema }).strict()
const revokeFrozen = z.object({ keyId: keyIdSchema, version: versionSchema }).strict()

const usageInput = z.object({
  window: z.enum(['24h', '7d', '30d']).default('7d'),
  keyId: keyIdSchema.optional(),
}).strict()

const creditLimitInputSchema = z.union([
  z.null(),
  z.string().trim().regex(/^[1-9][0-9]{0,18}$/).refine(v => BigInt(v) <= PG_BIGINT_MAX),
  z.number().int().positive().safe(),
])

const creditLimitFrozenSchema = z.union([
  z.null(),
  z.string().regex(/^[1-9][0-9]{0,18}$/).refine(v => BigInt(v) <= PG_BIGINT_MAX),
])

const expiresAtInputSchema = z.union([
  z.null(),
  z.string().trim().min(1).max(64).refine(v => !Number.isNaN(new Date(v).getTime())),
])

const allowedModelsSchema = z.union([
  z.null(),
  z.array(z.string().trim().min(1).max(120).refine(singleLine)).min(1).max(100),
])

const rpmLimitSchema = z.union([
  z.null(),
  z.number().int().min(1).max(10_000),
])

const updatePatchInput = z.object({
  label: z.string().trim().min(1).max(80).refine(singleLine).optional(),
  disabled: z.boolean().optional(),
  credit_limit: creditLimitInputSchema.optional(),
  expires_at: expiresAtInputSchema.optional(),
  allowed_models: allowedModelsSchema.optional(),
  rpm_limit: rpmLimitSchema.optional(),
}).strict().refine(v => Object.keys(v).length > 0, 'empty patch')

const updatePatchFrozen = z.object({
  label: z.string().min(1).max(80).refine(singleLine).optional(),
  disabled: z.boolean().optional(),
  credit_limit: creditLimitFrozenSchema.optional(),
  expires_at: z.union([z.null(), z.string().min(1).max(64)]).optional(),
  allowed_models: allowedModelsSchema.optional(),
  rpm_limit: rpmLimitSchema.optional(),
}).strict().refine(v => Object.keys(v).length > 0, 'empty patch')

const updateInput = z.object({ keyId: keyIdSchema, patch: updatePatchInput }).strict()
const updateFrozen = z.object({ keyId: keyIdSchema, patch: updatePatchFrozen, version: versionSchema }).strict()

export interface AccountProfileView {
  id: string
  email: string
  email_verified: boolean
  role: 'user' | 'admin'
  display_name: string | null
  created_at: string
  org: { id: string; name: string; role: string; status: string } | null
  bindings: {
    oauth: { provider: string; username: string | null; linked_at: string }[]
    github: { linked: boolean; login?: string; linked_at?: string }
    wechat: { bound: boolean; status?: string }
    qq: { bound: boolean; bound_at?: string }
  }
}

export interface DevApiKeySnapshot {
  id: string
  label: string
  keyPrefix: string
  createdAt: string
  lastUsedAt: string | null
  disabledAt?: string | null
  creditLimit?: string | null
  expiresAt?: string | null
  allowedModels?: string[] | null
  rpmLimit?: number | null
  version: string
}

export interface AccountAndDevApiOperationDeps {
  authorize(actor: SystemActor): Promise<void>
  runner?: QueryRunner
  isSelfhost?: boolean
  env?: NodeJS.ProcessEnv
  readAccountProfile?: (userId: string) => Promise<AccountProfileView | null>
  listApiKeys?: (userId: bigint) => Promise<ApiKeySummary[]>
  readApiKeyForRevoke?: (userId: string, keyId: string) => Promise<DevApiKeySnapshot | null>
  readApiKeyForUpdate?: (userId: string, keyId: string) => Promise<DevApiKeySnapshot | null>
  updateApiKeyInTx?: (runner: QueryRunner, userId: bigint, keyId: bigint, patch: ApiKeyPatch) => Promise<ApiKeySummary | null>
  readApiKeyUsage?: (userId: string, window: UsageWindow, keyId: string | null) => Promise<ApiKeyUsageReport>
  effect?: (actor: SystemActor, execution: SystemActionExecution, work: (runner: QueryRunner) => Promise<SystemActionResult>) => Promise<SystemActionResult>
}

function safeLabel(raw: string | null | undefined, fallback: string, max = 120): string {
  const cleaned = Array.from(raw ?? '', ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch).join('').trim().slice(0, max)
  return cleaned || fallback
}

function isoOrStr(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : String(v)
}

function dedupeModels(models: string[] | null): string[] | null {
  if (models === null) return null
  const seen = new Set<string>()
  const out: string[] = []
  for (const m of models) {
    const trimmed = m.trim()
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  return out
}

function formatModelsSummary(models: string[] | null | undefined): string {
  if (!models || models.length === 0) return '全部已授权模型'
  return models.length <= 4 ? models.join(', ') : `${models.slice(0, 4).join(', ')} 等 ${models.length} 个`
}

async function defaultReadAccountProfile(userId: string, runner?: QueryRunner): Promise<AccountProfileView | null> {
  const [userRes, oauthRes, githubRes, wx, qqRes] = await Promise.all([
    query<{
      id: string; email: string; email_verified: boolean; role: 'user' | 'admin'
      display_name: string | null; created_at: Date | string
      org_id: string | null; org_name: string | null; org_role: string | null; org_status: string | null
    }>(
      `SELECT u.id::text AS id, u.email, u.email_verified, u.role, u.display_name, u.created_at,
              o.id::text AS org_id, o.name AS org_name, om.org_role, o.status AS org_status
         FROM users u
         LEFT JOIN org_memberships om ON om.user_id = u.id AND om.status = 'active'
         LEFT JOIN orgs o ON o.id = om.org_id
        WHERE u.id = $1::bigint AND u.status = 'active' AND u.deleted_at IS NULL`,
      [userId],
      runner,
    ),
    query<{ provider: string; username: string | null; created_at: Date | string }>(
      'SELECT provider, username, created_at FROM oauth_identities WHERE user_id = $1::bigint ORDER BY created_at ASC',
      [userId],
      runner,
    ),
    query<{ login: string; linked_at: Date | string }>(
      'SELECT login, linked_at FROM github_links WHERE user_id = $1::bigint AND revoked_at IS NULL LIMIT 1',
      [userId],
      runner,
    ),
    readWechatBindingStatus(`c:${userId}`, runner),
    query<{ bound_at: string }>(
      'SELECT bound_at::text AS bound_at FROM qq_bot_bindings WHERE user_id = $1::bigint LIMIT 1',
      [userId],
      runner,
    ).catch(() => ({ rows: [] as { bound_at: string }[] })),
  ])
  const u = userRes.rows[0]
  if (!u) return null
  const gh = githubRes.rows[0]
  const qq = qqRes.rows[0]
  const qqBoundMs = qq ? Number(qq.bound_at) : Number.NaN
  return {
    id: u.id,
    email: u.email,
    email_verified: Boolean(u.email_verified),
    role: u.role,
    display_name: u.display_name ?? null,
    created_at: isoOrStr(u.created_at),
    org: u.org_id && u.org_name && u.org_role && u.org_status
      ? { id: u.org_id, name: u.org_name, role: u.org_role, status: u.org_status }
      : null,
    bindings: {
      oauth: oauthRes.rows.map(r => ({ provider: r.provider, username: r.username ?? null, linked_at: isoOrStr(r.created_at) })),
      github: gh ? { linked: true, login: gh.login, linked_at: isoOrStr(gh.linked_at) } : { linked: false },
      wechat: wx ? { bound: true, status: wx.status } : { bound: false },
      qq: qq ? { bound: true, ...(Number.isFinite(qqBoundMs) ? { bound_at: new Date(qqBoundMs).toISOString() } : {}) } : { bound: false },
    },
  }
}

// Never selects key_hash.
async function defaultReadApiKeySnapshot(userId: string, keyId: string, runner?: QueryRunner): Promise<DevApiKeySnapshot | null> {
  const res = await query<{
    id: string; label: string; key_prefix: string; created_at: Date | string
    last_used_at: Date | string | null; disabled_at: Date | string | null
    credit_limit: string | null; expires_at: Date | string | null
    allowed_models: string[] | null; rpm_limit: number | null; version: string
  }>(
    `SELECT id::text AS id, label, key_prefix, created_at, last_used_at, disabled_at,
            credit_limit::text AS credit_limit, expires_at, allowed_models, rpm_limit,
            xmin::text AS version
       FROM user_api_keys
      WHERE id = $1::bigint AND user_id = $2::bigint AND revoked_at IS NULL`,
    [keyId, userId],
    runner,
  )
  const r = res.rows[0]
  if (!r) return null
  return {
    id: r.id,
    label: r.label,
    keyPrefix: r.key_prefix,
    createdAt: isoOrStr(r.created_at),
    lastUsedAt: r.last_used_at ? isoOrStr(r.last_used_at) : null,
    disabledAt: r.disabled_at ? isoOrStr(r.disabled_at) : null,
    creditLimit: r.credit_limit ?? null,
    expiresAt: r.expires_at ? isoOrStr(r.expires_at) : null,
    allowedModels: Array.isArray(r.allowed_models) ? r.allowed_models : null,
    rpmLimit: typeof r.rpm_limit === 'number' ? r.rpm_limit : null,
    version: r.version,
  }
}

export function accountAndDevApiOperations(deps: AccountAndDevApiOperationDeps): SystemOperation[] {
  const readAccountProfile = deps.readAccountProfile ?? (uid => defaultReadAccountProfile(uid, deps.runner))
  const listApiKeys = deps.listApiKeys ?? (uid => makePgApiKeyRepo((deps.runner ?? getPool()) as unknown as Pool).list(uid))
  const readApiKeyForRevoke = deps.readApiKeyForRevoke ?? ((uid, id) => defaultReadApiKeySnapshot(uid, id, deps.runner))
  const readApiKeyForUpdate = deps.readApiKeyForUpdate ?? deps.readApiKeyForRevoke ?? ((uid, id) => defaultReadApiKeySnapshot(uid, id, deps.runner))
  const updateApiKeyInTx = deps.updateApiKeyInTx ?? ((runner, uid, id, patch) =>
    makePgApiKeyRepo(runner as unknown as Pool).update(uid, id, patch))
  const readApiKeyUsage = deps.readApiKeyUsage ?? ((uid, win, keyId) => getApiKeyUsageReport(uid, win, keyId))
  const effect = deps.effect ?? withPgActionReceipt

  const canUseDevApi = (actor: SystemActor): boolean =>
    isDeveloperApiPublic({ isSelfhost: deps.isSelfhost, env: deps.env }) || actor.role === 'admin'

  const authorizeDevApi = async (actor: SystemActor): Promise<void> => {
    await deps.authorize(actor)
    if (!canUseDevApi(actor)) throw new SystemOperationRejected('FORBIDDEN')
  }

  return [
    {
      id: 'account.profile.get', version: 1, topic: 'account-privacy', title: '查看本人账号资料与绑定状态',
      executor: 'master', effect: 'read', roles: ['user', 'admin'],
      schema: emptySchema, input: {}, authorize: deps.authorize,
      read: async actor => {
        const profile = await readAccountProfile(actor.userId)
        if (!profile) throw new SystemOperationRejected('NOT_FOUND')
        return profile
      },
    },
    {
      id: 'devapi.keys.list', version: 1, topic: 'dev-api', title: '查看本人开发者 API Key 列表',
      executor: 'master', effect: 'read', roles: ['user', 'admin'],
      schema: emptySchema, input: {},
      visible: async actor => canUseDevApi(actor),
      authorize: authorizeDevApi,
      read: async actor => {
        const rows = await listApiKeys(BigInt(actor.userId))
        return {
          keys: rows.map(r => ({
            id: r.id.toString(),
            label: r.label,
            key_prefix: r.keyPrefix,
            created_at: r.createdAt.toISOString(),
            last_used_at: r.lastUsedAt ? r.lastUsedAt.toISOString() : null,
            disabled_at: r.disabledAt ? r.disabledAt.toISOString() : null,
            credit_limit: r.creditLimit === null ? null : r.creditLimit.toString(),
            spent_credits: r.spentCredits.toString(),
            expires_at: r.expiresAt ? r.expiresAt.toISOString() : null,
            allowed_models: r.allowedModels ?? null,
            rpm_limit: r.rpmLimit ?? null,
          })),
          note: '出于安全考虑，创建新 API Key 仅在浏览器「开发者 API」页面展示一次性明文。',
        }
      },
    },
    {
      id: 'devapi.usage.get', version: 1, topic: 'dev-api', title: '查看本人开发者 API Key 用量汇总',
      executor: 'master', effect: 'read', roles: ['user', 'admin'],
      schema: usageInput,
      input: {
        window: "optional time window: '24h' | '7d' | '30d' (default '7d')",
        keyId: 'optional positive decimal API key ID to scope usage to a single key',
      },
      visible: async actor => canUseDevApi(actor),
      authorize: authorizeDevApi,
      read: async (actor, raw) => {
        const { window, keyId } = usageInput.parse(raw)
        const report = await readApiKeyUsage(actor.userId, window, keyId ?? null)
        return {
          window: report.window,
          key_id: report.key_id,
          summary: report.summary,
          by_key: report.by_key.slice(0, 50).map(row => ({
            api_key_id: row.api_key_id,
            label: row.label ? boundUntrustedText(row.label, 120, { singleLine: true }) : null,
            key_prefix: row.key_prefix,
            revoked: Boolean(row.revoked),
            disabled: Boolean(row.disabled),
            requests: row.requests,
            credits: row.credits,
            input_tokens: row.input_tokens,
            output_tokens: row.output_tokens,
            last_used_at: row.last_used_at,
          })),
          by_model: report.by_model.slice(0, 50),
          trend: report.trend.slice(0, 31),
        }
      },
    },
    {
      id: 'devapi.keys.update', version: 1, topic: 'dev-api', title: '修改开发者 API Key 配置与限额',
      executor: 'master', effect: 'write', riskTier: 'medium', roles: ['user', 'admin'],
      uiRefresh: ['devapi'],
      schema: updateInput, frozenSchema: updateFrozen,
      input: {
        keyId: 'positive decimal API key ID from devapi.keys.list',
        patch: {
          label: 'optional name (1..80 chars)',
          disabled: 'optional boolean (true = temporarily disable, false = re-enable)',
          credit_limit: 'optional positive integer string/number or null (clear limit)',
          expires_at: 'optional ISO-8601 datetime string or null (never expire)',
          allowed_models: 'optional non-empty array of 1..100 model IDs or null (all authorized models)',
          rpm_limit: 'optional integer 1..10000 or null (system default)',
        },
      },
      visible: async actor => canUseDevApi(actor),
      authorize: authorizeDevApi,
      prepare: async (actor, raw) => {
        const parsed = updateInput.parse(raw)
        const current = await readApiKeyForUpdate(actor.userId, parsed.keyId)
        if (!current) throw new SystemOperationRejected('NOT_FOUND')

        const frozenPatch: z.infer<typeof updatePatchFrozen> = {}
        const before: { label: string; value: string }[] = [
          { label: 'API Key', value: `${safeLabel(current.label, `#${current.id}`)} (sk-oc.${current.keyPrefix}.***)` },
        ]
        const after: { label: string; value: string }[] = [
          { label: 'API Key', value: `${safeLabel(parsed.patch.label ?? current.label, `#${current.id}`)} (sk-oc.${current.keyPrefix}.***)` },
        ]

        if (parsed.patch.label !== undefined) {
          frozenPatch.label = parsed.patch.label
          before.push({ label: '名称', value: safeLabel(current.label, `#${current.id}`) })
          after.push({ label: '名称', value: safeLabel(parsed.patch.label, `#${current.id}`) })
        }
        if (parsed.patch.disabled !== undefined) {
          frozenPatch.disabled = parsed.patch.disabled
          before.push({ label: '状态', value: current.disabledAt ? '已停用' : '启用中' })
          after.push({ label: '状态', value: parsed.patch.disabled ? '已停用' : '启用中' })
        }
        if (parsed.patch.credit_limit !== undefined) {
          const normalizedLimit = parsed.patch.credit_limit === null ? null : String(parsed.patch.credit_limit)
          frozenPatch.credit_limit = normalizedLimit
          before.push({ label: '积分上限', value: current.creditLimit ?? '不限' })
          after.push({ label: '积分上限', value: normalizedLimit ?? '不限' })
        }
        if (parsed.patch.expires_at !== undefined) {
          const normalizedExp = parsed.patch.expires_at === null ? null : new Date(parsed.patch.expires_at).toISOString()
          frozenPatch.expires_at = normalizedExp
          before.push({ label: '过期时间', value: current.expiresAt ?? '永不过期' })
          after.push({ label: '过期时间', value: normalizedExp ?? '永不过期' })
        }
        if (parsed.patch.allowed_models !== undefined) {
          const normalizedModels = dedupeModels(parsed.patch.allowed_models)
          frozenPatch.allowed_models = normalizedModels
          before.push({ label: '允许模型', value: formatModelsSummary(current.allowedModels) })
          after.push({ label: '允许模型', value: formatModelsSummary(normalizedModels) })
        }
        if (parsed.patch.rpm_limit !== undefined) {
          frozenPatch.rpm_limit = parsed.patch.rpm_limit
          before.push({ label: '每分钟请求上限 (RPM)', value: current.rpmLimit != null ? String(current.rpmLimit) : '默认' })
          after.push({ label: '每分钟请求上限 (RPM)', value: parsed.patch.rpm_limit != null ? String(parsed.patch.rpm_limit) : '默认' })
        }

        return {
          args: { keyId: parsed.keyId, patch: frozenPatch, version: current.version },
          expectedVersion: current.version,
          resourceKey: `devapi-key:${actor.userId}:${parsed.keyId}`,
          preview: {
            title: '修改开发者 API Key 配置',
            description: '仅修改该 API Key 的名称、启停状态或配额/模型限制，不会暴露或重置密钥明文。',
            scope: `API Key #${current.id}`,
            before,
            after,
            consequences: [
              '修改立即对该 API Key 的后续外部调用生效。',
              '不会暴露、重新生成或吊销密钥本身；其他设备修改该 Key 后需重新确认。',
            ],
            price: { kind: 'none', label: '修改 API Key 配置不收费' },
            destructive: false,
          },
        }
      },
      authorizeExecution: async (actor, execution) => {
        await authorizeDevApi(actor)
        const args = updateFrozen.parse(execution.args)
        if (execution.expectedVersion !== args.version) throw new SystemOperationRejected('CONFLICT')
      },
      execute: async (actor, execution) => effect(actor, execution, async runner => {
        const args = updateFrozen.parse(execution.args)
        const locked = (await query<{ version: string }>(
          'SELECT xmin::text AS version FROM user_api_keys WHERE id = $1::bigint AND user_id = $2::bigint AND revoked_at IS NULL FOR UPDATE',
          [args.keyId, actor.userId],
          runner,
        )).rows[0]
        if (!locked) throw new SystemOperationRejected('NOT_FOUND')
        if (locked.version !== args.version) throw new SystemOperationRejected('CONFLICT')

        const repoPatch: ApiKeyPatch = {}
        if (args.patch.label !== undefined) repoPatch.label = args.patch.label
        if (args.patch.disabled !== undefined) repoPatch.disabled = args.patch.disabled
        if (args.patch.credit_limit !== undefined) {
          repoPatch.creditLimit = args.patch.credit_limit === null ? null : BigInt(args.patch.credit_limit)
        }
        if (args.patch.expires_at !== undefined) {
          repoPatch.expiresAt = args.patch.expires_at === null ? null : new Date(args.patch.expires_at)
        }
        if (args.patch.allowed_models !== undefined) {
          repoPatch.allowedModels = args.patch.allowed_models
        }
        if (args.patch.rpm_limit !== undefined) {
          repoPatch.rpmLimit = args.patch.rpm_limit
        }

        try {
          const updated = await updateApiKeyInTx(runner, BigInt(actor.userId), BigInt(args.keyId), repoPatch)
          if (!updated) throw new SystemOperationRejected('NOT_FOUND')
          const displayLabel = safeLabel(updated.label, `#${args.keyId}`, 80)
          return {
            completion: 'done',
            summary: `已更新开发者 API Key「${displayLabel}」（#${args.keyId}）的配置。`,
            effectReference: `devapi-key:${args.keyId}`,
          }
        } catch (err) {
          if (err instanceof ApiKeyRepoError) {
            throw new SystemOperationRejected('INVALID_INPUT')
          }
          throw err
        }
      }),
    },
    {
      id: 'devapi.keys.revoke', version: 1, topic: 'dev-api', title: '吊销开发者 API Key',
      executor: 'master', effect: 'write', riskTier: 'high', roles: ['user', 'admin'],
      uiRefresh: ['devapi'],
      schema: revokeInput, frozenSchema: revokeFrozen,
      input: { keyId: 'positive decimal API key ID from devapi.keys.list' },
      visible: async actor => canUseDevApi(actor),
      authorize: authorizeDevApi,
      prepare: async (actor, raw) => {
        const parsed = revokeInput.parse(raw)
        const key = await readApiKeyForRevoke(actor.userId, parsed.keyId)
        if (!key) throw new SystemOperationRejected('NOT_FOUND')
        return {
          args: { keyId: parsed.keyId, version: key.version },
          expectedVersion: key.version,
          resourceKey: `devapi-key:${actor.userId}:${parsed.keyId}`,
          preview: {
            title: '吊销开发者 API Key（不可恢复）',
            description: '吊销后使用该 Key 的外部客户端与脚本将立即认证失败。',
            scope: `API Key #${key.id}`,
            before: [
              { label: '名称', value: safeLabel(key.label, `#${key.id}`) },
              { label: '前缀', value: `sk-oc.${key.keyPrefix}.***` },
              { label: '最近使用', value: key.lastUsedAt ?? '尚未使用' },
            ],
            after: [{ label: '状态', value: '已永久吊销' }],
            consequences: [
              '吊销操作不可撤销；如需继续调用请到浏览器「开发者 API」页面新建 Key。',
              '不会影响您的网页端登录态或其他 API Key。',
            ],
            price: { kind: 'none', label: '吊销 API Key 不收费' },
            destructive: true,
          },
        }
      },
      authorizeExecution: async (actor, execution) => {
        await authorizeDevApi(actor)
        const args = revokeFrozen.parse(execution.args)
        if (execution.expectedVersion !== args.version) throw new SystemOperationRejected('CONFLICT')
      },
      execute: async (actor, execution) => effect(actor, execution, async runner => {
        const args = revokeFrozen.parse(execution.args)
        const res = await query(
          'UPDATE user_api_keys SET revoked_at = NOW() WHERE id = $1::bigint AND user_id = $2::bigint AND revoked_at IS NULL AND xmin::text = $3',
          [args.keyId, actor.userId, args.version],
          runner,
        )
        if ((res.rowCount ?? 0) === 0) {
          const exists = await query('SELECT 1 FROM user_api_keys WHERE id = $1::bigint AND user_id = $2::bigint AND revoked_at IS NULL', [args.keyId, actor.userId], runner)
          throw new SystemOperationRejected((exists.rowCount ?? 0) > 0 ? 'CONFLICT' : 'NOT_FOUND')
        }
        return { completion: 'done', summary: `已吊销开发者 API Key #${args.keyId}。`, effectReference: `devapi-key:${args.keyId}` }
      }),
    },
  ]
}

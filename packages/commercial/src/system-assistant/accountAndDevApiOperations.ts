/** Account profile read and Developer API key list/revoke (zero secrets, never returns keyHash/password/tokens). */
import { z } from 'zod'
import type { Pool } from 'pg'
import type { SystemActionExecution } from '@openclaude/storage'
import type { SystemActionResult } from '@openclaude/protocol'
import { makePgApiKeyRepo, type ApiKeySummary } from '../auth/apiKeyRepo.js'
import { isDeveloperApiPublic } from '../auth/developerApiPolicy.js'
import { getPool } from '../db/index.js'
import { query, type QueryRunner } from '../db/queries.js'
import { withPgActionReceipt } from './pgReceipts.js'
import { SystemOperationRejected, type SystemActor, type SystemOperation } from './operations.js'

const PG_BIGINT_MAX = 9223372036854775807n
const emptySchema = z.object({}).strict()
const keyIdSchema = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(v => BigInt(v) <= PG_BIGINT_MAX)
const versionSchema = z.string().regex(/^[0-9]{1,10}$/)
const revokeInput = z.object({ keyId: keyIdSchema }).strict()
const revokeFrozen = z.object({ keyId: keyIdSchema, version: versionSchema }).strict()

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
  effect?: (actor: SystemActor, execution: SystemActionExecution, work: (runner: QueryRunner) => Promise<SystemActionResult>) => Promise<SystemActionResult>
}

function safeLabel(raw: string | null | undefined, fallback: string, max = 120): string {
  const cleaned = Array.from(raw ?? '', ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch).join('').trim().slice(0, max)
  return cleaned || fallback
}

function isoOrStr(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : String(v)
}

async function defaultReadAccountProfile(userId: string, runner?: QueryRunner): Promise<AccountProfileView | null> {
  const [userRes, oauthRes, githubRes, wechatRes, qqRes] = await Promise.all([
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
    query<{ status: string }>(
      'SELECT status FROM wechat_bindings WHERE user_id = $1 LIMIT 1',
      [`c:${userId}`],
      runner,
    ).catch(() => ({ rows: [] as { status: string }[] })),
    query<{ bound_at: string }>(
      'SELECT bound_at::text AS bound_at FROM qq_bot_bindings WHERE user_id = $1::bigint LIMIT 1',
      [userId],
      runner,
    ).catch(() => ({ rows: [] as { bound_at: string }[] })),
  ])
  const u = userRes.rows[0]
  if (!u) return null
  const gh = githubRes.rows[0]
  const wx = wechatRes.rows[0]
  const qq = qqRes.rows[0]
  const qqBoundMs = qq ? Number(qq.bound_at) : NaN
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

async function defaultReadApiKeyForRevoke(userId: string, keyId: string, runner?: QueryRunner): Promise<DevApiKeySnapshot | null> {
  const res = await query<{
    id: string; label: string; key_prefix: string; created_at: Date | string
    last_used_at: Date | string | null; version: string
  }>(
    `SELECT id::text AS id, label, key_prefix, created_at, last_used_at, xmin::text AS version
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
    version: r.version,
  }
}

export function accountAndDevApiOperations(deps: AccountAndDevApiOperationDeps): SystemOperation[] {
  const readAccountProfile = deps.readAccountProfile ?? (uid => defaultReadAccountProfile(uid, deps.runner))
  const listApiKeys = deps.listApiKeys ?? (uid => makePgApiKeyRepo((deps.runner ?? getPool()) as unknown as Pool).list(uid))
  const readApiKeyForRevoke = deps.readApiKeyForRevoke ?? ((uid, id) => defaultReadApiKeyForRevoke(uid, id, deps.runner))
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
      id: 'devapi.keys.revoke', version: 1, topic: 'dev-api', title: '吊销开发者 API Key',
      executor: 'master', effect: 'write', riskTier: 'high', roles: ['user', 'admin'],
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

/**
 * 管理员专属「平台运维」安全受控操作集(oc-system admin-ops)。
 *
 * 安全铁律:
 *  - 每个操作 roles:['admin'],且每次读/写/执行都在服务端**实时查 PG** 校验
 *    users.role='admin' AND status='active' AND deleted_at IS NULL(deps.authorize 之外再独立核验一次);
 *  - 只读操作零敏感字段:绝不返回 password_hash / token / 密文 / nonce / 代理明文密码 / secret 类设置值;
 *  - PG 写操作经 withPgActionReceipt(同一 execution 只执行一次)且业务写、admin_audit 同事务同 runner,
 *    不走各 admin 模块自带的独立 tx,避免「业务已提交、回执/审计丢失」或重复加扣;
 *  - 个人版 Flow 是文件资源，使用一次性执行权、版本复核和原子替换；不确定时停止，绝不重放。
 *  - 全部写操作均为中/高风险，只能 prepare → 浏览器确认 → execute，P0 不开放 apply 直通。
 */
import { z } from 'zod'
import type { SystemActionPreview, SystemActionResult } from '@openclaude/protocol'
import { writeAdminAudit, writeAdminAuditBestEffort } from '../admin/audit.js'
import type { FlowBridgeHub } from '../flow/hub.js'
import { verifyMusic } from '../flow/music.js'
import { FlowError } from '../flow/protocol.js'
import { validSlot, type Slot } from '../flow/servicePool.js'
import { redactSensitive, SENSITIVE_KEY_RE } from '../admin/auditRedact.js'
import {
  getConfigWriteGuard, getSettingMeta, getSettingSpec, isAllowedSettingKey, listSystemSettings,
  previewSystemSetting, setSystemSetting, SystemSettingValidationError, SystemSettingWriteGuardError,
} from '../admin/systemSettings.js'
import { invalidateRuntimeFlagsCache } from '../admin/runtimeFlags.js'
import { applyLogLevelSetting, type LogLevelSetting } from '../logging/logLevelSync.js'
import { installAutoDreamSelection } from '../billing/autoDreamModels.js'
import { getPool } from '../db/index.js'
import { query, type QueryRunner } from '../db/queries.js'
import {
  adminAdjustCreditsInTx,
  AdminAdjustUserNotFoundError,
  AdminAdjustUserUnavailableError,
  InsufficientCreditsError,
} from '../billing/ledger.js'
import { type PgActionReceiptTxOptions, withPgActionReceipt } from './pgReceipts.js'
import { type ReverifyService, antigravityReverify } from './antigravityReverify.js'
import {
  type SystemActionExecutionContext,
  SystemOperationRejected,
  type SystemActor,
  type SystemOperation,
} from './operations.js'

/** 单次调账上限:10 万元 = 10_000_000 分。 */
export const ADMIN_ADJUST_MAX_CENTS = 10_000_000

const SQL_SELECT_ALERT_FOR_PREPARE =
  'SELECT firing, acked, last_transition_at::text AS since FROM admin_alert_rule_state WHERE rule_id = $1'
const SQL_SELECT_ALERT_FOR_UPDATE =
  'SELECT firing, acked, last_transition_at::text AS since FROM admin_alert_rule_state WHERE rule_id = $1 FOR UPDATE'
const SQL_UPDATE_ALERT_ACK =
  'UPDATE admin_alert_rule_state SET acked = TRUE, acked_at = NOW(), acked_by = $2::bigint WHERE rule_id = $1'

/**
 * §4.4 特例限制 #2：硬编码安全键黑名单（精确键名 + 模式匹配），
 * 严禁 Agent 经 `admin.settings.update` 修改任何约束自身的安全开关、熔断键、禁用域名单/禁用操作名单、
 * 提案/密钥环或治理开关。
 */
export const ADMIN_SETTINGS_SECURITY_KEY_DENYLIST: ReadonlySet<string> = Object.freeze(new Set([
  'oc_system_actions_write_kill_switch',
  'oc_system_actions_disabled_domains',
  'oc_system_actions_disabled_ops',
  'oc_system_actions_pg_proposals',
  'oc_system_actions_pg_dark_ops',
  'oc_system_actions_keyring',
  'system_actions_kill_switch',
  'system_actions_write_kill_switch',
  'system_actions_disabled_domains',
  'system_actions_disabled_ops',
  'system_actions_pg_proposals',
  'system_actions_pg_dark_ops',
  'system_actions_keyring',
  'global_write_kill_switch',
  'write_kill_switch',
  'kill_switch',
  'circuit_breaker',
  'write_circuit_breaker',
  'disabled_domains',
  'disabled_ops',
  'disabled_operations',
  'pg_proposals',
  'pg_proposals_enabled',
  'pg_dark_ops',
  'proposal_keyring',
  'keyring',
  'authz_revocation',
  'authz_revocation_epochs',
  'revoked_action_scopes',
  'config_write_guard',
  'oc_governor',
]))

const ADMIN_SETTINGS_SECURITY_KEY_PATTERNS: readonly RegExp[] = Object.freeze([
  /(?:^|[_.-])oc[_.-]?system[_.-]?actions(?:$|[_.-])/,
  /(?:^|[_.-])system[_.-]?actions(?:$|[_.-])/,
  /(?:^|[_.-])kill[_.-]?switch(?:$|[_.-])/,
  /(?:^|[_.-])circuit[_.-]?breaker(?:$|[_.-])/,
  /(?:^|[_.-])disabled[_.-]?domains?(?:$|[_.-])/,
  /(?:^|[_.-])disabled[_.-]?op(?:s|erations?)(?:$|[_.-])/,
  /(?:^|[_.-])pg[_.-]?proposals?(?:$|[_.-])/,
  /(?:^|[_.-])pg[_.-]?dark[_.-]?ops?(?:$|[_.-])/,
  /(?:^|[_.-])keyring(?:$|[_.-])/,
  /(?:^|[_.-])authz[_.-]?revocation(?:$|[_.-])/,
  /(?:^|[_.-])revoked[_.-]?action[_.-]?scopes?(?:$|[_.-])/,
  /(?:^|[_.-])safety[_.-]?switch(?:$|[_.-])/,
  /(?:^|[_.-])write[_.-]?guard(?:$|[_.-])/,
  /(?:^|[_.-])governor(?:$|[_.-])/,
  /^security[_.-]/,
  /^governance[_.-]/,
  /^policy[_.-]/,
  /(?:^|[_.-])governance[_.-](?:enabled|mode|bypass|override|auto|switch|gate|guard)/,
  /(?:^|[_.-])security[_.-](?:enabled|mode|bypass|override|gate|guard|switch|epoch)/,
  /(?:^|[_.-])policy[_.-](?:engine|bypass|override|disable|switch|gate)/,
])

export function isBlockedAdminSecuritySettingKey(key: string): boolean {
  if (typeof key !== 'string') return true
  const normalized = key.trim().toLowerCase()
  if (normalized.length === 0) return true
  if (ADMIN_SETTINGS_SECURITY_KEY_DENYLIST.has(normalized)) return true
  return ADMIN_SETTINGS_SECURITY_KEY_PATTERNS.some(pattern => pattern.test(normalized))
}

const idRegex = /^[1-9][0-9]{0,18}$/
const emptySchema = z.object({}).strict()
const ruleIdSchema = z.string().min(1).max(200).regex(/^[A-Za-z0-9_.:\-/]+$/)
const accountIdSchema = z.string().regex(idRegex)
const userIdSchema = z.string().regex(idRegex)
const hasNoControlChars = (value: string): boolean =>
  Array.from(value).every((ch) => {
    const code = ch.charCodeAt(0)
    return code >= 32 && code !== 127
  })

const lookupInput = z.object({ query: z.string().trim().min(1).max(100), limit: z.number().int().min(1).max(20).optional() }).strict()
const poolsInput = z.object({ onlyDegraded: z.boolean().optional() }).strict()
const modelsInput = z.object({ query: z.string().trim().max(64).optional(), onlyEnabled: z.boolean().optional() }).strict()
const settingsListInput = z.object({ onlyOverridden: z.boolean().optional() }).strict()
const ackInput = z.object({ ruleId: ruleIdSchema }).strict()
const ABSENT_ALERT_SINCE = '__NONE__'
const ackFrozen = z.object({
  ruleId: ruleIdSchema,
  since: z.string().max(100).nullable(),
}).strict()
function alertEventVersion(since: string | null): string {
  return since ?? ABSENT_ALERT_SINCE
}
const resetInput = z.object({ accountId: accountIdSchema }).strict()
const resetFrozen = z.object({
  accountId: accountIdSchema,
  status: z.enum(['active', 'cooldown', 'disabled', 'banned']),
  cooldownUntil: z.string().max(100).nullable(),
  nextProbeAt: z.string().max(100).nullable(),
}).strict()
function poolCooldownVersion(s: { status: string; cooldownUntil: string | null; nextProbeAt: string | null }): string {
  return JSON.stringify([s.status, s.cooldownUntil, s.nextProbeAt])
}
const ABSENT_SETTING_VERSION = '__ABSENT__'
const deltaSchema = z.number().int().refine(v => v !== 0 && Math.abs(v) <= ADMIN_ADJUST_MAX_CENTS)
const memoSchema = z.string().trim().min(2).max(200).refine(hasNoControlChars)
const adjustInput = z.object({ userId: userIdSchema, deltaCents: deltaSchema, memo: memoSchema }).strict()
const settingValue = z.union([z.boolean(), z.number().finite(), z.string().max(1000)])
const settingKeySchema = z.string().min(1).max(100).regex(/^[A-Za-z0-9_.\-]+$/)
const settingUpdateInput = z.object({ key: settingKeySchema, value: settingValue }).strict()
const settingUpdateFrozen = z.object({ key: settingKeySchema, value: settingValue, version: z.string().max(2000) }).strict()

export interface AdminOperationDeps {
  remoteDriverV4?: () => ReverifyService | undefined
  reverifyAudit?: typeof writeAdminAuditBestEffort
  /** Only supplied by the personal master. The browser PATCH remains manual-only. */
  flow?: () => FlowBridgeHub | undefined
  flowProbe?: typeof verifyMusic
  flowAudit?: typeof writeAdminAuditBestEffort
  authorize(actor: SystemActor): Promise<void>
  runner?: QueryRunner
  effect?: (
    actor: SystemActor,
    execution: SystemActionExecutionContext,
    work: (runner: QueryRunner) => Promise<SystemActionResult>,
    options?: PgActionReceiptTxOptions,
  ) => Promise<SystemActionResult>
  /** 测试缝:读取系统设置列表(默认 admin/systemSettings.listSystemSettings)。 */
  listSettings?: () => Promise<Array<{
    key: string
    value: unknown
    description: string | null
    updated_at: string | null
    updated_by?: string | null
    is_default: boolean
  }>>
  /** 测试缝:纯校验与 diff 预览(默认 previewSystemSetting)。 */
  previewSetting?: typeof previewSystemSetting
  /** 测试缝:在回执 runner 内保存设置(默认 setSystemSetting,同事务写历史/审计/epoch/notify)。 */
  setSetting?: typeof setSystemSetting
  /** 提交后刷新进程内缓存(默认 invalidateRuntimeFlagsCache + log_level 即时生效)。 */
  afterSettingChange?: (key: string, value: unknown) => void
  now?: () => Date
}

type Row = Record<string, unknown>

function cleanText(raw: unknown, fallback: string, max = 120): string {
  const text = Array.from(typeof raw === 'string' ? raw : '', ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch).join('').trim().slice(0, max)
  return text || fallback
}
function escapeLike(raw: string): string { return raw.replace(/[\\%_]/g, ch => `\\${ch}`) }
function num(raw: unknown): number { const n = Number(raw ?? 0); return Number.isFinite(n) ? n : 0 }
function iso(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null
  return raw instanceof Date ? raw.toISOString() : String(raw)
}
function groupDigits(s: string): string { return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',') }
/** 分 → 元的无浮点格式化("1234" → "12.34");非整数文本退化为 Number/100。 */
export function centsToYuan(raw: string | number | bigint): string {
  const text = String(raw)
  if (/^-?\d+$/.test(text)) {
    const cents = BigInt(text)
    const abs = cents < 0n ? -cents : cents
    return `${cents < 0n ? '-' : ''}${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`
  }
  const n = Number(text)
  return Number.isFinite(n) ? (n / 100).toFixed(2) : '0.00'
}
function yuanLabel(cents: bigint): string {
  const y = centsToYuan(cents)
  const neg = y.startsWith('-')
  const [int = '0', frac = '00'] = (neg ? y.slice(1) : y).split('.')
  return `${neg ? '-' : ''}¥${groupDigits(int)}.${frac}`
}
function signedYuanLabel(cents: bigint): string { return `${cents > 0n ? '+' : ''}${yuanLabel(cents)}` }

const USER_STATUS_LABELS: Record<string, string> = { active: '正常', banned: '已封禁', deleting: '注销中', deleted: '已注销' }
const ACCOUNT_STATUS_LABELS: Record<string, string> = { active: '可用', cooldown: '冷却中', disabled: '已禁用', banned: '已封禁' }

function describeSettingValue(v: unknown): string {
  if (typeof v === 'boolean') return v ? '开启 (true)' : '关闭 (false)'
  if (Array.isArray(v)) return `共 ${v.length} 项${v.length ? `：${v.slice(0, 5).map(x => cleanText(String(x), '', 40)).join('、')}${v.length > 5 ? ' …' : ''}` : ''}`
  if (v !== null && typeof v === 'object') return '（结构化配置，请到管理后台查看）'
  if (v === null || v === undefined) return '（未设置）'
  return cleanText(String(v), '（空）', 200)
}
function settingKind(key: string, value: unknown): string {
  return getSettingMeta(key)?.kind ?? (Array.isArray(value) ? 'string_array' : typeof value)
}
/** 设置项是否允许经运维助手修改:合法白名单、非安全/非敏感/非 L0 键、标量类型,且未被 T2 票据守卫拦截。 */
function settingEditable(key: string, value: unknown): boolean {
  if (isBlockedAdminSecuritySettingKey(key) || SENSITIVE_KEY_RE.test(key) || !isAllowedSettingKey(key)) return false
  const spec = getSettingSpec(key)
  if (spec?.tier === 'L0') return false
  if (spec?.riskTier === 'T2' && getConfigWriteGuard() !== null) return false
  const kind = getSettingMeta(key)?.kind
  return kind !== 'json' && kind !== 'string_array' && (typeof value !== 'object' || value === null)
}

installAutoDreamSelection()

export function adminOperations(deps: AdminOperationDeps): SystemOperation[] {
  const runner = (): QueryRunner => deps.runner ?? (getPool() as unknown as QueryRunner)
  const runEffect = (
    actor: SystemActor,
    execution: SystemActionExecutionContext,
    work: (runner: QueryRunner) => Promise<SystemActionResult>,
    options?: PgActionReceiptTxOptions,
  ): Promise<SystemActionResult> =>
    deps.effect
      ? deps.effect(actor, execution, work, options)
      : withPgActionReceipt(actor, execution, work, undefined, options)
  const listSettings = deps.listSettings ?? (() => (deps.runner ? listSystemSettings(deps.runner) : listSystemSettings()))
  const previewSetting = deps.previewSetting ?? previewSystemSetting
  const saveSetting = deps.setSetting ?? setSystemSetting
  const afterSettingChange = deps.afterSettingChange ?? ((key: string, value: unknown) => {
    try {
      invalidateRuntimeFlagsCache()
      if (key === 'log_level') applyLogLevelSetting(value as LogLevelSetting)
    } catch { /* 缓存刷新失败不影响已提交结果;进程会随 config sync 自愈 */ }
  })
  const now = deps.now ?? (() => new Date())

  /** 授权 = 外层 authorize(DB role===actor.role) + 本地再独立实时核验 admin/active/未删除。 */
  const authorizeAdmin = async (actor: SystemActor): Promise<void> => {
    await deps.authorize(actor)
    if (actor.role !== 'admin' || !idRegex.test(actor.userId)) throw new SystemOperationRejected('FORBIDDEN')
    let rows: unknown[]
    try {
      rows = (await query("SELECT 1 AS ok FROM users WHERE id=$1::bigint AND role='admin' AND status='active' AND deleted_at IS NULL", [actor.userId], runner())).rows
    } catch { throw new SystemOperationRejected('UNAVAILABLE') }
    if (rows.length !== 1) throw new SystemOperationRejected('FORBIDDEN')
  }
  const common = { version: 1, topic: 'admin-ops', executor: 'master' as const, roles: ['admin'] as const, authorize: authorizeAdmin }
  const q = async <T extends Row = Row>(sql: string, params: unknown[] = []): Promise<T[]> => {
    try { return (await query<T>(sql, params, runner())).rows } catch (error) {
      if (error instanceof SystemOperationRejected) throw error
      throw new SystemOperationRejected('UNAVAILABLE')
    }
  }

  async function overview(): Promise<unknown> {
    const unavailable: string[] = []
    const section = async <T>(name: string, fn: () => Promise<T>): Promise<T | null> => {
      try { return await fn() } catch { unavailable.push(name); return null }
    }
    const one = async (sql: string): Promise<Row> => (await query<Row>(sql, [], runner())).rows[0] ?? {}
    const [active, signups, paying, revenue, requests, alertRows, pool, containers, pending] = await Promise.all([
      section('活跃用户', () => one("SELECT COUNT(DISTINCT user_id)::text AS c FROM usage_records WHERE created_at > NOW() - INTERVAL '24 hours'")),
      section('新注册', () => one("SELECT COUNT(*)::text AS c FROM users WHERE deleted_at IS NULL AND created_at > NOW() - INTERVAL '24 hours'")),
      section('付费用户', () => one("SELECT COUNT(DISTINCT user_id)::text AS c FROM orders WHERE status = 'paid' AND paid_at > NOW() - INTERVAL '24 hours'")),
      section('营收', () => one("SELECT COALESCE(SUM(amount_cents), 0)::text AS cents, COUNT(*)::text AS orders FROM orders WHERE status = 'paid' AND paid_at > NOW() - INTERVAL '7 days'")),
      section('请求量', () => one("SELECT COUNT(*)::text AS total, COUNT(*) FILTER (WHERE status = 'success')::text AS ok FROM usage_records WHERE created_at > NOW() - INTERVAL '24 hours'")),
      section('告警', async () => (await query<Row>("SELECT rule_id, acked, last_transition_at::text AS since FROM admin_alert_rule_state WHERE firing = true ORDER BY last_transition_at DESC NULLS LAST LIMIT 50", [], runner())).rows),
      section('账号池', async () => (await query<Row>('SELECT status, COUNT(*)::text AS c FROM claude_accounts GROUP BY status', [], runner())).rows),
      section('容器', () => one("SELECT COUNT(*)::text AS c FROM agent_containers WHERE runtime_kind = 'docker' AND ((subscription_id IS NOT NULL AND status = 'running') OR (subscription_id IS NULL AND state = 'active'))")),
      section('市场待审', () => one("SELECT COUNT(*)::text AS c FROM marketplace_skill_versions WHERE status = 'pending'")),
    ])
    const poolCounts = { total: 0, available: 0, cooldown: 0, disabled: 0, banned: 0 }
    for (const row of pool ?? []) {
      const c = num(row.c)
      poolCounts.total += c
      if (row.status === 'active') poolCounts.available += c
      else if (row.status === 'cooldown') poolCounts.cooldown += c
      else if (row.status === 'disabled') poolCounts.disabled += c
      else if (row.status === 'banned') poolCounts.banned += c
    }
    const paidCents = /^-?\d+$/.test(String(revenue?.cents ?? '0')) ? String(revenue?.cents ?? '0') : '0'
    const total = num(requests?.total)
    const ok = num(requests?.ok)
    const successRate = total > 0 ? Math.round((ok / total) * 1000) / 10 : null
    const firing = (alertRows ?? []).map(r => ({ rule_id: cleanText(r.rule_id, '-', 200), acked: Boolean(r.acked), since: iso(r.since) }))
    const attention: string[] = []
    if (firing.length > 0) attention.push(`${firing.length} 条告警正在触发（${firing.filter(r => !r.acked).length} 条未确认）`)
    if (successRate !== null && total >= 20 && successRate < 95) attention.push(`近 24 小时请求成功率仅 ${successRate}%`)
    if (poolCounts.total > 0 && poolCounts.available === 0) attention.push('订阅账号池当前没有可用账号')
    else if (poolCounts.cooldown + poolCounts.disabled + poolCounts.banned > 0) attention.push(`账号池有 ${poolCounts.cooldown} 个冷却、${poolCounts.disabled} 个禁用、${poolCounts.banned} 个封禁`)
    const pendingCount = num(pending?.c)
    if (pendingCount > 0) attention.push(`${pendingCount} 份市场投稿待审核`)
    if (unavailable.length > 0) attention.push(`部分指标暂时读取失败：${unavailable.join('、')}`)
    return {
      generated_at: now().toISOString(),
      headline: attention.length === 0 ? '平台整体运行正常，没有需要处理的异常项。' : `有 ${attention.length} 项需要关注：${attention.join('；')}。`,
      attention,
      users: { active_24h: num(active?.c), new_24h: num(signups?.c), paying_24h: num(paying?.c) },
      revenue_7d: { paid_cents: paidCents, paid_yuan: centsToYuan(paidCents), paid_orders: num(revenue?.orders) },
      requests_24h: { total, success: ok, success_rate_pct: successRate },
      alerts: { firing_count: firing.length, rules: firing },
      account_pool: poolCounts,
      containers: { active: num(containers?.c) },
      marketplace: { pending_review: pendingCount },
      unavailable,
    }
  }

  const readOps: SystemOperation[] = [
    {
      ...common, id: 'admin.ops.overview', title: '平台一键体检（活跃/营收/请求/告警/账号池/容器/待审）',
      effect: 'read', schema: emptySchema, input: {},
      read: async () => overview(),
    },
    {
      ...common, id: 'admin.users.lookup', title: '按邮箱/ID/昵称查用户（余额与状态，零敏感字段）',
      effect: 'read', schema: lookupInput,
      input: { query: 'email / user id / display-name fragment, 1..100 chars', limit: 'optional integer 1..20 (default 5)' },
      read: async (_actor, raw) => {
        const input = lookupInput.parse(raw)
        const limit = input.limit ?? 5
        const params: unknown[] = [`%${escapeLike(input.query)}%`]
        const conds = ["u.email ILIKE $1 ESCAPE '\\'", "COALESCE(u.display_name, '') ILIKE $1 ESCAPE '\\'"]
        let order = 'u.created_at DESC'
        if (idRegex.test(input.query) && BigInt(input.query) <= 9223372036854775807n) {
          params.push(input.query)
          conds.unshift(`u.id = $${params.length}::bigint`)
          order = `CASE WHEN u.id = $${params.length}::bigint THEN 0 ELSE 1 END, u.created_at DESC`
        }
        params.push(limit)
        const rows = await q(`SELECT u.id::text AS id, u.email, u.display_name, u.role, u.status, u.email_verified,
            u.credits::text AS credits,
            (SELECT MAX(r.created_at) FROM usage_records r WHERE r.user_id = u.id)::text AS last_active_at
          FROM users u WHERE u.deleted_at IS NULL AND (${conds.join(' OR ')})
          ORDER BY ${order} LIMIT $${params.length}`, params)
        return {
          users: rows.map(r => {
            const credits = /^-?\d+$/.test(String(r.credits ?? '')) ? String(r.credits) : '0'
            return {
              id: String(r.id), email: cleanText(r.email, '', 200), display_name: r.display_name ? cleanText(r.display_name, '', 80) : null,
              role: r.role === 'admin' ? 'admin' : 'user', status: String(r.status),
              status_label: USER_STATUS_LABELS[String(r.status)] ?? String(r.status),
              email_verified: Boolean(r.email_verified), credits_cents: credits, credits_yuan: centsToYuan(credits),
              last_active_at: iso(r.last_active_at),
            }
          }),
          count: rows.length,
        }
      },
    },
    {
      ...common, id: 'admin.pools.summary', title: '订阅账号池状态统计与安全脱敏账号摘要',
      effect: 'read', schema: poolsInput, input: { onlyDegraded: 'optional boolean: only non-active or cooling accounts' },
      read: async (_actor, raw) => {
        const input = poolsInput.parse(raw)
        const stats = await q('SELECT status, COUNT(*)::text AS c FROM claude_accounts GROUP BY status')
        const accounts = await q(`SELECT id::text AS id, provider, label, plan, status, health_score, cooldown_until::text AS cooldown_until
          FROM claude_accounts ${input.onlyDegraded ? "WHERE status <> 'active' OR cooldown_until > NOW()" : ''}
          ORDER BY (status = 'active') ASC, id DESC LIMIT 100`)
        const counts = { total: 0, available: 0, cooldown: 0, disabled: 0, banned: 0 }
        for (const row of stats) {
          const c = num(row.c)
          counts.total += c
          const key = row.status === 'active' ? 'available' : String(row.status)
          if (key === 'available' || key === 'cooldown' || key === 'disabled' || key === 'banned') counts[key] += c
        }
        return {
          stats: counts,
          accounts: accounts.map(a => ({
            id: String(a.id), provider: cleanText(a.provider, '-', 40), label: cleanText(a.label, `#${String(a.id)}`, 80), plan: a.plan ? cleanText(a.plan, '', 40) : null,
            status: String(a.status), status_label: ACCOUNT_STATUS_LABELS[String(a.status)] ?? String(a.status),
            health_score: a.health_score === null || a.health_score === undefined ? null : num(a.health_score), cooldown_until: iso(a.cooldown_until),
          })),
          truncated: accounts.length >= 100,
        }
      },
    },
    {
      ...common, id: 'admin.models.list', title: '模型上架开关、仅管理员可见与输入/输出价格',
      effect: 'read', schema: modelsInput, input: { query: 'optional model id / name fragment', onlyEnabled: 'optional boolean' },
      read: async (_actor, raw) => {
        const input = modelsInput.parse(raw)
        const params: unknown[] = []
        const conds: string[] = []
        if (input.query) { params.push(`%${escapeLike(input.query)}%`); conds.push(`(model_id ILIKE $${params.length} ESCAPE '\\' OR display_name ILIKE $${params.length} ESCAPE '\\')`) }
        if (input.onlyEnabled) conds.push('enabled = TRUE')
        const rows = await q(`SELECT model_id, display_name, enabled, visibility, input_per_mtok::text AS input_per_mtok,
            output_per_mtok::text AS output_per_mtok, multiplier::text AS multiplier
          FROM model_pricing ${conds.length ? `WHERE ${conds.join(' AND ')}` : ''}
          ORDER BY sort_order DESC, model_id LIMIT 100`, params)
        const price = (v: unknown) => ({ cents_per_mtok: String(v ?? '0'), yuan_per_mtok: centsToYuan(String(v ?? '0')) })
        return {
          models: rows.map(m => ({
            model_id: String(m.model_id), display_name: cleanText(m.display_name, String(m.model_id), 80),
            enabled: Boolean(m.enabled), admin_only: m.visibility === 'admin', visibility: String(m.visibility ?? 'public'),
            input_price: price(m.input_per_mtok), output_price: price(m.output_per_mtok), multiplier: String(m.multiplier ?? '1'),
          })),
          count: rows.length,
          note: '价格单位为每百万 token；cents_per_mtok 为分，yuan_per_mtok 为元。修改模型与价格请到管理后台「模型」页。',
        }
      },
    },
    {
      ...common, id: 'admin.settings.list', title: '可配置系统设置项的当前值、是否默认与说明（不含任何密钥类设置）',
      effect: 'read', schema: settingsListInput, input: { onlyOverridden: 'optional boolean: only settings changed from defaults' },
      read: async (_actor, raw) => {
        const input = settingsListInput.parse(raw)
        const rows = await listSettings()
        const settings = rows
          .filter(r => !SENSITIVE_KEY_RE.test(r.key) && getSettingSpec(r.key)?.tier !== 'L0')
          .filter(r => !input.onlyOverridden || !r.is_default)
          .map(r => ({
            key: r.key, value: redactSensitive(r.value), value_label: describeSettingValue(r.value), is_default: r.is_default,
            type: settingKind(r.key, r.value),
            description: cleanText(getSettingMeta(r.key)?.description ?? r.description, '', 300) || null,
            editable_by_assistant: settingEditable(r.key, r.value),
            updated_at: r.is_default ? null : iso(r.updated_at),
          }))
        return { settings, count: settings.length }
      },
    },
  ]

  // ───────────── 写操作 ─────────────
  const noPrice = { kind: 'none' as const, label: '该操作不产生支付或扣费' }

  const ackOp: SystemOperation = {
    ...common, id: 'admin.alerts.ack', title: '确认（认领）正在触发的告警规则', effect: 'write', riskTier: 'medium', uiRefresh: ['admin'],
    schema: ackInput, frozenSchema: ackFrozen, input: { ruleId: 'firing alert rule id from admin.ops.overview' },
    prepare: async (_actor, raw) => {
      const { ruleId } = ackInput.parse(raw)
      const rows = await q(SQL_SELECT_ALERT_FOR_PREPARE, [ruleId])
      if (rows.length === 0) throw new SystemOperationRejected('NOT_FOUND')
      if (!rows[0]!.firing) throw new SystemOperationRejected('CONFLICT')
      const acked = Boolean(rows[0]!.acked)
      const since = iso(rows[0]!.since ?? rows[0]!.last_transition_at)
      const expectedVersion = alertEventVersion(since)
      return {
        args: { ruleId, since }, expectedVersion, resourceKey: `alert-rule:${ruleId}`,
        preview: {
          title: '确认告警', description: '把这条正在触发的告警标记为「已确认」，表示已有人跟进。不会修复故障，也不会关闭告警规则。',
          scope: `告警规则 ${cleanText(ruleId, ruleId, 120)}`,
          before: [
            { label: '告警状态', value: acked ? '触发中（已确认）' : '触发中（未确认）' },
            ...(since ? [{ label: '触发代次', value: cleanText(since, since, 64) }] : []),
          ],
          after: [{ label: '告警状态', value: '触发中（已确认）' }],
          consequences: ['故障恢复后告警会自动解除；若发生新一轮告警触发，需重新确认。', '确认记录会写入管理员审计日志。'], price: noPrice, destructive: false,
        } satisfies SystemActionPreview,
      }
    },
    authorizeExecution: async (actor, execution) => {
      await authorizeAdmin(actor)
      const args = ackFrozen.parse(execution.args)
      if (execution.expectedVersion !== alertEventVersion(args.since)) throw new SystemOperationRejected('CONFLICT')
    },
    execute: async (actor, execution) => runEffect(actor, execution, async tx => {
      const args = ackFrozen.parse(execution.args)
      const cur = (await query<Row>(SQL_SELECT_ALERT_FOR_UPDATE, [args.ruleId], tx)).rows[0]
      if (!cur || !cur.firing) throw new SystemOperationRejected('CONFLICT')
      const currentSince = iso(cur.since ?? cur.last_transition_at)
      if (alertEventVersion(currentSince) !== alertEventVersion(args.since)) {
        throw new SystemOperationRejected('CONFLICT')
      }
      if (cur.acked) return { completion: 'done', summary: `告警「${args.ruleId}」此前已确认，无需重复操作。`, effectReference: `alert-rule:${args.ruleId}` }
      await query(SQL_UPDATE_ALERT_ACK, [args.ruleId, actor.userId], tx)
      await writeAdminAudit(tx, {
        adminId: actor.userId,
        action: 'alert_rule.ack',
        target: `rule:${args.ruleId}`,
        after: { previous_acked: false, since: currentSince, via: 'oc-system', action_id: execution.id },
      })
      return { completion: 'done', summary: `已确认告警「${args.ruleId}」。`, effectReference: `alert-rule:${args.ruleId}` }
    }),
  }

  const resetOp: SystemOperation = {
    ...common, id: 'admin.pools.reset-cooldown', title: '解除订阅账号冷却并恢复调度', effect: 'write', riskTier: 'medium', uiRefresh: ['admin'],
    schema: resetInput, frozenSchema: resetFrozen, input: { accountId: 'positive decimal account id from admin.pools.summary' },
    prepare: async (_actor, raw) => {
      const { accountId } = resetInput.parse(raw)
      const rows = await q('SELECT id::text AS id, provider, label, plan, status, health_score, cooldown_until::text AS cooldown_until, next_probe_at::text AS next_probe_at FROM claude_accounts WHERE id = $1::bigint', [accountId])
      const a = rows[0]
      if (!a) throw new SystemOperationRejected('NOT_FOUND')
      const status = String(a.status)
      if (status !== 'active' && status !== 'cooldown' && status !== 'disabled' && status !== 'banned') throw new SystemOperationRejected('CONFLICT')
      const cooldownUntil = iso(a.cooldown_until)
      const nextProbeAt = iso(a.next_probe_at)
      const expectedVersion = poolCooldownVersion({ status, cooldownUntil, nextProbeAt })
      const label = cleanText(a.label, `#${accountId}`, 80)
      const recovers = status === 'cooldown'
      return {
        args: { accountId, status, cooldownUntil, nextProbeAt }, expectedVersion, resourceKey: `admin-pool:${accountId}`,
        preview: {
          title: '解除账号冷却', description: recovers ? '冷却中的账号会立即恢复为可调度状态。' : '该账号当前不在冷却状态，仅清除冷却标记与历史错误，不会改变其启用/封禁状态。',
          scope: `${cleanText(a.provider, '-', 40)} 账号「${label}」`,
          before: [
            { label: '渠道', value: cleanText(a.provider, '-', 40) }, { label: '账号标签', value: label },
            { label: '当前状态', value: ACCOUNT_STATUS_LABELS[status] ?? status },
            { label: '冷却截止', value: cooldownUntil ?? '无' },
          ],
          after: [
            { label: '当前状态', value: recovers ? '可用（恢复调度，健康分重置为 50）' : (ACCOUNT_STATUS_LABELS[status] ?? status) },
            { label: '冷却截止', value: '无' },
          ],
          consequences: [recovers ? '上游若仍在限流，账号可能很快再次进入冷却。' : '已禁用/已封禁的账号不会被此操作重新启用。', '操作会写入管理员审计日志。'],
          price: noPrice, destructive: false,
        } satisfies SystemActionPreview,
      }
    },
    authorizeExecution: async (actor, execution) => {
      await authorizeAdmin(actor)
      const args = resetFrozen.parse(execution.args)
      if (execution.expectedVersion !== poolCooldownVersion(args)) throw new SystemOperationRejected('CONFLICT')
    },
    execute: async (actor, execution) => runEffect(actor, execution, async tx => {
      const args = resetFrozen.parse(execution.args)
      const before = (await query<Row>('SELECT status, health_score, cooldown_until::text AS cooldown_until, next_probe_at::text AS next_probe_at FROM claude_accounts WHERE id = $1::bigint FOR UPDATE', [args.accountId], tx)).rows[0]
      if (!before) throw new SystemOperationRejected('NOT_FOUND')
      if (
        String(before.status) !== args.status ||
        iso(before.cooldown_until) !== args.cooldownUntil ||
        iso(before.next_probe_at) !== args.nextProbeAt
      ) {
        throw new SystemOperationRejected('CONFLICT')
      }
      if (args.status === 'cooldown') {
        await query(`UPDATE claude_accounts SET status = 'active', health_score = 50, cooldown_until = NULL, cooldown_reason = NULL,
          next_probe_at = NULL, last_error = NULL, updated_at = NOW() WHERE id = $1::bigint`, [args.accountId], tx)
      } else {
        await query('UPDATE claude_accounts SET cooldown_until = NULL, last_error = NULL, updated_at = NOW() WHERE id = $1::bigint', [args.accountId], tx)
      }
      const recovered = args.status === 'cooldown'
      await writeAdminAudit(tx, {
        adminId: actor.userId, action: 'account.reset_cooldown', target: `account:${args.accountId}`,
        before: { status: before.status, health_score: before.health_score ?? null, cooldown_until: before.cooldown_until ?? null },
        after: { status: recovered ? 'active' : before.status, health_score: recovered ? 50 : before.health_score ?? null, cooldown_until: null, via: 'oc-system', action_id: execution.id },
      })
      return { completion: 'done', summary: recovered ? `账号 #${args.accountId} 已解除冷却并恢复调度。` : `账号 #${args.accountId} 的冷却标记已清除（状态未变）。`, effectReference: `admin-pool:${args.accountId}` }
    }),
  }

  const adjustOp: SystemOperation = {
    ...common, id: 'admin.users.adjust-credits', title: '管理员调整用户积分余额（单次不超过 10 万元）', effect: 'write', riskTier: 'high', uiRefresh: ['admin'],
    schema: adjustInput, frozenSchema: adjustInput,
    input: { userId: 'positive decimal user id from admin.users.lookup', deltaCents: `non-zero integer cents, abs <= ${ADMIN_ADJUST_MAX_CENTS} (100 cents = 1 yuan); negative deducts`, memo: 'reason shown in audit log, 2..200 chars' },
    prepare: async (_actor, raw) => {
      const input = adjustInput.parse(raw)
      const rows = await q('SELECT id::text AS id, email, display_name, status, credits::text AS credits FROM users WHERE id = $1::bigint AND deleted_at IS NULL', [input.userId])
      const u = rows[0]
      if (!u) throw new SystemOperationRejected('NOT_FOUND')
      if (u.status === 'deleting' || u.status === 'deleted') throw new SystemOperationRejected('INVALID_INPUT')
      const balance = BigInt(/^-?\d+$/.test(String(u.credits)) ? String(u.credits) : '0')
      const delta = BigInt(input.deltaCents)
      const next = balance + delta
      if (next < 0n) throw new SystemOperationRejected('INVALID_INPUT') // 诚实拦截:扣减不能把余额打成负数(同 adminAdjust 规则)
      return {
        args: input, resourceKey: `admin-credits:${input.userId}`,
        preview: {
          title: delta > 0n ? '给用户增加积分（高风险）' : '扣减用户积分（高风险）',
          description: '直接修改该用户的积分余额，并写入积分流水与管理员审计日志。',
          scope: `用户 #${input.userId}（${cleanText(u.email, '-', 120)}）`,
          before: [
            { label: '目标用户', value: `${cleanText(u.email, '-', 120)}（#${input.userId}）` },
            { label: '当前余额', value: yuanLabel(balance) },
          ],
          after: [
            { label: '本次变动', value: signedYuanLabel(delta) },
            { label: '预计新余额', value: yuanLabel(next) },
            { label: '备注', value: cleanText(input.memo, '-', 200) },
          ],
          consequences: ['余额以执行时刻为准重新计算；若届时余额不足以扣减，操作会被拒绝且不产生任何变更。', '积分流水与审计日志不可删除。'],
          price: noPrice, destructive: delta < 0n,
        } satisfies SystemActionPreview,
      }
    },
    authorizeExecution: async (actor, execution) => { await authorizeAdmin(actor); adjustInput.parse(execution.args) },
    execute: async (actor, execution) => {
      const input = adjustInput.parse(execution.args)
      const txOptions: PgActionReceiptTxOptions = {
        lockUsers: [input.userId],
        ...(execution.proposalSource === 'pg' ? { proposalId: execution.id } : {}),
        ...(execution.idempotencyKey !== undefined ? { idempotencyKey: execution.idempotencyKey } : {}),
        ...(execution.requestBindingHash !== undefined ? { requestBindingHash: execution.requestBindingHash } : {}),
        ...(execution.frozenInputHash !== undefined ? { frozenInputHash: execution.frozenInputHash } : {}),
        ...(execution.admissionSnapshot !== undefined ? { admissionSnapshot: execution.admissionSnapshot } : {}),
        defaultChangesFromPreview: execution.preview,
      }
      return runEffect(actor, execution, async tx => {
        const delta = BigInt(input.deltaCents)
        let adjusted: Awaited<ReturnType<typeof adminAdjustCreditsInTx>>
        try {
          adjusted = await adminAdjustCreditsInTx(tx, {
            userId: input.userId,
            delta,
            memo: input.memo,
            refType: 'oc_system_action',
            refId: execution.id,
          })
        } catch (err) {
          if (err instanceof AdminAdjustUserNotFoundError) throw new SystemOperationRejected('NOT_FOUND')
          if (err instanceof AdminAdjustUserUnavailableError || err instanceof InsufficientCreditsError) {
            throw new SystemOperationRejected('CONFLICT')
          }
          throw err
        }
        const { balance_before: balance, balance_after: next, ledger_id: ledgerId } = adjusted
        await writeAdminAudit(tx, {
          adminId: actor.userId, action: 'user.credits.adjust', target: `user:${input.userId}`,
          before: { credits: balance.toString() },
          after: { credits: next.toString(), delta: delta.toString(), memo: input.memo, ledger_id: ledgerId, via: 'oc-system', action_id: execution.id },
        })
        return {
          completion: 'done', summary: `已为用户 #${input.userId} ${delta > 0n ? '增加' : '扣减'} ${yuanLabel(delta < 0n ? -delta : delta)}，新余额 ${yuanLabel(next)}。`,
          effectReference: `credit-ledger:${ledgerId}`,
        }
      }, txOptions)
    },
  }

  const settingOp: SystemOperation = {
    ...common, id: 'admin.settings.update', title: '修改系统设置项（仅限合法白名单、非密钥标量设置）', effect: 'write', riskTier: 'high', uiRefresh: ['admin'],
    schema: settingUpdateInput, frozenSchema: settingUpdateFrozen,
    input: { key: 'setting key from admin.settings.list (editable_by_assistant=true)', value: 'boolean | number | string, validated by the setting schema' },
    prepare: async (_actor, raw) => {
      const input = settingUpdateInput.parse(raw)
      if (isBlockedAdminSecuritySettingKey(input.key)) throw new SystemOperationRejected('FORBIDDEN')
      if (SENSITIVE_KEY_RE.test(input.key) || !isAllowedSettingKey(input.key)) throw new SystemOperationRejected('INVALID_INPUT')
      const stored = await q('SELECT value FROM system_settings WHERE key = $1', [input.key])
      const version = stored.length === 0 ? ABSENT_SETTING_VERSION : JSON.stringify(stored[0]!.value)
      const snapshotDb = {
        query: (async () => ({ rows: stored })) as never,
      }
      let diff: Awaited<ReturnType<typeof previewSystemSetting>>
      try { diff = await previewSetting(snapshotDb, input.key, input.value) } catch (error) {
        throw new SystemOperationRejected(error instanceof SystemSettingValidationError ? 'INVALID_INPUT' : 'UNAVAILABLE')
      }
      if (diff.riskTier === 'T2' && getConfigWriteGuard() !== null) throw new SystemOperationRejected('FORBIDDEN')
      if (!settingEditable(input.key, input.value)) throw new SystemOperationRejected('INVALID_INPUT')
      if (JSON.stringify(diff.before) === JSON.stringify(diff.after)) throw new SystemOperationRejected('INVALID_INPUT')
      const meta = getSettingMeta(input.key)
      return {
        args: { key: input.key, value: input.value, version }, expectedVersion: version, resourceKey: `admin-setting:${input.key}`,
        preview: {
          title: '修改系统设置（高风险）', description: cleanText(meta?.description, '修改平台系统设置项，保存后立即对全平台生效。', 300),
          scope: `系统设置 ${input.key}`,
          before: [{ label: input.key, value: describeSettingValue(diff.before) }],
          after: [{ label: input.key, value: describeSettingValue(diff.after) }],
          consequences: [...diff.warnings.map(w => cleanText(w, '', 300)).filter(Boolean).slice(0, 4), '变更会写入设置历史与管理员审计日志，可在管理后台回滚。'],
          price: noPrice, destructive: false,
        } satisfies SystemActionPreview,
      }
    },
    authorizeExecution: async (actor, execution) => {
      await authorizeAdmin(actor)
      const args = settingUpdateFrozen.parse(execution.args)
      if (isBlockedAdminSecuritySettingKey(args.key)) throw new SystemOperationRejected('FORBIDDEN')
      if (execution.expectedVersion !== args.version) throw new SystemOperationRejected('CONFLICT')
    },
    execute: async (actor, execution) => {
      const args = settingUpdateFrozen.parse(execution.args)
      if (isBlockedAdminSecuritySettingKey(args.key)) throw new SystemOperationRejected('FORBIDDEN')
      const result = await runEffect(actor, execution, async tx => {
        if (isBlockedAdminSecuritySettingKey(args.key)) throw new SystemOperationRejected('FORBIDDEN')
        await query("SELECT pg_advisory_xact_lock(hashtext('system_settings'), hashtext($1))", [args.key], tx)
        const storedRows = (await query<Row>('SELECT value FROM system_settings WHERE key = $1 FOR UPDATE', [args.key], tx)).rows
        const currentVersion = storedRows.length === 0 ? ABSENT_SETTING_VERSION : JSON.stringify(storedRows[0]!.value)
        if (currentVersion !== args.version) throw new SystemOperationRejected('CONFLICT')
        try {
          await saveSetting(args.key, args.value, { adminId: actor.userId, db: { query: tx.query.bind(tx) as never }, description: undefined })
        } catch (error) {
          if (error instanceof SystemSettingValidationError) throw new SystemOperationRejected('INVALID_INPUT')
          if (error instanceof SystemSettingWriteGuardError) throw new SystemOperationRejected('FORBIDDEN')
          throw error
        }
        return { completion: 'done', summary: `已将系统设置「${args.key}」修改为 ${describeSettingValue(args.value)}。`, effectReference: `admin-setting:${args.key}` }
      })
      afterSettingChange(args.key, args.value)
      return result
    },
  }

  const ops = [...readOps, ackOp, resetOp, adjustOp, settingOp]
  if (deps.remoteDriverV4) {
    const reverifyOp = antigravityReverify(runner, authorizeAdmin, deps.remoteDriverV4, deps.reverifyAudit)
    ops.push({ ...reverifyOp, uiRefresh: ['admin'] })
  }
  if (!deps.flow) return ops
  const getFlow = deps.flow
  const visible = async (actor: SystemActor) =>
    actor.userId === '3' && actor.role === 'admin' && actor.agentId === 'main' && !!getFlow()?.poolView()?.managed
  const authorize = async (actor: SystemActor) => {
    if (!await visible(actor)) throw new SystemOperationRejected('FORBIDDEN')
    await authorizeAdmin(actor)
  }
  const slotSchema = z.custom<Slot>(validSlot)
  const request = z.object({ slot: slotSchema, music: z.boolean(), recoverOnce: z.boolean() }).strict()
  const frozen = request.extend({ version: z.string().uuid(), allUsers: z.boolean() }).strict()
  const current = (slot: Slot) => {
    const hub = getFlow()
    const state = hub?.ownerFlowState(slot)
    if (!state || !hub) throw new SystemOperationRejected('CONFLICT')
    return { hub, state }
  }
  const bound = (actor: SystemActor, execution: SystemActionExecutionContext) => {
    const args = frozen.parse(execution.args)
    const { hub, state } = current(args.slot)
    if (actor.userId !== execution.userId || actor.agentId !== execution.agentId ||
        actor.sessionId !== execution.sessionId || args.version !== execution.expectedVersion ||
        state.version !== args.version || state.allUsers !== args.allUsers) throw new SystemOperationRejected('CONFLICT')
    return { args, hub, state }
  }
  ops.push({
    ...common, visible, authorize, id: 'admin.pools.flow-status', title: '查看 Google Flow 共享接单和配乐状态',
    effect: 'read', schema: emptySchema, input: {},
    read: async () => {
      const pool = getFlow()?.poolView()
      if (!pool) throw new SystemOperationRejected('UNAVAILABLE')
      return {
        worker: pool.worker, allUsers: pool.allUsers,
        members: pool.members.filter(s => s.status !== 'empty').map(({ slot, status, music, busy, musicBusy }) =>
          ({ slot, status, music, busy, musicBusy })),
      }
    },
  }, {
    ...common, visible, authorize, id: 'admin.pools.flow-enable', title: '验证并恢复已登记的 Google Flow 服务账号',
    effect: 'write', riskTier: 'low', uiRefresh: ['admin'], schema: request, frozenSchema: frozen,
    input: { slot: '1–4', music: '同时启用订阅配乐，不关闭已有配乐', recoverOnce: '临时占用后允许自动复核一次' },
    prepare: async (_actor, raw) => {
      const input = request.parse(raw)
      const { hub, state } = current(input.slot)
      const slot = hub.poolView()?.members.find(s => s.slot === input.slot)
      if (!slot || slot.busy || slot.musicBusy) throw new SystemOperationRejected('CONFLICT')
      const music = state.music || input.music
      const scope = state.allUsers ? '当前实例所有用户' : '现有允许名单内的用户'
      return {
        args: { ...input, version: state.version, allUsers: state.allUsers },
        expectedVersion: state.version, resourceKey: 'flow-pool:' + input.slot,
        preview: {
          title: '恢复 Google Flow 服务账号 ' + input.slot,
          description: '只验证已登录的服务专窗，不替你登录、不生成作品。所有所选渠道验证成功才启用。',
          scope,
          before: [{ label: '接单', value: state.status === 'active' ? '已开启' : '待核查' },
            { label: '订阅配乐', value: state.music ? '已开启' : '未开启' }],
          after: [{ label: '图像和视频', value: '开启' }, { label: '订阅配乐', value: music ? '开启' : '未开启' },
            { label: '临时占用后自动复核', value: input.recoverOnce ? '一次，最长 24 小时（重启保留）' : '关闭' }],
          consequences: [
            scope + '可以使用这份订阅的额度。后续生成按原规则计费，不切换至其他付费渠道。',
            '不会重试旧订单。手动暂停、登录失效、有草稿、待同意条款或提交结果不明时不会自动恢复。可在服务池暂停接单。',
          ],
          price: noPrice, destructive: false,
        },
      }
    },
    authorizeExecution: async (actor, execution) => { await authorize(actor); bound(actor, execution) },
    execute: async (actor, execution) => {
      const { args, hub, state } = bound(actor, execution)
      const adminId = actor.userId
      const actionId = execution.id
      const audit = (via: string) => (deps.flowAudit ?? writeAdminAuditBestEffort)(
        { adminId }, 'flow_pool.patch', 'flow_pool:' + args.slot,
        { status: via === 'busy-recheck' ? 'review' : state.status, music: via !== 'busy-recheck' && state.music },
        { active: true, music: args.music || state.music, recoverOnce: via !== 'busy-recheck' && args.recoverOnce, via, action_id: actionId },
      )
      // File-backed pool: single atomic publish after both probes, not a fictitious PG transaction.
      // Unknown effects are left to the action ledger; never replay an ambiguous write.
      try {
        await hub.enableOwnerFlow(args.slot, args.version, args.music, args.recoverOnce, {
          reauthorize: () => authorize(actor), verifyMusic: deps.flowProbe ?? verifyMusic,
          recovered: () => audit('busy-recheck'),
        })
      } catch (error) {
        if (error instanceof FlowError) throw new SystemOperationRejected('CONFLICT')
        throw error
      }
      await audit('oc-system')
      return {
        completion: 'done', effectReference: 'flow-pool:' + args.slot,
        summary: '账号 ' + args.slot + ' 已恢复接单' + (state.music || args.music ? '，订阅配乐可用。' : '。'),
      }
    },
  })
  return ops
}

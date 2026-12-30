/** Real preference operations reuse the manual setting validators and atomic writer. */
import { isDeepStrictEqual } from 'node:util'
import type { Pool } from 'pg'
import { z } from 'zod'
import { SYSTEM_ACTION_REFRESH_CATEGORIES, type SystemActionResult } from '@openclaude/protocol'
import type { QueryRunner } from '../db/queries.js'
import { isPluginAvailable } from '../plugins/catalogPolicy.js'
import { normalizeAutoDreamPreferencePatch, resolveAutoDreamFeature } from '../user/autoDreamPreferenceCodec.js'
import {
  getVersionedPreferences,
  patchPreferences,
  PreferencesError,
  PreferencesPatchSchema,
  PreferencesSchema,
  resolvePreferencesPatch,
  type Preferences,
  type PreferencesPatch,
} from '../user/preferences.js'
import {
  adaptCapabilitySpecToOperation,
  type SystemActionExecutionContext,
  type SystemActor,
  type SystemOperation,
  SystemOperationRejected,
  type WriteCapabilitySpec,
} from './operations.js'
import {
  MAX_PG_RECEIPT_RESULT_BYTES,
  type PgActionReceiptTxOptions,
  withPgActionReceipt,
} from './pgReceipts.js'

const LABELS: Readonly<Record<string, string>> = Object.freeze({
  theme: '界面主题',
  default_model: '默认模型',
  default_effort: '默认思考强度',
  default_swarm_mode: '默认蜂群模式',
  running_send_behavior: '运行中发送行为',
  notify_email: '邮件通知',
  notify_telegram: 'Telegram 通知',
  qq_proactive_push: 'QQ 主动通知',
  wechat_show_tool_calls: '微信工具过程',
  wechat_proactive_push: '微信主动通知',
  auto_dream_enabled: '后台记忆整理',
  auto_optimizer_enabled: '自进化与匿名平台发现上报',
  hotkeys: '快捷键',
  intelligent_ui: '交互式回答',
  input_prediction: '输入预测',
  disabled_plugins: '停用的插件',
  enabled_plugins: '启用的默认关闭插件',
  system_assistant_profile: '会话称呼授权',
  system_assistant_recommendations: '主动推荐',
})

// Only display and keyboard settings; mixed or unknown patches still need confirmation.
export const LOW_RISK_PREFERENCE_KEYS: ReadonlySet<string> = new Set([
  'theme', 'hotkeys', 'intelligent_ui',
])

export function resolvePreferencesRiskTier(raw: unknown): 'low' | 'medium' {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'medium'
  const keys = Object.keys(raw)
  return keys.length > 0 && keys.every(key => LOW_RISK_PREFERENCE_KEYS.has(key)) ? 'low' : 'medium'
}

const PREFERENCES_VERSION_RE = /^[1-9][0-9]{0,19}$/

function hasDisallowedControlChar(value: string, allowWhitespace: boolean): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code === 127) return true
    if (code < 32 && (!allowWhitespace || (code !== 9 && code !== 10 && code !== 13))) return true
  }
  return false
}

export const preferencesUpdatePublicInputSchema = PreferencesPatchSchema.refine(
  p => Object.keys(p).length > 0,
  'empty patch',
)

/**
 * Strictly separated from `preferencesUpdatePublicInputSchema`:
 * binds the already-normalized canonical patch together with the snapshot CAS version so
 * execution never re-runs `resolvePreferencesPatch` normalization.
 */
export const preferencesUpdateFrozenArgsSchema = z
  .object({
    patch: preferencesUpdatePublicInputSchema.refine(
      patch => isDeepStrictEqual(normalizeAutoDreamPreferencePatch(patch), patch),
      'frozen preferences patch must already be normalized',
    ),
    expectedVersion: z
      .string()
      .refine(
        v => v === 'missing' || PREFERENCES_VERSION_RE.test(v),
        'invalid expected preferences version',
      ),
  })
  .strict()

export type PreferencesUpdateFrozenArgs = z.infer<typeof preferencesUpdateFrozenArgsSchema>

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

export const preferencesUpdateReceiptSchema = z
  .object({
    summary: z
      .string()
      .min(1)
      .max(4000)
      .refine(s => !hasDisallowedControlChar(s, false)),
    completion: z.literal('done'),
    effectReference: z
      .string()
      .min(1)
      .max(512)
      .refine(s => !hasDisallowedControlChar(s, false))
      .optional(),
    code: z
      .string()
      .min(1)
      .max(200)
      .refine(s => !hasDisallowedControlChar(s, false))
      .optional(),
    changes: z.array(receiptChangeSchema).max(16).optional(),
    refreshCategories: z
      .array(z.enum(SYSTEM_ACTION_REFRESH_CATEGORIES))
      .max(SYSTEM_ACTION_REFRESH_CATEGORIES.length)
      .optional(),
  })
  .strict()
  .refine(
    receipt => Buffer.byteLength(JSON.stringify(receipt), 'utf8') <= MAX_PG_RECEIPT_RESULT_BYTES,
    'preferences.update receipt exceeds 8 KiB UTF-8 ceiling',
  )

const readSchema = z.object({ keys: z.array(PreferencesSchema.keyof()).min(1).max(32).optional() }).strict()
const DEFAULT_KEYS = [
  'theme',
  'default_model',
  'default_effort',
  'intelligent_ui',
  'input_prediction',
  'system_assistant_recommendations',
]

export interface PreferencesSnapshotWithVersion {
  prefs: Preferences
  updated_at: string
  version: string
}

export interface PreferenceOperationDeps {
  /** Fresh account status/role check; no ensure/account mutation. */
  authorize(actor: SystemActor): Promise<void>
  runner?: QueryRunner
  privacySupported(userId: string): Promise<boolean>
  /** True only after each background formal write also creates its own approved proposal. */
  backgroundApprovalReady?: (userId: string) => Promise<boolean>
  /**
   * Fresh Auto-Dream entitlement & availability check used at execution time without
   * re-running `resolvePreferencesPatch` normalization.
   */
  checkAutoDreamFeature?: (
    userId: string,
    mode: { legacyEnabled: boolean; optimizerEnabled: boolean },
  ) => Promise<{ eligible: boolean; available: boolean }>
  read?: (userId: string) => Promise<PreferencesSnapshotWithVersion>
  resolve?: (userId: string, raw: unknown) => Promise<PreferencesPatch>
  write?: (
    userId: string,
    patch: unknown,
    version: string,
    role: SystemActor['role'],
    runner: QueryRunner,
  ) => Promise<unknown>
  effect?: (
    actor: SystemActor,
    execution: SystemActionExecutionContext,
    work: (runner: QueryRunner) => Promise<SystemActionResult>,
    options?: PgActionReceiptTxOptions,
  ) => Promise<SystemActionResult>
  /** Optional same-connection pre-commit audit hook forwarded to `withPgActionReceipt`. */
  preCommitAudit?: PgActionReceiptTxOptions['preCommitAudit']
}

function readablePreference(actor: SystemActor, key: string, value: unknown): unknown {
  if (key === 'system_assistant_profile' && value && typeof value === 'object') {
    const profile = value as { enabled?: unknown; sessionId?: unknown }
    if (profile.enabled !== true || profile.sessionId !== actor.sessionId) {
      return { enabled: profile.enabled === true, authorizedForCurrentSession: false }
    }
  }
  return value
}

function display(value: unknown): string {
  if (value === undefined) return '使用系统默认值'
  if (value === null) return '恢复系统默认值'
  if (typeof value === 'boolean') return value ? '开启' : '关闭'
  return typeof value === 'string' ? value : JSON.stringify(value)
}

async function translate<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (e) {
    if (!(e instanceof PreferencesError)) throw e
    const code = e.code === 'VALIDATION' ? 'INVALID_INPUT' : e.code
    if (code === 'INTERNAL') throw e
    throw new SystemOperationRejected(code)
  }
}

function summarizePatchResult(patchObj: Record<string, unknown>): string {
  const keys = Object.keys(patchObj).sort()
  if (keys.length === 1) {
    const k = keys[0]!
    const label = LABELS[k] ?? k
    const val = patchObj[k]
    if (typeof val === 'boolean') return `已${val ? '开启' : '关闭'}「${label}」。`
    if (val === null) return `已将「${label}」恢复为系统默认值。`
    return `已将「${label}」设为 ${display(val)}。`
  }
  if (keys.length > 1) {
    const names = keys.slice(0, 4).map(k => LABELS[k] ?? k).join('、')
    return keys.length > 4
      ? `已保存 ${keys.length} 项偏好设置：${names} 等。`
      : `已保存 ${keys.length} 项偏好设置：${names}。`
  }
  return '偏好已保存。'
}

export function createPreferencesUpdateSpec(
  deps: PreferenceOperationDeps,
): WriteCapabilitySpec<PreferencesPatch, PreferencesSnapshotWithVersion, PreferencesUpdateFrozenArgs> {
  const read =
    deps.read ??
    (deps.runner ? (uid: string) => getVersionedPreferences(uid, deps.runner) : getVersionedPreferences)
  const checkAutoDreamFeature =
    deps.checkAutoDreamFeature ??
    ((userId: string, mode: { legacyEnabled: boolean; optimizerEnabled: boolean }) =>
      resolveAutoDreamFeature(userId, mode.legacyEnabled, mode.optimizerEnabled))
  const resolve =
    deps.resolve ??
    ((uid: string, raw: unknown) =>
      resolvePreferencesPatch(uid, raw, {
        feature: (userId, mode) =>
          checkAutoDreamFeature(userId, {
            legacyEnabled: mode?.legacyEnabled ?? false,
            optimizerEnabled: mode?.optimizerEnabled ?? false,
          }),
      }))
  const write = deps.write ?? patchPreferences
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

  async function validateForFreeze(actor: SystemActor, raw: PreferencesPatch): Promise<PreferencesPatch> {
    const normalized = await translate(() => resolve(actor.userId, raw))
    if (
      (normalized.auto_dream_enabled === true || normalized.auto_optimizer_enabled === true) &&
      deps.backgroundApprovalReady !== undefined &&
      !(await deps.backgroundApprovalReady(actor.userId))
    ) {
      throw new SystemOperationRejected('UNAVAILABLE')
    }
    const profile = (normalized as Record<string, unknown>).system_assistant_profile
    if (
      profile &&
      typeof profile === 'object' &&
      (profile as { enabled?: unknown }).enabled === true &&
      !(await deps.privacySupported(actor.userId))
    ) {
      throw new SystemOperationRejected('CONFLICT')
    }
    return normalized
  }

  return {
    effect: 'write',
    id: 'preferences.update',
    operationVersion: 1,
    title: '更改偏好设置',
    topic: 'preferences',
    executor: 'master',
    roles: ['user', 'admin'],
    policyId: 'preferences.update',
    uiRefresh: ['preferences'],
    input: {
      type: 'object',
      fields: Object.keys(PreferencesPatchSchema.shape),
      nullSemantics: '将字段设为 null 可恢复系统默认值（顶层扁平对象，禁止包在 patch 键内）',
      lowRiskFields: [...LOW_RISK_PREFERENCE_KEYS],
      note: '仅修改 lowRiskFields 中的界面偏好可直接 apply，其他变更需 prepare 确认',
    },
    publicInputSchema: preferencesUpdatePublicInputSchema,
    frozenArgsSchema: preferencesUpdateFrozenArgsSchema,
    receiptSchema: preferencesUpdateReceiptSchema,
    maxRiskTier: 'medium',
    baseRiskTier: 'low',
    concurrencyPolicy: 'optimistic_cas',
    auditSpec: {
      action: 'system_action.preferences.update',
      targetType: 'user_preferences',
      requireSameTxAudit: true,
    },
    authorizeSubject: async actor => {
      await deps.authorize(actor)
    },
    loadSnapshot: async actor => read(actor.userId),
    evaluateRiskTier: (_actor, input) => resolvePreferencesRiskTier(input),
    freeze: async (actor, input, snapshot, riskTier) => {
      const normalized = await validateForFreeze(actor, input)
      const fields = Object.keys(normalized).sort()
      const consequences = [
        '仅修改列出的账号偏好；已有对话历史不会撤回。',
        '不会安装、授权插件，也不会替你发送通知。',
      ]
      if (fields.includes('default_model') || fields.includes('default_effort')) {
        consequences.push('影响后续采用默认值的会话；模型用量按实际所选模型计费。')
      }
      if (normalized.auto_dream_enabled === true) {
        consequences.push('后台记忆整理可改动正式记忆并消耗模型额度；执行仍受套餐权限和平台可用性限制。')
      }
      if (normalized.auto_optimizer_enabled === true) {
        consequences.push('允许自进化审计并向平台上报匿名发现；后台任务可能消耗模型额度。')
      }
      if (fields.includes('system_assistant_profile')) {
        consequences.push('新授权只适用于指定会话；撤回后续注入不能删除模型已接收的历史内容。')
      }
      const frozenArgs: PreferencesUpdateFrozenArgs = {
        patch: normalized,
        expectedVersion: snapshot.version,
      }
      return {
        args: frozenArgs,
        expectedVersion: snapshot.version,
        resourceKey: `preferences:${actor.userId}`,
        preview: {
          title: '更改偏好设置',
          description: '仅修改列出的偏好；如果设置已发生变化，请重试。',
          scope: '本人账号偏好',
          before: fields.map(k => ({
            label: LABELS[k] ?? k,
            value: display(snapshot.prefs[k as keyof Preferences]),
          })),
          after: fields.map(k => ({
            label: LABELS[k] ?? k,
            value: display((normalized as Record<string, unknown>)[k]),
          })),
          consequences,
          destructive: false,
          riskTier,
          price: {
            kind: 'none' as const,
            label: '保存设置不收费',
            note: '启用功能后的实际模型任务或第三方服务仍按原规则收费。',
          },
        },
      }
    },
    evaluateExecutionRiskTier: (_actor, execution) => resolvePreferencesRiskTier(execution.args.patch),
    recheckRiskOnExecute: false,
    authorizeExecution: async (actor, execution) => {
      await deps.authorize(actor)
      const { patch, expectedVersion } = execution.args
      if (!execution.expectedVersion || execution.expectedVersion !== expectedVersion) {
        throw new SystemOperationRejected('CONFLICT')
      }
      if (!isDeepStrictEqual(normalizeAutoDreamPreferencePatch(patch), patch)) {
        throw new SystemOperationRejected('CONFLICT')
      }
      if (patch.enabled_plugins?.some(slug => !isPluginAvailable(slug))) {
        throw new SystemOperationRejected('INVALID_INPUT')
      }
      const legacyEnabled = patch.auto_dream_enabled === true
      const optimizerEnabled = patch.auto_optimizer_enabled === true
      if (legacyEnabled || optimizerEnabled) {
        if (
          deps.backgroundApprovalReady !== undefined &&
          !(await deps.backgroundApprovalReady(actor.userId))
        ) {
          throw new SystemOperationRejected('UNAVAILABLE')
        }
        const feature = await checkAutoDreamFeature(actor.userId, {
          legacyEnabled,
          optimizerEnabled,
        })
        if (!feature.eligible) throw new SystemOperationRejected('FORBIDDEN')
        if (!feature.available) throw new SystemOperationRejected('UNAVAILABLE')
      }
      const profile = (patch as Record<string, unknown>).system_assistant_profile
      if (
        profile &&
        typeof profile === 'object' &&
        (profile as { enabled?: unknown }).enabled === true &&
        !(await deps.privacySupported(actor.userId))
      ) {
        throw new SystemOperationRejected('CONFLICT')
      }
    },
    execute: async (actor, execution) => {
      const { patch, expectedVersion } = execution.args
      if (!execution.expectedVersion || execution.expectedVersion !== expectedVersion) {
        throw new SystemOperationRejected('CONFLICT')
      }
      const txOptions: PgActionReceiptTxOptions = {
        ...(execution.proposalSource === 'pg' ? { proposalId: execution.id } : {}),
        ...(execution.idempotencyKey !== undefined ? { idempotencyKey: execution.idempotencyKey } : {}),
        ...(execution.requestBindingHash !== undefined
          ? { requestBindingHash: execution.requestBindingHash }
          : {}),
        ...(execution.frozenInputHash !== undefined ? { frozenInputHash: execution.frozenInputHash } : {}),
        ...(execution.admissionSnapshot !== undefined
          ? { admissionSnapshot: execution.admissionSnapshot }
          : {}),
        defaultChangesFromPreview: execution.preview,
        ...(deps.preCommitAudit ? { preCommitAudit: deps.preCommitAudit } : {}),
      }
      return runEffect(
        actor,
        execution,
        async runner => {
          await translate(() => write(actor.userId, patch, expectedVersion, actor.role, runner))
          const patchObj = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>
          return {
            summary: summarizePatchResult(patchObj),
            completion: 'done',
            refreshCategories: ['preferences'],
          }
        },
        txOptions,
      )
    },
  }
}

export function preferenceOperations(deps: PreferenceOperationDeps): SystemOperation[] {
  const read =
    deps.read ??
    (deps.runner ? (uid: string) => getVersionedPreferences(uid, deps.runner) : getVersionedPreferences)
  return [
    {
      id: 'preferences.read',
      version: 1,
      title: '查看偏好设置',
      topic: 'preferences',
      effect: 'read',
      executor: 'master',
      roles: ['user', 'admin'],
      authorize: deps.authorize,
      schema: readSchema,
      input: {
        keys: { type: 'array', optional: true, values: Object.keys(PreferencesSchema.shape) },
      },
      read: async (actor, raw) => {
        const { keys } = raw as z.infer<typeof readSchema>
        const snapshot = await read(actor.userId)
        const wanted = keys ?? DEFAULT_KEYS
        return {
          prefs: Object.fromEntries(
            wanted
              .filter(k => k in snapshot.prefs)
              .map(k => [k, readablePreference(actor, k, snapshot.prefs[k as keyof Preferences])]),
          ),
          version: snapshot.version,
        }
      },
    },
    adaptCapabilitySpecToOperation(createPreferencesUpdateSpec(deps)),
  ]
}

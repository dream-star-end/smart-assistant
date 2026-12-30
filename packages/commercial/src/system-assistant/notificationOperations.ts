/** Own inbox writes use the exact approved IDs and the shared PG receipt transaction. */
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { SystemActionResult } from '@openclaude/protocol'
import type { QueryRunner } from '../db/queries.js'
import { InboxError } from '../inbox/inbox.js'
import {
  InboxApprovalConflict,
  type InboxReadReference,
  type InboxReadSnapshot,
  markApprovedInboxRead,
  snapshotInboxRead,
} from '../inbox/readApproval.js'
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

const idSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .refine(value => BigInt(value) <= 9223372036854775807n)
const versionSchema = z.string().regex(/^[0-9]{1,10}$/)
const frozenMessageRefSchema = z.object({ id: idSchema, version: versionSchema }).strict()

const singleInputSchema = z.object({ messageId: idSchema }).strict()
const markReadFrozenSchema = z
  .object({
    messages: z.array(frozenMessageRefSchema),
    title: z.string().max(200).optional(),
  })
  .strict()

function hasDisallowedControlChar(value: string, allowWhitespace: boolean): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code === 127) return true
    if (code < 32 && (!allowWhitespace || (code !== 9 && code !== 10 && code !== 13))) return true
  }
  return false
}

function isStrictlyAscendingUniqueRefs(messages: readonly InboxReadReference[]): boolean {
  for (let i = 0; i < messages.length; i += 1) {
    if (i > 0 && BigInt(messages[i - 1]!.id) >= BigInt(messages[i]!.id)) return false
  }
  return true
}

export const notificationsReadAllPublicInputSchema = z.object({}).strict()

export const notificationsReadAllFrozenArgsSchema = z
  .object({
    messageIds: z.array(idSchema).min(1),
    messages: z.array(frozenMessageRefSchema).min(1),
    summary: z
      .string()
      .min(1)
      .max(200)
      .refine(s => !hasDisallowedControlChar(s, false)),
  })
  .strict()
  .refine(
    data =>
      data.messageIds.length === data.messages.length &&
      data.messages.every((m, idx) => m.id === data.messageIds[idx]) &&
      isStrictlyAscendingUniqueRefs(data.messages),
    'frozen messageIds must match strictly ascending unique messages',
  )

export type NotificationsReadAllFrozenArgs = z.infer<typeof notificationsReadAllFrozenArgsSchema>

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

export const notificationsReceiptSchema = z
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
  })
  .strict()
  .refine(
    receipt => Buffer.byteLength(JSON.stringify(receipt), 'utf8') <= MAX_PG_RECEIPT_RESULT_BYTES,
    'notifications receipt exceeds 8 KiB UTF-8 ceiling',
  )

const digest = (messages: unknown) => createHash('sha256').update(JSON.stringify(messages)).digest('hex')

function sanitizeSingleLine(raw: string | undefined, max: number): string {
  return Array.from(raw ?? '', char => (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? ' ' : char))
    .join('')
    .slice(0, max)
}

function sortAndValidateFrozenMessages(messages: readonly InboxReadReference[]): InboxReadReference[] {
  const sorted = [...messages].sort((a, b) => {
    const left = BigInt(a.id)
    const right = BigInt(b.id)
    return left < right ? -1 : left > right ? 1 : 0
  })
  if (!isStrictlyAscendingUniqueRefs(sorted)) {
    throw new SystemOperationRejected('CONFLICT')
  }
  return sorted
}

function buildReadAllSummary(messageIds: readonly string[]): string {
  const count = messageIds.length
  if (count === 1) return `冻结 1 条未读通知（#${messageIds[0]}）`
  return `冻结 ${count} 条未读通知（#${messageIds[0]} 至 #${messageIds[count - 1]}）`
}

function buildNotificationReceiptOptions(
  execution: SystemActionExecutionContext,
  preCommitAudit?: PgActionReceiptTxOptions['preCommitAudit'],
): PgActionReceiptTxOptions {
  return {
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
    ...(preCommitAudit ? { preCommitAudit } : {}),
  }
}

export interface NotificationOperationDeps {
  authorize(actor: SystemActor): Promise<void>
  runner?: QueryRunner
  snapshot?: typeof snapshotInboxRead
  write?: typeof markApprovedInboxRead
  effect?: (
    actor: SystemActor,
    execution: SystemActionExecutionContext,
    work: (runner: QueryRunner) => Promise<SystemActionResult>,
    options?: PgActionReceiptTxOptions,
  ) => Promise<SystemActionResult>
  preCommitAudit?: PgActionReceiptTxOptions['preCommitAudit']
}

async function translate<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof InboxApprovalConflict) throw new SystemOperationRejected('CONFLICT')
    if (error instanceof InboxError) {
      throw new SystemOperationRejected(error.code === 'NOT_FOUND' ? 'NOT_FOUND' : 'INVALID_INPUT')
    }
    throw error
  }
}

export function createNotificationsReadAllSpec(
  deps: NotificationOperationDeps,
): WriteCapabilitySpec<Record<string, never>, InboxReadSnapshot, NotificationsReadAllFrozenArgs> {
  const snapshot =
    deps.snapshot ?? ((userId: string, messageId: string | null) => snapshotInboxRead(userId, messageId, deps.runner))
  const write = deps.write ?? markApprovedInboxRead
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
    id: 'notifications.read-all',
    operationVersion: 1,
    title: '将本次未读通知全部标为已读',
    topic: 'sharing-notices',
    executor: 'master',
    roles: ['user', 'admin'],
    policyId: 'notifications.read-all',
    uiRefresh: ['notifications'],
    input: {},
    publicInputSchema: notificationsReadAllPublicInputSchema,
    frozenArgsSchema: notificationsReadAllFrozenArgsSchema,
    receiptSchema: notificationsReceiptSchema,
    maxRiskTier: 'low',
    baseRiskTier: 'low',
    concurrencyPolicy: 'serial_per_user',
    auditSpec: {
      action: 'system_action.notifications.read-all',
      targetType: 'inbox_messages',
      requireSameTxAudit: true,
    },
    authorizeSubject: async actor => {
      await deps.authorize(actor)
    },
    loadSnapshot: async actor => translate(() => snapshot(actor.userId, null)),
    evaluateRiskTier: () => 'low',
    freeze: (_actor, _input, loaded, riskTier) => {
      const sortedMessages = sortAndValidateFrozenMessages(loaded.messages)
      if (sortedMessages.length === 0) {
        throw new SystemOperationRejected('CONFLICT')
      }
      const messageIds = sortedMessages.map(m => m.id)
      const summary = buildReadAllSummary(messageIds)
      const args: NotificationsReadAllFrozenArgs = {
        messageIds,
        messages: sortedMessages,
        summary,
      }
      return {
        args,
        resourceKey: `notifications:${_actor.userId}`,
        expectedVersion: digest(sortedMessages),
        preview: {
          title: '将本次未读通知全部标为已读',
          description: `本次冻结 ${sortedMessages.length} 条通知；此后新增通知不在范围内。`,
          scope: '本人站内通知',
          before: [{ label: '本次未读数量', value: String(sortedMessages.length) }],
          after: [{ label: '目标状态', value: '已读' }],
          consequences: [
            '保留通知内容，不删除通知，不发送邮件或外部消息。',
            '仅处理本次选中的通知；删除、过期或版本变化后请重试。',
          ],
          destructive: false,
          riskTier,
          price: { kind: 'none', label: '标记已读不收费' },
        },
      }
    },
    evaluateExecutionRiskTier: () => 'low',
    recheckRiskOnExecute: false,
    authorizeExecution: async (actor, execution) => {
      await deps.authorize(actor)
      if (
        execution.args.messages.length === 0 ||
        execution.expectedVersion !== digest(execution.args.messages)
      ) {
        throw new SystemOperationRejected('CONFLICT')
      }
    },
    execute: async (actor, execution) =>
      runEffect(
        actor,
        execution,
        async runner => {
          const result = await translate(() => write(actor.userId, execution.args.messages, runner))
          return {
            summary: result.inserted
              ? `已将 ${result.inserted} 条通知标记为已读。`
              : '这些通知已是已读，本次无需新增标记。',
            completion: 'done',
          }
        },
        buildNotificationReceiptOptions(execution, deps.preCommitAudit),
      ),
  }
}

export function notificationOperations(deps: NotificationOperationDeps): SystemOperation[] {
  const snapshot =
    deps.snapshot ?? ((userId: string, messageId: string | null) => snapshotInboxRead(userId, messageId, deps.runner))
  const write = deps.write ?? markApprovedInboxRead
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

  const markReadOperation: SystemOperation = {
    id: 'notifications.mark-read',
    title: '将通知标为已读',
    version: 1,
    topic: 'sharing-notices',
    effect: 'write',
    executor: 'master',
    riskTier: 'low',
    roles: ['user', 'admin'],
    uiRefresh: ['notifications'],
    schema: singleInputSchema,
    frozenSchema: markReadFrozenSchema,
    input: { messageId: 'positive decimal notification ID' },
    authorize: deps.authorize,
    prepare: async (actor, raw) => {
      const result = await translate(() =>
        snapshot(actor.userId, (raw as z.infer<typeof singleInputSchema>).messageId),
      )
      const title = sanitizeSingleLine(result.title, 200)
      const args = { messages: result.messages, title }
      return {
        args,
        resourceKey: `notifications:${actor.userId}`,
        expectedVersion: digest(args.messages),
        preview: {
          title: '将通知标为已读',
          description: '仅修改下列通知的本人已读状态。',
          scope: '本人站内通知',
          before: [{ label: '通知标题', value: title }],
          after: [{ label: '目标状态', value: '已读' }],
          consequences: [
            '保留通知内容，不删除通知，不发送邮件或外部消息。',
            '仅处理本次选中的通知；删除、过期或版本变化后请重试。',
          ],
          destructive: false,
          price: { kind: 'none', label: '标记已读不收费' },
        },
      }
    },
    authorizeExecution: async (actor, execution) => {
      await deps.authorize(actor)
      const args = markReadFrozenSchema.parse(execution.args)
      if (args.messages.length !== 1 || execution.expectedVersion !== digest(args.messages)) {
        throw new SystemOperationRejected('CONFLICT')
      }
    },
    execute: async (actor, execution) =>
      runEffect(
        actor,
        execution,
        async runner => {
          const args = markReadFrozenSchema.parse(execution.args)
          const result = await translate(() => write(actor.userId, args.messages, runner))
          return {
            summary: result.inserted
              ? `已将 ${result.inserted} 条通知标记为已读。`
              : '这些通知已是已读，本次无需新增标记。',
            completion: 'done',
          }
        },
        buildNotificationReceiptOptions(execution, deps.preCommitAudit),
      ),
  }

  return [
    markReadOperation,
    adaptCapabilitySpecToOperation(createNotificationsReadAllSpec(deps)),
  ]
}

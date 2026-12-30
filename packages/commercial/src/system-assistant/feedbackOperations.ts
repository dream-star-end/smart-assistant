/** User feedback submission backed by the real PG feedback table + atomic PG receipt. */
import { z } from 'zod'
import type { SystemActionExecution } from '@openclaude/storage'
import type { SystemActionResult } from '@openclaude/protocol'
import { query, type QueryRunner } from '../db/queries.js'
import { withPgActionReceipt } from './pgReceipts.js'
import { boundOptionalUntrustedText, boundUntrustedText } from './readBounds.js'
import type { SystemActor, SystemOperation } from './operations.js'

const FEEDBACK_PREVIEW_CATEGORY_MAX_BYTES = 64
const FEEDBACK_PREVIEW_DESCRIPTION_MAX_BYTES = 256
const SQL_INSERT_FEEDBACK = `INSERT INTO feedback
       (user_id, category, description, request_id, version, session_id, user_agent, meta, traffic_class)
     VALUES ($1::bigint, $2, $3, NULL, NULL, $4, 'oc-system', '{"source":"system-assistant"}'::jsonb,
             (SELECT signal_traffic_class FROM users WHERE id = $1::bigint))
     RETURNING id::text AS id`

const noControl = (value: string) => ![...value].some(ch => {
  const n = ch.charCodeAt(0)
  return n === 127 || (n < 32 && n !== 9 && n !== 10 && n !== 13)
})
const singleLine = (value: string) => ![...value].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)

const feedbackInput = z.object({
  description: z.string().trim().min(1).max(10_000).refine(noControl, 'invalid control characters'),
  category: z.string().trim().min(1).max(32).refine(singleLine).default('general'),
  sessionId: z.string().trim().min(1).max(64).refine(singleLine).optional(),
}).strict()

const feedbackFrozen = z.object({
  description: z.string().min(1).max(10_000).refine(noControl),
  category: z.string().min(1).max(32).refine(singleLine),
  sessionId: z.string().min(1).max(64).refine(singleLine).nullable(),
}).strict()

export interface FeedbackOperationDeps {
  authorize(actor: SystemActor): Promise<void>
  insertInTx?: (runner: QueryRunner, input: { userId: string; category: string; description: string; sessionId: string | null }) => Promise<{ id: string }>
  effect?: (actor: SystemActor, execution: SystemActionExecution, work: (runner: QueryRunner) => Promise<SystemActionResult>) => Promise<SystemActionResult>
}

async function defaultInsertFeedbackInTx(
  runner: QueryRunner,
  input: { userId: string; category: string; description: string; sessionId: string | null },
): Promise<{ id: string }> {
  const res = await query<{ id: string }>(
    SQL_INSERT_FEEDBACK,
    [input.userId, input.category, input.description, input.sessionId],
    runner,
  )
  return { id: res.rows[0]!.id }
}

export function feedbackOperations(deps: FeedbackOperationDeps): SystemOperation[] {
  const insertInTx = deps.insertInTx ?? defaultInsertFeedbackInTx
  const effect = deps.effect ?? withPgActionReceipt
  return [{
    id: 'feedback.submit', version: 1, topic: 'sharing-notices', title: '提交产品反馈',
    executor: 'master', effect: 'write', riskTier: 'medium', roles: ['user', 'admin'],
    uiRefresh: [],
    schema: feedbackInput, frozenSchema: feedbackFrozen,
    input: { description: 'feedback text (1..10000 chars)', category: 'optional category (default general, max 32 chars)', sessionId: 'optional related session ID' },
    authorize: deps.authorize,
    prepare: async (actor, raw) => {
      const parsed = feedbackInput.parse(raw)
      const args = { description: parsed.description, category: parsed.category, sessionId: parsed.sessionId ?? actor.sessionId.slice(0, 64) }
      const safeCategory = boundUntrustedText(args.category, FEEDBACK_PREVIEW_CATEGORY_MAX_BYTES, { singleLine: true }) || 'general'
      const boundedDesc = boundOptionalUntrustedText(parsed.description, FEEDBACK_PREVIEW_DESCRIPTION_MAX_BYTES, { singleLine: true })
      const snippet = boundedDesc ? (boundedDesc.truncated ? `${boundedDesc.text}…` : boundedDesc.text) : ''
      return {
        args,
        resourceKey: `feedback:${actor.userId}`,
        preview: {
          title: '提交产品反馈',
          description: '将您的反馈意见记录到平台反馈系统，供产品与技术团队跟进。',
          scope: '本人反馈记录',
          before: [],
          after: [
            { label: '反馈分类', value: safeCategory },
            { label: '反馈内容', value: snippet },
          ],
          consequences: ['反馈仅提交给平台管理员查看，不会修改账号设置或对话记录。'],
          price: { kind: 'none', label: '提交反馈不收费' },
          destructive: false,
        },
      }
    },
    authorizeExecution: async (actor, execution) => {
      await deps.authorize(actor)
      feedbackFrozen.parse(execution.args)
    },
    execute: async (actor, execution) => effect(actor, execution, async runner => {
      const args = feedbackFrozen.parse(execution.args)
      const row = await insertInTx(runner, { userId: actor.userId, category: args.category, description: args.description, sessionId: args.sessionId })
      return { completion: 'done', summary: `反馈已提交（编号 #${row.id}），感谢您的建议。`, effectReference: `feedback:${row.id}` }
    }),
  }]
}

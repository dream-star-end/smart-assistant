/** PG-only effects and their positive receipts commit on the same connection. No constructor I/O. */
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import type { SystemActionChange, SystemActionResult } from '@openclaude/protocol'
import type { SystemActionExecution, SystemActionReceiptBinding } from '@openclaude/storage'
import { getPool } from '../db/index.js'
import { query, type QueryRunner } from '../db/queries.js'
import { SystemOperationRejected, type SystemActor } from './operations.js'

export const MAX_PG_RECEIPT_RESULT_BYTES = 8192

const MAX_SUMMARY_CHARS = 4000
const MAX_CHANGE_ITEMS = 16
const MAX_CHANGE_LABEL_CHARS = 200
const MAX_CHANGE_CONTENT_CHARS = 500

function hasControlChar(s: string, allowWhitespace: boolean): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const n = s.charCodeAt(i)
    if (n === 127) return true
    if (n < 32 && (!allowWhitespace || (n !== 9 && n !== 10 && n !== 13))) return true
  }
  return false
}

function truncateSafeUnicode(str: string, maxLength: number): string {
  if (str.length <= maxLength) return str
  let out = ''
  for (const ch of str) {
    if (out.length + ch.length > maxLength) break
    out += ch
  }
  return out
}

function fitSummaryToByteBudget(
  baseWithoutSummary: Omit<SystemActionResult, 'summary'>,
  summary: string,
  maxBytes: number,
): string | null {
  const capped = truncateSafeUnicode(summary, MAX_SUMMARY_CHARS)
  if (
    Buffer.byteLength(JSON.stringify({ ...baseWithoutSummary, summary: capped }), 'utf8') <=
    maxBytes
  ) {
    return capped
  }
  const codePoints = Array.from(capped)
  let lo = 1
  let hi = codePoints.length
  let best = ''
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const slice = codePoints.slice(0, mid).join('')
    const size = Buffer.byteLength(
      JSON.stringify({ ...baseWithoutSummary, summary: slice }),
      'utf8',
    )
    if (size <= maxBytes) {
      best = slice
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best.length > 0 ? best : null
}

const bounded = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(s => !hasControlChar(s, false))

const boundedContent = (max: number) =>
  z
    .string()
    .max(max)
    .refine(s => !hasControlChar(s, true))

const changeSchema = z
  .object({
    label: bounded(MAX_CHANGE_LABEL_CHARS),
    before: boundedContent(MAX_CHANGE_CONTENT_CHARS).optional(),
    after: boundedContent(MAX_CHANGE_CONTENT_CHARS),
  })
  .strict()

const writeResultSchema = z
  .object({
    summary: bounded(MAX_SUMMARY_CHARS),
    completion: z.enum(['done', 'accepted', 'awaiting_user']),
    effectReference: bounded(512).optional(),
    code: bounded(200).optional(),
    changes: z.array(changeSchema).max(MAX_CHANGE_ITEMS).optional(),
  })
  .strict()

const compatEnvelopeSchema = z
  .object({
    summary: z
      .string()
      .min(1)
      .refine(s => !hasControlChar(s, false)),
    completion: z.enum(['done', 'accepted', 'awaiting_user']),
    effectReference: bounded(512).optional(),
    code: bounded(200).optional(),
    changes: z.unknown().optional(),
  })
  .passthrough()

const compatChangeSchema = z
  .object({
    label: z
      .string()
      .min(1)
      .refine(s => !hasControlChar(s, false)),
    before: z
      .string()
      .refine(s => !hasControlChar(s, true))
      .optional(),
    after: z.string().refine(s => !hasControlChar(s, true)),
  })
  .passthrough()

export function encodeBoundedPgReceiptResult(result: SystemActionResult): {
  result: SystemActionResult
  json: string
  bytes: number
  droppedChanges: boolean
} {
  const parsed = writeResultSchema.safeParse(result)
  if (!parsed.success) throw new SystemOperationRejected('INVALID_INPUT')

  const data = parsed.data
  const normalizedChanges =
    data.changes && data.changes.length > 0
      ? data.changes.map(c =>
          c.before !== undefined
            ? { label: c.label, before: c.before, after: c.after }
            : { label: c.label, after: c.after },
        )
      : undefined

  const normalized: SystemActionResult = {
    summary: data.summary,
    completion: data.completion,
    ...(data.effectReference !== undefined ? { effectReference: data.effectReference } : {}),
    ...(data.code !== undefined ? { code: data.code } : {}),
    ...(normalizedChanges !== undefined ? { changes: normalizedChanges } : {}),
  }

  const fullJson = JSON.stringify(normalized)
  const fullBytes = Buffer.byteLength(fullJson, 'utf8')
  if (fullBytes <= MAX_PG_RECEIPT_RESULT_BYTES) {
    return { result: normalized, json: fullJson, bytes: fullBytes, droppedChanges: false }
  }

  if (normalizedChanges !== undefined) {
    const withoutChanges: SystemActionResult = {
      summary: data.summary,
      completion: data.completion,
      ...(data.effectReference !== undefined ? { effectReference: data.effectReference } : {}),
      ...(data.code !== undefined ? { code: data.code } : {}),
    }
    const compactJson = JSON.stringify(withoutChanges)
    const compactBytes = Buffer.byteLength(compactJson, 'utf8')
    if (compactBytes <= MAX_PG_RECEIPT_RESULT_BYTES) {
      return {
        result: withoutChanges,
        json: compactJson,
        bytes: compactBytes,
        droppedChanges: true,
      }
    }
  }

  throw new SystemOperationRejected('INVALID_INPUT')
}

export function parseCompatPgActionResult(raw: unknown): SystemActionResult | null {
  const envelope = compatEnvelopeSchema.safeParse(raw)
  if (!envelope.success) return null

  const { summary: rawSummary, completion, effectReference, code, changes: rawChanges } = envelope.data

  let normalizedChanges: SystemActionChange[] | undefined
  if (rawChanges !== undefined) {
    if (!Array.isArray(rawChanges)) return null
    if (rawChanges.length > 0) {
      const parsedItems: SystemActionChange[] = []
      let oversizedChanges = rawChanges.length > MAX_CHANGE_ITEMS
      for (const item of rawChanges) {
        const parsedItem = compatChangeSchema.safeParse(item)
        if (!parsedItem.success) return null
        const c = parsedItem.data
        if (
          c.label.length > MAX_CHANGE_LABEL_CHARS ||
          c.after.length > MAX_CHANGE_CONTENT_CHARS ||
          (c.before !== undefined && c.before.length > MAX_CHANGE_CONTENT_CHARS)
        ) {
          oversizedChanges = true
        } else if (!oversizedChanges) {
          parsedItems.push(
            c.before !== undefined
              ? { label: c.label, before: c.before, after: c.after }
              : { label: c.label, after: c.after },
          )
        }
      }
      if (!oversizedChanges && parsedItems.length > 0) {
        normalizedChanges = parsedItems
      }
    }
  }

  const baseWithoutSummary: Omit<SystemActionResult, 'summary'> = {
    completion,
    ...(effectReference !== undefined ? { effectReference } : {}),
    ...(code !== undefined ? { code } : {}),
  }

  const truncatedSummary = truncateSafeUnicode(rawSummary, MAX_SUMMARY_CHARS)
  if (normalizedChanges !== undefined) {
    const withChanges: SystemActionResult = {
      summary: truncatedSummary,
      ...baseWithoutSummary,
      changes: normalizedChanges,
    }
    if (Buffer.byteLength(JSON.stringify(withChanges), 'utf8') <= MAX_PG_RECEIPT_RESULT_BYTES) {
      return withChanges
    }
  }

  const fittedSummary = fitSummaryToByteBudget(
    baseWithoutSummary,
    truncatedSummary,
    MAX_PG_RECEIPT_RESULT_BYTES,
  )
  if (!fittedSummary) return null
  return { summary: fittedSummary, ...baseWithoutSummary }
}

const hash = /^[a-f0-9]{64}$/
interface ReceiptRow { action_id: string; user_id: string; session_id: string; agent_id: string; operation_id: string;
  operation_version: number; request_hash: string; input_hash: string; result_json: unknown }
/** The caller must retain the ledger's unknown fence until a positive exact receipt is available. */
export class PgActionOutcomeUnknown extends Error {
  constructor() { super('System action outcome requires a committed receipt'); this.name = 'PgActionOutcomeUnknown' }
}
function validBinding(binding: SystemActionReceiptBinding): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(binding.id)
    && /^[1-9][0-9]{0,18}$/.test(binding.userId) && typeof binding.requestHash === 'string' && hash.test(binding.requestHash)
    && hash.test(binding.inputHash) && Number.isSafeInteger(binding.operationVersion) && binding.operationVersion > 0
}
async function lookup(binding: SystemActionReceiptBinding, runner: QueryRunner): Promise<SystemActionResult | null> {
  const found = await query<ReceiptRow>(`SELECT action_id::text,user_id::text,session_id,agent_id,operation_id,
    operation_version,request_hash,input_hash,result_json FROM system_action_receipts WHERE action_id=$1::uuid`, [binding.id], runner)
  const row = found.rows[0]
  if (!row) return null
  if (row.action_id !== binding.id || row.user_id !== binding.userId || row.session_id !== binding.sessionId
    || row.agent_id !== binding.agentId || row.operation_id !== binding.operationId || row.operation_version !== binding.operationVersion
    || row.request_hash !== binding.requestHash || row.input_hash !== binding.inputHash) throw new PgActionOutcomeUnknown()
  const parsed = parseCompatPgActionResult(row.result_json)
  if (!parsed) throw new PgActionOutcomeUnknown()
  return parsed
}
/** Pure SELECT. Current ownership comes from the private binding and active canonical account. */
export async function getPgActionReceipt(binding: SystemActionReceiptBinding, runner: QueryRunner = getPool() as unknown as QueryRunner): Promise<SystemActionResult | null> {
  if (!validBinding(binding)) return null
  const active = await query("SELECT 1 FROM users WHERE id=$1::bigint AND status='active' AND deleted_at IS NULL", [binding.userId], runner)
  if (active.rows.length !== 1) throw new SystemOperationRejected('FORBIDDEN')
  return lookup(binding, runner)
}
/** work must contain PG effects only and use this runner for every business write. */
export async function withPgActionReceipt(actor: SystemActor, execution: SystemActionExecution,
  work: (runner: QueryRunner) => Promise<SystemActionResult>, pool: Pick<Pool, 'connect'> = getPool()): Promise<SystemActionResult> {
  if (!validBinding(execution) || actor.userId !== execution.userId || actor.sessionId !== execution.sessionId || actor.agentId !== execution.agentId)
    throw new SystemOperationRejected('UNAVAILABLE')
  let client: PoolClient
  try { client = await pool.connect() } catch { throw new SystemOperationRejected('UNAVAILABLE') }
  const runner = client as unknown as QueryRunner
  let commitStarted = false
  let discard = false
  try {
    await client.query('BEGIN')
    await client.query("SET LOCAL lock_timeout = '5s'")
    await client.query("SET LOCAL statement_timeout = '15s'")
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('oc-system-action:' || $1::text,6100327))", [execution.id])
    const active = await query<{ role: string }>("SELECT role FROM users WHERE id=$1::bigint AND status='active' AND deleted_at IS NULL FOR SHARE", [actor.userId], runner)
    if (active.rows.length !== 1 || active.rows[0]?.role !== actor.role) throw new SystemOperationRejected('FORBIDDEN')
    let result = await lookup(execution, runner)
    if (!result) {
      const encoded = encodeBoundedPgReceiptResult(await work(runner))
      result = encoded.result
      await client.query(`INSERT INTO system_action_receipts
        (action_id,user_id,session_id,agent_id,operation_id,operation_version,request_hash,input_hash,actor_role,result_json)
        VALUES ($1::uuid,$2::bigint,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
      [execution.id, execution.userId, execution.sessionId, execution.agentId, execution.operationId, execution.operationVersion,
        execution.requestHash, execution.inputHash, actor.role, encoded.json])
    }
    commitStarted = true
    await client.query('COMMIT')
    return result
  } catch (error) {
    let rolledBack = false
    try { await client.query('ROLLBACK'); rolledBack = true } catch { discard = true }
    if (commitStarted || error instanceof PgActionOutcomeUnknown || !rolledBack) {
      discard = true
      throw new PgActionOutcomeUnknown()
    }
    if (error instanceof SystemOperationRejected) throw error
    throw new SystemOperationRejected('UNAVAILABLE')
  } finally { client.release(discard) }
}

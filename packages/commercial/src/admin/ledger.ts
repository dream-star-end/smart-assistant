/** 只读查询。默认先在 credit_ledger 按数值 id 分页，再按业务主键补证据。
 * 不能用 usage.ledger_id 对账：同一次请求可从多个账户分摊，那里只存主流水。 */
import { query } from '../db/queries.js'
import { LEDGER_BUCKETS, LEDGER_REASONS, type LedgerReason } from '../types/ledgerReasons.js'
import { csvEscapeCell } from './csvHelper.js'
import {
  CHAT_SOURCE_SQL,
  LEDGER_FILTERS,
  SPEND_REASONS,
  ledgerSourceLabel,
} from './ledgerSources.js'

export { LEDGER_REASONS, type LedgerReason }

export const LEDGER_DEFAULT_LIMIT = 50
export const LEDGER_MAX_LIMIT = 500
export const LEDGER_CSV_MAX_ROWS = 50000

export interface LedgerRowView {
  id: string
  user_id: string
  delta: string
  balance_after: string
  reason: string
  /** 0304 OCV5-392: 'auto_dream' = memory consolidation; ledger column, else the linked usage row's. */
  workload: string | null
  channel: 'web' | 'wechat' | 'api' | null
  bucket: string
  org_id: string | null
  model: string | null
  ref_type: string | null
  ref_id: string | null
  memo: string | null
  created_at: Date
}

export interface ListLedgerInput {
  userId?: string | number | bigint
  reason?: LedgerReason
  scope?: string
  source?: string
  bucket?: string
  refId?: string
  refType?: string
  /** ISO timestamptz 字符串。Date.parse 不可解析时抛 invalid_from。 */
  from?: string
  to?: string
  before?: string
  limit?: number
}

const DETAIL_KEYS = [
  'operation',
  'mode',
  'provider',
  'request_id',
  'session_id',
  'dispatch_id',
  'agent_id',
  'delegate_agent_id',
  'job_id',
  'project_id',
  'api_key_id',
  'board_project_id',
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'duration_sec',
  'image_count',
  'characters',
  'flow_credits',
] as const
type Evidence = Record<(typeof DETAIL_KEYS)[number], string | null>
type LedgerRecord = LedgerRowView & Evidence & { source: string }
export type AdminLedgerRow = LedgerRecord & {
  source_label: string
  channel_label: string | null
  is_spend: boolean
}
export interface ListLedgerResult {
  rows: AdminLedgerRow[]
  next_before: string | null
}

function validId(id: string): boolean {
  return /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n
}

function ledgerPage(input: ListLedgerInput, limit: number) {
  const where: string[] = []
  const params: unknown[] = []
  const bind = (value: unknown) => `$${params.push(value)}`
  if (input.userId !== undefined) {
    const id = String(input.userId)
    if (!validId(id)) throw new RangeError('invalid_user_id')
    where.push(`cl.user_id = ${bind(id)}::bigint`)
  }
  if (input.reason !== undefined) {
    if (!LEDGER_REASONS.includes(input.reason)) throw new RangeError('invalid_reason')
    where.push(`cl.reason = ${bind(input.reason)}`)
  }
  if (input.scope !== undefined) {
    if (input.scope !== 'spend') throw new RangeError('invalid_scope')
    where.push(`cl.delta < 0 AND cl.reason = ANY(${bind(SPEND_REASONS)}::text[])`)
  }
  if (input.bucket !== undefined) {
    if (!LEDGER_BUCKETS.some((b) => b === input.bucket)) throw new RangeError('invalid_bucket')
    where.push(`cl.bucket = ${bind(input.bucket)}`)
  }
  if (input.refId !== undefined) {
    if (!input.refId || input.refId.length > 512 || input.refId.includes('\0'))
      throw new RangeError('invalid_ref_id')
    where.push(`cl.ref_id = ${bind(input.refId)}`)
  }
  if (input.refType !== undefined) {
    if (!input.refId || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(input.refType))
      throw new RangeError('invalid_ref_type')
    where.push(`cl.ref_type = ${bind(input.refType)}`)
  }
  if (input.from !== undefined) {
    if (!Number.isFinite(Date.parse(input.from))) throw new RangeError('invalid_from')
    where.push(`cl.created_at >= ${bind(input.from)}::timestamptz`)
  }
  if (input.to !== undefined) {
    if (!Number.isFinite(Date.parse(input.to))) throw new RangeError('invalid_to')
    where.push(`cl.created_at <= ${bind(input.to)}::timestamptz`)
  }
  if (input.before !== undefined) {
    if (!validId(input.before)) throw new RangeError('invalid_before')
    where.push(`cl.id < ${bind(input.before)}::bigint`)
  }
  // 细分模型来源时，必须在 LIMIT 之前判定；否则一页没有匹配项就会漏掉历史记录。
  let sourceJoin = ''
  if (input.source !== undefined) {
    if (!LEDGER_FILTERS.sources.some((s) => s.value === input.source))
      throw new RangeError('invalid_source')
    sourceJoin = USAGE_JOINS
    where.push("cl.reason = 'chat'", `(${CHAT_SOURCE_SQL}) = ${bind(input.source)}`)
  }
  const sql = `SELECT cl.id, cl.user_id, cl.delta, cl.balance_after, cl.reason, cl.bucket,
                      cl.org_id, cl.workload, cl.ref_type, cl.ref_id, cl.memo, cl.created_at
                 FROM credit_ledger cl ${sourceJoin}
                 ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                ORDER BY cl.id DESC LIMIT ${bind(limit)}`
  return { sql, params }
}

// ref_id 是开放文本，脏值和越界值不得令整页查询失败。关联时同时限定用户，绝不返回原始 ctx、提示词或密钥。
const NUMERIC_REF = `CASE WHEN cl.ref_id ~ '^[1-9][0-9]{0,18}$'
  AND (length(cl.ref_id) < 19 OR cl.ref_id <= '9223372036854775807') THEN cl.ref_id::bigint END`
const USAGE_JOIN = `LEFT JOIN usage_records ur
  ON cl.ref_type = 'usage_record' AND ur.user_id = cl.user_id AND ur.id = ${NUMERIC_REF}`
const USAGE_JOINS = `${USAGE_JOIN}
  LEFT JOIN request_finalize_journal rfj ON rfj.request_id = ur.request_id AND rfj.user_id = ur.user_id
  LEFT JOIN turn_dispatches td ON td.dispatch_id = ur.dispatch_id AND td.user_id = ur.user_id
  LEFT JOIN plugin_automation_runs pa ON pa.billing_request_id = ur.request_id AND pa.user_id = ur.user_id`
const BASIC_FIELDS = `cl.id::text, cl.user_id::text, cl.delta::text, cl.balance_after::text,
   cl.reason, cl.bucket, cl.org_id::text, COALESCE(cl.workload, ur.workload) AS workload,
   cl.ref_type, cl.ref_id, cl.memo, cl.created_at`

function pageLimit(limit?: number) {
  return limit && Number.isInteger(limit) && limit > 0
    ? Math.min(limit, LEDGER_MAX_LIMIT)
    : LEDGER_DEFAULT_LIMIT
}

// 个人用量页不需要管理员的业务明细，避免把媒体联查的开销和字段带入个人响应。
export async function listUserLedger(input: Pick<ListLedgerInput, 'userId' | 'before' | 'limit'>) {
  const limit = pageLimit(input.limit)
  const { sql, params } = ledgerPage(input, limit)
  const { rows } = await query<Omit<LedgerRowView, 'channel' | 'model'>>(
    `SELECT ${BASIC_FIELDS} FROM (${sql}) cl ${USAGE_JOIN} ORDER BY cl.id DESC`,
    params,
  )
  return { rows, next_before: rows.length === limit ? rows[rows.length - 1].id : null }
}

async function readAdminLedger(input: ListLedgerInput, limit: number): Promise<AdminLedgerRow[]> {
  const { sql, params } = ledgerPage(input, limit)
  const { rows } = await query<LedgerRecord>(
    `SELECT ${BASIC_FIELDS}, ${CHAT_SOURCE_SQL} AS source,
       CASE WHEN ur.api_key_id IS NOT NULL THEN 'api'
            WHEN ur.session_id ~ '^wsess-[0-9a-f]{16}$' OR rfj.ctx->>'source' LIKE 'wechat%' THEN 'wechat'
            WHEN COALESCE(td.session_id, ur.parent_session_id, ur.session_id) ~ '^web' THEN 'web'
       END AS channel,
       COALESCE(ur.model, img.model, mm.model, f.model, NULLIF(st.model,'')) AS model,
       COALESCE(img.operation, mm.operation, f.kind, m.kind, st.op) AS operation,
       COALESCE(ur.mode, f.mode, mm.units->>'mode') AS mode, st.provider,
       COALESCE(ur.request_id, img.request_id, mm.request_id) AS request_id,
       COALESCE(td.session_id, CASE WHEN ur.mode = 'delegate' THEN ur.parent_session_id END,
                ur.session_id, f.session_key) AS session_id,
       ur.dispatch_id::text, COALESCE(td.agent_id, rfj.ctx->>'agentId') AS agent_id,
       ur.delegate_agent_id, ur.api_key_id::text, ur.board_project_id::text,
       COALESCE(img.job_id, mm.upstream_task_id, f.id, m.id, pa.id::text) AS job_id,
       st.project_id::text, ur.input_tokens::text, ur.output_tokens::text,
       ur.cache_read_tokens::text, ur.cache_write_tokens::text,
       COALESCE(img.image_count::text, mm.units->>'image_count') AS image_count,
       COALESCE(f.duration_sec::text, mm.units->>'duration_seconds') AS duration_sec,
       mm.units->>'characters' AS characters, f.flow_credits::text
     FROM (${sql}) cl
     ${USAGE_JOINS}
     LEFT JOIN image_generation_usage_records img
       ON cl.ref_type = 'image_generation' AND img.user_id = cl.user_id AND img.id = ${NUMERIC_REF}
     LEFT JOIN minimax_media_usage_records mm
       ON cl.ref_type = 'minimax_media_usage_record' AND mm.user_id = cl.user_id AND mm.id = ${NUMERIC_REF}
     LEFT JOIN flow_media_jobs f
       ON cl.ref_type = 'flow_media_job' AND f.user_id = cl.user_id::text AND f.id = cl.ref_id
     LEFT JOIN muse_media_jobs m
       ON cl.ref_type = 'muse_media_job' AND m.user_id = cl.user_id AND m.id = cl.ref_id
     LEFT JOIN (studio_takes st JOIN studio_projects sp ON sp.id = st.project_id)
       ON cl.ref_type = 'studio_creative' AND sp.user_id = cl.user_id
      AND st.id = CASE WHEN cl.ref_id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN cl.ref_id::uuid END
     ORDER BY cl.id DESC`,
    params,
  )
  return rows.map((r) => ({
    ...r,
    source_label: ledgerSourceLabel(r),
    channel_label: r.channel ? { web: '网页', wechat: '微信', api: '外接 API' }[r.channel] : null,
    is_spend: r.delta.startsWith('-') && SPEND_REASONS.some((reason) => reason === r.reason),
  }))
}

export async function listLedger(input: ListLedgerInput = {}): Promise<ListLedgerResult> {
  const limit = pageLimit(input.limit)
  const rows = await readAdminLedger(input, limit)
  return { rows, next_before: rows.length === limit ? rows[rows.length - 1].id : null }
}

const CSV_FIELDS = [
  'id',
  'user_id',
  'delta',
  'balance_after',
  'reason',
  'channel',
  'model',
  'ref_type',
  'ref_id',
  'memo',
  'created_at',
  'source_label',
  'source',
  'is_spend',
  'bucket',
  'org_id',
  'channel_label',
  'workload',
  ...DETAIL_KEYS,
] as const satisfies readonly (keyof AdminLedgerRow)[]

export type BuildLedgerCsvInput = Omit<ListLedgerInput, 'before' | 'limit'>
export interface BuildLedgerCsvResult {
  csv: string
  rowCount: number
}

export async function buildLedgerCsv(
  input: BuildLedgerCsvInput = {},
): Promise<BuildLedgerCsvResult> {
  const rows = await readAdminLedger(input, LEDGER_CSV_MAX_ROWS)
  const header = CSV_FIELDS.map((k) =>
    k === 'delta' || k === 'balance_after' ? `${k}_credits` : k,
  )
  const lines = [header.join(',')]
  for (const row of rows) {
    lines.push(
      CSV_FIELDS.map((key) => {
        const v = row[key]
        return csvEscapeCell(v instanceof Date ? v.toISOString() : v)
      }).join(','),
    )
  }
  return { csv: `${lines.join('\r\n')}\r\n`, rowCount: rows.length }
}

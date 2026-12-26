import { ledgerRowView } from '../../../lib/billingLabels'
import type { UsageLedgerRow } from '../../../lib/types'
import { formatCredits } from '../../../lib/utils'

export type LedgerRow = UsageLedgerRow & {
  user_id: string
  is_spend?: boolean
} & Partial<
    Record<
      | 'bucket'
      | 'org_id'
      | 'source_label'
      | 'channel'
      | 'channel_label'
      | 'model'
      | 'operation'
      | 'provider'
      | 'mode'
      | 'request_id'
      | 'session_id'
      | 'dispatch_id'
      | 'delegate_agent_id'
      | 'job_id'
      | 'project_id'
      | 'api_key_id'
      | 'flow_credits'
      | 'input_tokens'
      | 'output_tokens'
      | 'cache_read_tokens'
      | 'cache_write_tokens'
      | 'agent_id'
      | 'board_project_id'
      | 'duration_sec'
      | 'image_count'
      | 'characters',
      string | null
    >
  >

type Option = { value: string; label: string }
export type LedgerFilters = { reasons: (Option & { spend: boolean })[]; sources: Option[] }
export type LedgerResp = { rows: LedgerRow[]; next_before: string | null; filters?: LedgerFilters }

export const BUCKETS: Record<string, string> = {
  wallet: '个人钱包',
  period: '个人套餐',
  org_wallet: '组织钱包',
  org_period: '组织套餐',
}
const MODES: Record<string, string> = {
  t2i: '文生图',
  i2i: '图生图',
  t2v: '文生视频',
  i2v: '图生视频',
  r2v: '参考图生视频',
  layers: '图片分层',
  svg: '矢量图',
}

export function signedCredits(delta: string) {
  return (delta.startsWith('-') || delta === '0' ? '' : '+') + formatCredits(delta)
}

export function bucketLabel(row: LedgerRow) {
  return row.bucket ? (BUCKETS[row.bucket] ?? row.bucket) : '账户未记录'
}

export function sourceLabel(row: LedgerRow) {
  if (row.source_label) return row.source_label
  // 兼容旧响应。退款也可能引用记忆整理的原请求，收入不能显示成消费。
  const view = ledgerRowView({ ...row, workload: row.reason === 'chat' ? row.workload : null })
  return view.raw ? `未识别来源 · ${view.raw}` : view.label
}

export function note(row: LedgerRow) {
  const memo = ledgerRowView(row).memo
  if (!memo || (row.is_spend && /^cost=\d+$/.test(memo))) return ''
  if (row.operation && /^(?:(?:muse|flow) (?:image|video) |studio creative )/.test(memo)) return ''
  return memo
}

export function usageSummary(row: LedgerRow) {
  const parts = [
    row.input_tokens != null && `输入 ${formatCredits(row.input_tokens)}`,
    row.output_tokens != null && `输出 ${formatCredits(row.output_tokens)} Token`,
    row.mode && MODES[row.mode],
    row.duration_sec != null && `${row.duration_sec} 秒`,
    row.image_count != null && `${row.image_count} 张`,
    row.characters != null && `${formatCredits(row.characters)} 字符`,
  ]
  return parts.filter(Boolean).join(' · ')
}

export function summarize(rows: LedgerRow[]) {
  let incoming = 0n
  let outgoing = 0n
  let spent = 0n
  const sources = new Map<string, bigint>()
  for (const row of rows) {
    const delta = BigInt(row.delta)
    if (delta >= 0n) incoming += delta
    else {
      outgoing -= delta
      if (!row.is_spend) continue
      spent -= delta
      const key = sourceLabel(row)
      sources.set(key, (sources.get(key) ?? 0n) - delta)
    }
  }
  const entries = Array.from(sources).sort(([, a], [, b]) => (a > b ? -1 : a < b ? 1 : 0))
  return { incoming, outgoing, net: incoming - outgoing, spent, entries }
}

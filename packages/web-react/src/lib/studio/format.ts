// OCV5-593 display helpers (credits, durations, time codes, relative time).

import type { ProviderModelPricing } from './types'

const nf = new Intl.NumberFormat('zh-CN')

export function formatCredits(value: string | number | bigint): string {
  const n = typeof value === 'string' ? Number(value) : Number(value)
  return Number.isFinite(n) ? nf.format(n) : String(value)
}

export function formatModelPricing(
  pricing?: ProviderModelPricing,
  kind: 'image' | 'video' = 'image',
): string {
  if (!pricing) return '未提供单价'
  switch (pricing.mode) {
    case 'fixed':
      return `${formatCredits(pricing.credits)} 积分/${kind === 'video' ? '条' : '张'}`
    case 'per_second':
      return `${formatCredits(pricing.creditsPerSec)} 积分/秒`
    case 'quote':
      return `约 ≤${formatCredits(pricing.maxCredits)} 积分/条`
  }
}

/** 37 → "0:37", 75 → "1:15" */
export function formatDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** 2.4 → "00:02.4" */
export function formatTimecode(sec: number): string {
  const s = Math.max(0, sec)
  const m = Math.floor(s / 60)
  return `${String(m).padStart(2, '0')}:${(s - m * 60).toFixed(1).padStart(4, '0')}`
}

export function formatAgo(iso: string, now = Date.now()): string {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return ''
  const sec = Math.max(0, Math.round((now - t) / 1000))
  if (sec < 60) return '刚刚'
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`
  if (sec < 86_400) return `${Math.floor(sec / 3600)} 小时前`
  const days = Math.floor(sec / 86_400)
  return days === 1 ? '昨天' : `${days} 天前`
}

/** Budget share used, 0–100, for the credit pill and budget bars. */
export function budgetPercent(spent: string, reserved: string, budget: string): number {
  const b = Number(budget)
  if (!Number.isFinite(b) || b <= 0) return 0
  return Math.min(100, Math.max(0, ((Number(spent) + Number(reserved)) / b) * 100))
}

export function workflowResultUncertain(error?: string | null): boolean {
  return /^(FLOW_(POOL|STUDIO_BROWSER)_UNCERTAIN|FLOW_CLI_EXIT_23):/.test(error ?? '')
}

/** Current nodes carry provider advice. Also translate the terse legacy
 * preflight and cancellation messages without dumping provider diagnostics. */
export function workflowFailureText(error?: string | null): string {
  if (!error) return '节点运行失败，请检查模型通道或上游输入。'
  if (error.startsWith('上游节点失败导致取消')) return '上游步骤未完成，请先处理失败的节点。'
  if (workflowResultUncertain(error)) {
    return '生成结果待核实，请先查看作品和积分记录，不要重复提交。'
  }
  if (error.startsWith('FLOW_POOL_PREFLIGHT:')) return 'Flow 未能核对模型、画幅或点数，未提交生成。请稍后重试或切换模型。'
  return error.replace(/^[A-Z0-9_]+:\s*(?=[\u4e00-\u9fff])/, '')
}

// OCV5-593 display helpers (credits, durations, time codes, relative time).

import { userFacingError } from '../userErrorView'
import type { ProviderModelPricing } from './types'
import type { WorkflowNode } from './workflowTypes'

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
    case 'per_second': {
      const base = `${formatCredits(pricing.creditsPerSec)} 积分/秒`
      const extra = pricing.additionalRate
      return extra
        ? `前 ${extra.afterSec} 秒 ${base}，之后 ${formatCredits(extra.creditsPerSec)} 积分/秒`
        : base
    }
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

/** Older retries can retain progress from a previous attempt while waiting for a slot. */
export function workflowNodePercent(node: Pick<WorkflowNode, 'status' | 'stale' | 'progress'>): number {
  if (node.status === 'succeeded' && !node.stale) return 100
  if (node.status !== 'running') return 0
  return Math.max(0, Math.min(100, Math.round(node.progress)))
}

export function workflowResultUncertain(error?: string | null): boolean {
  return /^(SOUND_UNCERTAIN|FLOW_(POOL|STUDIO_BROWSER)_UNCERTAIN|FLOW_CLI_EXIT_23):/.test(error ?? '')
}

/** Current nodes carry provider advice. Also translate the terse legacy
 * preflight and cancellation messages without dumping provider diagnostics. */
export function workflowFailureText(error?: string | null): string {
  const fallback = '节点运行失败，请检查模型通道或上游输入。'
  if (!error) return fallback
  if (error.startsWith('上游节点失败导致取消')) return '上游步骤未完成，请先处理失败的节点。'
  if (workflowResultUncertain(error)) {
    return '生成结果待核实，请先查看作品和积分记录，不要重复提交。'
  }
  switch (error.split(':', 1)[0]) {
    case 'FLOW_POOL_QUOTE_UNREADABLE':
      return '未能读取 Flow 本次生成所需的点数，未提交生成。请稍后重试。'
    case 'FLOW_POOL_QUOTE_OVER_CAP':
      return 'Flow 报价超过本次点数上限，未提交生成。请联系管理员核对报价。'
    case 'FLOW_POOL_QUOTE_CHANGED':
      return 'Flow 报价在提交前发生变化，未提交生成。请核对点数后再试。'
    case 'FLOW_POOL_CHECK_ASPECT':
      return 'Flow 未能核对画幅，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'
    case 'FLOW_POOL_CHECK_DURATION':
      return 'Flow 未能核对时长，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'
    case 'FLOW_POOL_CHECK_MODEL':
      return 'Flow 未能核对模型，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'
    case 'FLOW_POOL_CHECK_MODE':
      return 'Flow 未能核对生成模式，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'
    case 'FLOW_POOL_CHECK_QUANTITY':
      return 'Flow 未能核对生成数量，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'
    case 'FLOW_POOL_CHECK_PICKER':
      return 'Flow 未能核对素材选择，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'
    case 'FLOW_POOL_CHECK_ATTACH':
      return 'Flow 未能核对素材上传，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'
    case 'FLOW_POOL_CHECK_FRAME_BINDING':
      return 'Flow 未能核对首尾帧绑定，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'
    case 'FLOW_POOL_CHECK_PROMPT':
      return 'Flow 未能核对提示词填入，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'
    case 'FLOW_POOL_CHECK_SETTINGS':
      return 'Flow 未能核对生成设置，未提交生成，未扣费。请核对该项设置或联系管理员检查编辑器。'
    case 'FLOW_POOL_PREFLIGHT':
      return 'Flow 提交前检查未通过，未提交生成。请核对模型、时长、画幅和点数；如有素材，也请检查上传和首尾帧绑定。'
    case 'FLOW_POOL_BUSY':
      return 'Flow 服务窗口被占用或有未处理的草稿。请联系管理员核查，窗口恢复后再重试。'
    case 'FLOW_POOL_RESUME_TIMEOUT':
      return 'Flow 浏览器启动或恢复超时，未提交生成，请稍后重试。'
    case 'FLOW_POOL_UNAVAILABLE':
      return 'Flow 暂无可用通道。请稍后重试，若仍不可用请联系管理员。'
    case 'FLOW_POOL_LOGIN':
      return 'Flow 服务账号需要管理员验证，你无需登录 Google。'
    case 'IMAGE_REQUEST_IN_PROGRESS':
      return '已有图片请求正在处理。请先查看结果，避免重复提交。'
    case 'IMAGE_CONCURRENCY_LIMIT':
      return '生图任务已达并发上限，请等待其他图片完成后再试。'
  }
  // 服务建议有时以品牌名开头（如 Google Flow），去掉码后再判断整句话是否可展示。
  return userFacingError(error.replace(/^[A-Z0-9_]+:\s*/, ''), fallback)
}

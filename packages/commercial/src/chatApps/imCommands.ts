/** Shared IM syntax and push text only. No access to users, codes, or decision execution. */
import {
  PENDING_DECISION_SOURCE_LABELS,
  type PendingDecisionItem,
  type PendingDecisionRiskLevel,
} from '@openclaude/protocol'

export type ParsedImRemoteCommand =
  | { kind: 'pending' }
  | { kind: 'approve'; code: string; note?: string }
  | { kind: 'deny'; code: string; reason?: string }
  | { kind: 'sessions' }
  | { kind: 'switch'; target: string }

export function parseImRemoteCommand(rawText: string): ParsedImRemoteCommand | null {
  const text = rawText.trim()
  if (!text.startsWith('/')) return null

  if (/^\/pending$/i.test(text)) {
    return { kind: 'pending' }
  }
  const approveMatch = /^\/approve(?:\s+(\S+)(?:\s+([\s\S]+))?)?$/i.exec(text)
  if (approveMatch) {
    return {
      kind: 'approve',
      code: (approveMatch[1] ?? '').trim(),
      ...(approveMatch[2]?.trim() ? { note: approveMatch[2].trim() } : {}),
    }
  }
  const denyMatch = /^\/deny(?:\s+(\S+)(?:\s+([\s\S]+))?)?$/i.exec(text)
  if (denyMatch) {
    return {
      kind: 'deny',
      code: (denyMatch[1] ?? '').trim(),
      ...(denyMatch[2]?.trim() ? { reason: denyMatch[2].trim() } : {}),
    }
  }
  if (/^\/sessions$/i.test(text)) {
    return { kind: 'sessions' }
  }
  const switchMatch = /^\/switch(?:\s+(\S+))?$/i.exec(text)
  if (switchMatch) {
    return { kind: 'switch', target: (switchMatch[1] ?? '').trim() }
  }
  return null
}

export function riskBadge(level: PendingDecisionRiskLevel): string {
  switch (level) {
    case 'critical':
      return '[极高风险]'
    case 'high':
      return '[高风险]'
    case 'medium':
      return '[中风险]'
    default:
      return '[常规]'
  }
}

export function formatExpiryRemaining(expiresAt: string | null, nowMs: number): string {
  if (!expiresAt) return '无固定超时'
  const diffMs = new Date(expiresAt).getTime() - nowMs
  if (!Number.isFinite(diffMs) || diffMs <= 0) return '即将过期'
  const mins = Math.max(1, Math.ceil(diffMs / 60_000))
  return `约 ${mins} 分钟内有效`
}

export function formatPendingDecisionPush(
  item: PendingDecisionItem,
  shortCode: string,
  opts?: { channelName?: string; nowMs?: number },
): string {
  const nowMs = opts?.nowMs ?? Date.now()
  const sourceLabel = PENDING_DECISION_SOURCE_LABELS[item.source]
  const expiry = formatExpiryRemaining(item.expiresAt, nowMs)
  return [
    `【待拍板】${riskBadge(item.riskLevel)} ${sourceLabel}`,
    `事项：${item.title}`,
    `摘要：${item.summary.slice(0, 220)}`,
    `确认短码：${shortCode}（${expiry}）`,
    `快捷操作：回复 /approve ${shortCode} 批准，或 /deny ${shortCode} 理由 拒绝`,
  ].join('\n')
}

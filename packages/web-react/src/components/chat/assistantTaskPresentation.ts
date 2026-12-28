import type { AssistantInflightItem } from '@openclaude/protocol/browser'
import { userFacingError } from '../../lib/userErrorView'
import { looksLikeRawShellNoise } from '../tool/shellSummary'

// Display only: never change a task's actual goal, navigation target or artifact path.
const workspace = /(?:[A-Za-z]:[\\/]|~?\/(?:[\w.-]+\/)+|\.{1,2}\/)[^\s，。；：、（）()【】"'\x60]*/g
const directive = /^(?:work\s+only\b|you are working in\b|(?:working directory|worktree|cwd|工作目录|工作路径|工作区路径)\s*[:：]|仅在\s*[/~])/i
const command = /^(?:[>$]\s+|#!|(?:env|export|lease|host|ssh|cd|pwd|ls|cat|grep|rg|sed|awk|echo|curl|chmod|bash|sh|zsh|oc_bash|python[23]?|node|npm|npx|pnpm|git|docker)(?:\s+[-./~"'\x60\w]|$)|(?:[A-Z_]+)=|(?:[A-Z]+_)+[A-Z_]+$|\S+\.(?:sh|py|mjs|cjs)(?:\s|$)|(?:import |from \S+ import |const \w+ = |print\())/
const generic = /^(?:后台任务|助理任务|任务|正在处理|进行中|处理中|已完成|执行失败|已取消|已失败|已停止|排队中|排队等待中|待确认|等待你的确认|running|queued|completed)[.…]*$/i

function displayLines(value: string, compact: boolean): string[] {
  let fenced = false
  const lines: string[] = []
  for (const line of value.split(/\r?\n/)) {
    if (/^\s*(?:\x60{3}|~~~)/.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    // A worktree restriction often precedes the actual goal on the same line.
    const parts = directive.test(line.trim()) ? line.split(/[；;。]|\.\s+|(?=(?:目标|任务|Goal|Task)[:：])/i) : [line]
    for (const part of parts) {
      const raw = part.trim()
      const text = raw.replace(/^(?:#{1,6}\s+|[-*]\s+|\*\*|\[委派任务\]\s*)/, '')
        .replace(/^(?:目标|任务|标题|goal|task|title)\s*[:：]\s*/i, '')
      if (!text || directive.test(text) || looksLikeRawShellNoise(text) || command.test(text) || /&&|<<['"]?\w+/.test(text)) continue
      // Keep meaningful details (including risk targets, URLs and amounts) verbatim.
      if (!compact) {
        lines.push(raw)
        continue
      }
      const copy = text.replace(/(?:work\s+only\b|工作(?:目录|路径)\s*[:：]).*$/i, '')
        .replace(workspace, ' ').replace(/([\u3400-\u9fff])\s+的(?=[\u3400-\u9fff])/g, '$1').replace(/[\x60*]/g, '').replace(/\s+/g, ' ').trim()
        .replace(/^[，。；：,;:·\s-]+|[，；：,;:·\s-]+$/g, '')
      if (/[\p{L}\p{N}]/u.test(copy)) return [copy]
    }
  }
  return lines
}

export function cleanDetailText(value?: string): string {
  return value ? displayLines(value, false).join('\n') : ''
}

export function preview(value?: string): string {
  return value ? displayLines(value, true)[0] ?? '' : ''
}

export function taskResultText(item: AssistantInflightItem, text: string | undefined): string | undefined {
  return item.state === 'failed' || item.state === 'cancelled' ? userFacingError(text, '') : text
}

export function taskProgress(item: AssistantInflightItem): string {
  const phase = preview(item.phase)
  const hint = preview(item.liveHint)
  return phase && !generic.test(phase) ? phase : hint || phase
}

export function taskTitle(item: AssistantInflightItem): string {
  const title = preview(item.title)
  if (title && !generic.test(title)) return title
  const candidates = item.state === 'needs_user'
    ? [item.needsUserReason, item.phase, item.liveHint]
    : isRunningTask(item)
      ? [item.liveHint, item.phase]
      : [item.artifacts?.[0]?.name, ...[item.resultSummary, item.liveHint, item.phase].map(text => taskResultText(item, text))]
  for (const value of candidates) {
    const copy = preview(value)
    if (copy && !generic.test(copy)) return copy
  }
  return item.reviewReport ? '复查回报' : '后台任务'
}

export function formatElapsed(startedAt: number, endAt: number): string {
  if (!Number.isFinite(startedAt) || startedAt <= 0 || !Number.isFinite(endAt)) return ''
  const totalSeconds = Math.max(0, Math.floor((endAt - startedAt) / 1000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const totalMinutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (totalMinutes < 60) return `${totalMinutes}m ${String(seconds).padStart(2, '0')}s`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return `${hours}h ${String(minutes).padStart(2, '0')}m`
}

export const isRunningTask = (item: AssistantInflightItem) =>
  item.state === 'running' || item.state === 'queued'

export const isTerminalTask = (item: AssistantInflightItem) =>
  item.state === 'completed' || item.state === 'failed' || item.state === 'cancelled'

export function isUnreadTerminal(item: AssistantInflightItem, unreadCompletedCount: number): boolean {
  if (!isTerminalTask(item)) return false
  if (typeof item.unread === 'boolean') return item.unread
  return unreadCompletedCount > 0
}

export function taskPriority(item: AssistantInflightItem, unreadCompletedCount: number): number {
  if (item.state === 'needs_user') return 0
  if (isRunningTask(item)) return 1
  if (isUnreadTerminal(item, unreadCompletedCount)) return 2
  return 3
}

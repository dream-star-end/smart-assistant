/** One callback artifact policy for snapshot persistence and presentation. */
import { join } from 'node:path'
import { createLimitRegistry } from '@openclaude/kernel'
import { delegateNotifyId, type JobTerminal } from '@openclaude/protocol'
import { paths } from '@openclaude/storage'
import { isJobTerminalFailure } from './contracts/callbackPolicy.js'
import { offloadPayloadIfOversized } from './payloadOffloadGate.js'

const limits = createLimitRegistry()
limits.register({
  id: 'gateway.delegate_callback.inline_result_chars',
  domain: 'gateway.delegate_callback',
  tier: 'L1_protocol',
  unit: 'chars',
  rationale: 'Bound the callback summary while retaining the full result as a session artifact.',
  onHit: 'truncate_with_ref',
  owner: 'gateway',
  value: 4_000,
})
export const RESULT_REF_MAX = limits.resolve('gateway.delegate_callback.inline_result_chars')

export function boundCallbackResult(
  job: { jobId: string; agentId?: string },
  sessionKey: string | undefined,
  content: string,
) {
  return offloadPayloadIfOversized({
    workspaceDir: join(paths.home, 'workspace', 'delegate-artifacts'),
    sessionKey,
    sessionId: job.jobId,
    category: 'delegate-callback',
    label: job.agentId || job.jobId,
    content,
    inlineMaxChars: RESULT_REF_MAX,
  })
}

function extractArtifactPath(text: string | undefined): string | undefined {
  if (!text) return undefined
  const m = /Full content offloaded to: `([^`]+)`/.exec(text)
  return m?.[1]
}

export function formatJobTerminalMarkdown(event: JobTerminal): string {
  const notifyId = delegateNotifyId(event.jobId, event.callbackEpoch)
  const failed = isJobTerminalFailure(event)
  const heading =
    event.state === 'cancelled'
      ? '🔄 子任务已取消'
      : event.state === 'killed_by_cutover'
        ? '🔄 子任务被切流中止'
        : failed
          ? '🔄 子任务失败'
          : '🔄 子任务已完成'
  // OCV5-840: never duplicate resultRef inside the metadata JSON block.
  // Keep metadata + artifactPath in <delegate-terminal>, and render the bounded
  // summary body once below.
  let bodyText = event.resultRef?.trim() ?? ''
  let artifactPath = extractArtifactPath(bodyText)
  if (bodyText.length > RESULT_REF_MAX) {
    const gated = boundCallbackResult(event, event.parentSessionKey || event.sessionKey, bodyText)
    bodyText = gated.text
    artifactPath = gated.artifactPath ?? artifactPath
  }
  const payload = {
    jobId: event.jobId,
    state: event.state,
    notifyId,
    failureClass: event.failureClass,
    sessionKey: event.sessionKey,
    parentEngine: event.parentEngine,
    ...(artifactPath ? { artifactPath } : {}),
  }
  const lines = [
    heading,
    '',
    `<delegate-terminal jobId=${event.jobId} notifyId=${notifyId}>`,
    JSON.stringify(payload),
    '</delegate-terminal>',
  ]
  if (event.goal?.trim()) {
    lines.push('', `任务：${event.goal.trim()}`)
  }
  if (bodyText) {
    lines.push('', failed ? '错误：' : '结论：', bodyText)
  }
  lines.push('', '请综合这条结论继续回复用户。这是系统刚注入的完成回调，不要假装你早就看过。')
  return lines.join('\n')
}

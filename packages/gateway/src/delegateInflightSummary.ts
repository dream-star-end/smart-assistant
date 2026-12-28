import type { InflightDelegateSurface } from '@openclaude/protocol'

export function clampText(value: string | undefined, max: number): string {
  if (!value) return ''
  return value.length <= max ? value : value.slice(0, max)
}

export function summarizeInflightView(view: InflightDelegateSurface): InflightDelegateSurface {
  const folded = view.foldedGroup
  const summary: InflightDelegateSurface = {
    jobId: view.jobId,
    runId: view.runId,
    agentId: view.agentId,
    goal: view.goal,
    state: view.state,
    liveHint: view.liveHint,
    updatedAt: view.updatedAt,
    parentSessionKey: view.parentSessionKey,
    truncated: true,
  }
  if (view.nested) summary.nested = true
  if (view.ownerRunId) summary.ownerRunId = view.ownerRunId
  if (folded) {
    summary.foldedGroup = {
      runId: folded.runId,
      agentId: folded.agentId,
      goal: clampText(folded.goal, 256),
      status: folded.status,
      completedAt: folded.completedAt,
    }
  }
  return summary
}

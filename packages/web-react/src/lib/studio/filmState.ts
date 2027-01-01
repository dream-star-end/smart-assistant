import { ACTIVE_STATUSES, type ProvidersView, type StudioProject, type StudioProjectView, type StudioStatus } from './types'
import type { WorkflowEdge, WorkflowNode, WorkflowNodeKind } from './workflowTypes'

export function filmNodePaused(kind: WorkflowNodeKind, features?: ProvidersView['filmFeatures']) {
  return (kind === 'compare_select' && features?.candidates === false) ||
    (kind === 'qa_inspect' && features?.review === false)
}

/** Mirrors server admission for new requests. Never apply this to an accepted job or a receipt lookup. */
export function pausedFilmNode(
  node: WorkflowNode, nodes: readonly WorkflowNode[], edges: readonly WorkflowEdge[], providers?: ProvidersView,
): boolean {
  const features = providers?.filmFeatures
  if (!features) return false
  if (filmNodePaused(node.kind, features)) return true
  if (node.kind === 'compose_cut') {
    const mode = typeof node.config.editMode === 'string' ? node.config.editMode.trim() : ''
    if (mode === 'ai_first_cut' || mode === 'ai_always') {
      return features.revisions === false || (features.review === false && node.config.verifyFinalCut !== false)
    }
  }
  return features.candidates === false && node.kind.startsWith('gen_') &&
    edges.some(e => e.sourceNodeId === node.id &&
      nodes.some(n => n.id === e.targetNodeId && n.kind === 'compare_select'))
}

/** A usable earlier film and a new attempt are independent facts. */
export function filmState(project: StudioProject, view?: StudioProjectView) {
  const summary = project.summary
  const nodes = view?.workflow?.nodes ?? []
  const videos = nodes.filter((n) => n.kind === 'gen_video')
  const shots = view?.shots ?? []
  const shotCount = summary?.shotCount ?? (shots.length || videos.length)
  const readyCount = summary?.readyCount ?? (shots.length
    ? shots.filter((s) => s.status === 'ready').length
    : videos.filter((n) => n.status === 'succeeded' && !n.stale).length)
  const running = summary?.running ?? nodes.filter((n) => n.status === 'queued' || n.status === 'running').length
  const failed = summary?.failed ?? nodes.filter((n) => n.status === 'failed').length
  const stale = summary?.stale ?? nodes.some((n) => n.kind === 'compose_cut' && n.stale)
  const hasFilm = summary ? Boolean(summary.filmTakeId) : view
    ? view.takes.some((t) => t.ownerKind === 'final' && !t.final?.detached && t.status === 'succeeded' && !!t.blobSha)
    : project.status === 'done'
  const plan = project.status === 'awaiting_user' &&
    (project.settings?.awaitingReason === 'approve_plan' || project.settings?.awaitingReason === 'budget')
  const active = running > 0 || ACTIVE_STATUSES.has(project.status)
  let status: StudioStatus = project.status
  if (!['canceled', 'paused', 'awaiting_user', 'failed'].includes(status)) {
    if (failed) status = 'failed'
    else if (active) status = ACTIVE_STATUSES.has(status) ? status : 'running'
    else status = hasFilm ? 'done' : 'draft'
  }
  const needsAction = status === 'awaiting_user' || status === 'failed' || status === 'paused'
  return { status, plan, shotCount, readyCount, active, running, failed, stale, hasFilm, needsAction }
}

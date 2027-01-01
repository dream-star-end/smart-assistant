// A rollout fence is not an authorization grant. Only read after normal studio admission;
// never send operator allowlists, raw registry values or another account's decision.
import { configRegistry } from '../../configRegistry/index.js'
import { HttpError } from '../../http/util.js'
import type { WorkflowEdge, WorkflowNode, WorkflowNodeKind } from './types.js'

export function studioFilmFeatures(uid: string) {
  const pilot = configRegistry.get<string[]>('studio_film_pilot_uids')
  const allowed = !pilot.length || pilot.includes(uid)
  return {
    preview: allowed && configRegistry.get<boolean>('studio_film_preview'),
    revisions: allowed && configRegistry.get<boolean>('studio_film_revisions'),
    candidates: allowed && configRegistry.get<boolean>('studio_film_candidates'),
    review: allowed && configRegistry.get<boolean>('studio_film_review'),
    works: allowed && configRegistry.get<boolean>('studio_film_works'),
  }
}

type Features = ReturnType<typeof studioFilmFeatures>

const names = { candidates: '候选对比', review: '工作流审片', revisions: '剪辑版本写入' }

export function requireFilmFeature(features: Features, key: keyof typeof names) {
  if (!features[key]) {
    throw new HttpError(
      409,
      'STUDIO_FEATURE_PAUSED',
      `${names[key]}暂时停用。已接任务和历史作品不受影响。`,
    )
  }
}

export function nodeFeature(kind: WorkflowNodeKind) {
  if (kind === 'compare_select') return 'candidates'
  if (kind === 'qa_inspect') return 'review'
  return undefined
}

/**
 * Check the entire proposed wave before spending or marking any node queued.
 * In particular, a choice not yet made is normally removed from the run plan;
 * pausing comparison must also stop the *generation* of those new alternatives.
 * Previously accepted choices remain readable by downstream-only runs.
 */
export function checkFilmAdmission(
  uid: string,
  nodes: ReadonlyMap<string, WorkflowNode>,
  edges: readonly WorkflowEdge[],
  targets: ReadonlySet<string>,
) {
  const features = studioFilmFeatures(uid)
  if (features.candidates && features.review && features.revisions) return
  for (const id of targets) {
    const node = nodes.get(id)
    if (!node) continue
    const feature = nodeFeature(node.kind)
    if (feature) requireFilmFeature(features, feature)
    if (node.kind !== 'compose_cut') continue
    const mode = typeof node.config.editMode === 'string' ? node.config.editMode.trim() : ''
    if (mode !== 'ai_first_cut' && mode !== 'ai_always') continue
    requireFilmFeature(features, 'revisions')
    if (node.config.verifyFinalCut !== false) requireFilmFeature(features, 'review')
  }
  if (
    !features.candidates &&
    edges.some(
      (e) =>
        targets.has(e.sourceNodeId) &&
        nodes.get(e.targetNodeId)?.kind === 'compare_select' &&
        nodes.get(e.sourceNodeId)?.kind.startsWith('gen_'),
    )
  )
    requireFilmFeature(features, 'candidates')
}

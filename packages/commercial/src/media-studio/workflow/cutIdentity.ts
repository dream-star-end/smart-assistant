import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { HttpError } from '../../http/util.js'
import type { ExportVariant } from '../orchestrator/composeJob.js'
import {
  type WorkflowEdge,
  type WorkflowNode,
  type WorkflowTimeline,
  orderCompositionEdges,
} from './types.js'

export function resolveExportNode(nodes: readonly WorkflowNode[], id: unknown) {
  const cuts = nodes.filter((n) => n.kind === 'compose_cut')
  if (id === undefined && cuts.length > 1) {
    throw new HttpError(409, 'STUDIO_CUT_REQUIRED', '有多个合成分支，请选中要导出的成片。')
  }
  const cut = id === undefined ? cuts[0] : cuts.find((n) => n.id === id)
  if (!cut) throw new HttpError(409, 'STUDIO_NOT_DONE', '未找到指定的合成分支。')
  return cut
}

// A selected port is intent; an applied selection also proves which actual
// result was forwarded. Failed/running nodes may still carry their old output.
export function comparisonChoice(
  node: WorkflowNode,
  nodes: ReadonlyMap<string, WorkflowNode>,
  edges: readonly WorkflowEdge[],
) {
  const out = node.outputData
  const slot = node.config.selectedSlot
  const legacy = slot === undefined && out?.selectedSlot === 'in_a'
  const edge = edges.find(
    (e) => e.targetNodeId === node.id && e.targetPort === (legacy ? 'in_a' : slot),
  )
  const source = edge && nodes.get(edge.sourceNodeId)
  if (!edge || !source) return
  const data = source.outputData
  const ready =
    source.status === 'succeeded' &&
    !source.stale &&
    Boolean(
      source.activeTakeId ||
        data?.blobSha ||
        (typeof data?.text === 'string' && data.text.trim()) ||
        (Array.isArray(data?.cues) && data.cues.length),
    )
  const matches =
    ready &&
    out?.selectedSlot === edge.targetPort &&
    out.sourceNodeId === source.id &&
    (out.sourcePort === undefined || out.sourcePort === edge.sourcePort) &&
    node.activeTakeId === source.activeTakeId &&
    (out.activeTakeId ?? null) === source.activeTakeId &&
    ['blobSha', 'text', 'cues', 'durationMs', 'mediaKind', 'hasAudio'].every((key) =>
      isDeepStrictEqual(out[key], data?.[key]),
    )
  // Older nodes omitted selectedSlot. Only a matching, already applied A
  // may be reused; an explicit empty slot always means no choice.
  if (legacy && !matches) return
  return { edge, source, ready, applied: matches && node.status === 'succeeded' && !node.stale }
}

// Draw from only the ancestry of this cut and explicitly edited material.
// Layout, queue progress and unrelated branches must never invalidate a file.
export function cutIdentity(
  node: WorkflowNode,
  nodes: readonly WorkflowNode[],
  edges: readonly WorkflowEdge[],
  settings: Record<string, unknown>,
  aspect: string,
  variant?: ExportVariant,
) {
  const timeline = settings.workflowTimeline as WorkflowTimeline | undefined
  const used = new Set([node.id])
  const incoming = new Map<string, WorkflowEdge[]>()
  for (const e of orderCompositionEdges(nodes, edges)) {
    const list = incoming.get(e.targetNodeId) ?? []
    list.push(e)
    incoming.set(e.targetNodeId, list)
  }
  for (const ref of [...(timeline?.clips ?? []), ...(timeline?.audioTracks ?? [])]) {
    if (ref.nodeId) used.add(ref.nodeId)
  }
  const byId = new Map(nodes.map((n) => [n.id, n]))
  for (const id of used) {
    const current = byId.get(id)
    if (current?.kind === 'compare_select') {
      const choice = comparisonChoice(current, byId, incoming.get(id) ?? [])
      if (!choice?.applied) {
        throw new HttpError(409, 'STUDIO_SELECTION_REQUIRED', '请先确认并应用候选版本。')
      }
      // An unused alternative is not an input of the exported film.
      incoming.set(id, [choice.edge])
    }
    for (const edge of incoming.get(id) ?? []) used.add(edge.sourceNodeId)
  }
  const sources = nodes
    .filter((n) => used.has(n.id))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((n) => {
      const out = n.outputData
      return {
        id: n.id,
        kind: n.kind,
        config: n.config,
        inputs: incoming.get(n.id)?.map((e) => [e.sourceNodeId, e.sourcePort, e.targetPort]),
        ...(n.id === node.id
          ? {}
          : {
              take: n.activeTakeId,
              sha: out?.blobSha,
              cues: out?.cues,
              duration: out?.durationMs,
              slot: out?.selectedSlot,
              hasAudio: out?.hasAudio,
            }),
      }
    })
  const canonical = JSON.stringify(
    {
      engine: 'studio-cut-v2',
      nodeId: node.id,
      aspect,
      sources,
      timeline,
      filmPlan: settings.filmPlan,
      variant,
    },
    (_key, v: unknown) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a === b ? 0 : 1)))
        : v,
  )
  return createHash('sha256').update(canonical).digest('hex')
}

export function renderOptions(
  node: WorkflowNode,
  settings: Record<string, unknown>,
  variant?: ExportVariant,
) {
  if (!variant) return { node, settings }
  const timeline = settings.workflowTimeline as WorkflowTimeline | undefined
  // A format-only export is not a new edit and never re-enters a paid editor.
  return {
    node: { ...node, config: { ...node.config, ...variant, editMode: 'direct' } },
    settings: timeline ? { ...settings, workflowTimeline: { ...timeline, ...variant } } : settings,
  }
}

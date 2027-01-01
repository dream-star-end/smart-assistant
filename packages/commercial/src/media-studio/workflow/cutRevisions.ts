import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Pool, PoolClient } from 'pg'
import { MAX_MIX_POINTS, readAudioMix } from '../compose/audioMix.js'
import { HttpError } from '../../http/util.js'
import type { WorkflowGraphView, WorkflowNode, WorkflowTimeline } from './types.js'

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
type Db = Pool | PoolClient
const conflict = () =>
  new HttpError(
    409,
    'STUDIO_REVISION_CHANGED',
    '剪辑版本已变化，请刷新对比后再保存。你的修改没有覆盖对方。',
  )

export function verifyHead(previous: WorkflowTimeline, expected: string | null | undefined) {
  if (expected !== undefined && (previous.revisionId ?? null) !== expected) throw conflict()
}

export function validateCutShape(timeline: WorkflowTimeline) {
  if (!Array.isArray(timeline.clips) || !Array.isArray(timeline.audioTracks))
    throw new HttpError(400, 'INVALID_PATCH', '请提交完整的镜头和音轨列表')
  if (timeline.clips.length > 40 || timeline.audioTracks.length > 60)
    throw new HttpError(
      400,
      'STUDIO_CUT_CAPACITY',
      '单次合成最多 40 段画面、60 条音轨，请先分段。原剪辑未被截断。',
    )
  for (const rows of [timeline.clips, timeline.audioTracks]) {
    const ids = new Set<string>()
    for (const item of rows) {
      if (
        !item ||
        typeof item !== 'object' ||
        (item.takeId && !UUID.test(item.takeId)) ||
        (item.nodeId && !UUID.test(item.nodeId)) ||
        (item.id && (ids.has(item.id) || item.id.length > 64))
      ) {
        throw new HttpError(400, 'INVALID_PATCH', '片段引用无效或标识重复，请刷新后再试')
      }
      if (item.id) ids.add(item.id)
    }
  }
  let count = 0
  for (const [i, track] of timeline.audioTracks.entries()) {
    try {
      count += readAudioMix(track).gainKeyframes?.length ?? 0
    } catch (err) {
      throw new HttpError(400, 'INVALID_PATCH', `第 ${i + 1} 条音轨：${err instanceof Error ? err.message : '混音参数无效'}`)
    }
  }
  if (count > MAX_MIX_POINTS)
    throw new HttpError(400, 'STUDIO_CUT_CAPACITY', `音量关键帧总数不能超过 ${MAX_MIX_POINTS} 个`)
}

export async function readCutHistory(
  db: Db,
  projectId: string,
): Promise<NonNullable<WorkflowGraphView['cutHistory']>> {
  const { rows } = await db.query<{
    id: string
    compose_node_id: string | null
    created_at: Date | string
    label: string
  }>(
    `SELECT id, compose_node_id, created_at, COALESCE(NULLIF(timeline->>'editSummary', ''), CASE
      WHEN restored_from IS NOT NULL THEN '恢复历史剪辑'
      WHEN timeline->>'editedBy' = 'agent' THEN '助手精剪'
      WHEN timeline->>'editedBy' = 'editor_agent' THEN '导演剪辑' ELSE '手动剪辑' END) AS label
     FROM studio_cut_revisions WHERE project_id=$1 ORDER BY created_at DESC, id DESC LIMIT 30`,
    [projectId],
  )
  return rows.map((r) => ({
    revisionId: r.id,
    ...(r.compose_node_id ? { composeNodeId: r.compose_node_id } : {}),
    createdAt: new Date(r.created_at).toISOString(),
    label: r.label,
  }))
}

export async function readCut(db: Db, projectId: string, revisionId: string) {
  const { rows } = await db.query<{ timeline: WorkflowTimeline }>(
    'SELECT timeline FROM studio_cut_revisions WHERE project_id=$1 AND id=$2',
    [projectId, revisionId],
  )
  if (!rows[0]) throw new HttpError(404, 'NOT_FOUND', '未找到这个项目的剪辑版本')
  return rows[0].timeline
}

/** Resolve only on an owned project. A global timeline is a legacy default, never
 * proof that the last edited branch is the one a caller wants to render. */
export async function forCut(
  db: Db,
  projectId: string,
  settings: Record<string, unknown>,
  nodeId: string,
) {
  const active = settings.workflowTimeline as WorkflowTimeline | undefined
  if (!active?.composeNodeId || active.composeNodeId === nodeId || !active.revisionId)
    return settings
  const r = await db.query<{ timeline: WorkflowTimeline }>(
    `SELECT timeline FROM studio_cut_revisions WHERE project_id=$1 AND compose_node_id=$2
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [projectId, nodeId],
  )
  return { ...settings, workflowTimeline: r.rows[0]?.timeline }
}

/** Collect other branches in one query, even for a wide fan-out. */
export async function settingsForWave(
  db: Db,
  projectId: string,
  settings: Record<string, unknown>,
  cuts: readonly WorkflowNode[],
) {
  const active = settings.workflowTimeline as WorkflowTimeline | undefined
  if (!active?.composeNodeId || !active.revisionId) return (_nodeId: string) => settings
  const other = cuts.map((cut) => cut.id).filter((id) => id !== active.composeNodeId)
  if (!other.length) return (_nodeId: string) => settings
  const { rows } = await db.query<{ compose_node_id: string; timeline: WorkflowTimeline }>(
    `SELECT DISTINCT ON (compose_node_id) compose_node_id, timeline FROM studio_cut_revisions
     WHERE project_id=$1 AND compose_node_id=ANY($2::uuid[])
     ORDER BY compose_node_id, created_at DESC, id DESC`,
    [projectId, other],
  )
  const latest = new Map(rows.map((row) => [row.compose_node_id, row.timeline]))
  return (id: string) =>
    id === active.composeNodeId ? settings : { ...settings, workflowTimeline: latest.get(id) }
}

/** Transaction and project lock held by caller. Persist immutable edit decisions
 * separately from the project summary; keep GC references for saved takes. */
export async function saveCut(
  db: PoolClient,
  projectId: string,
  previous: WorkflowTimeline,
  next: WorkflowTimeline,
  nodes: Map<string, WorkflowNode>,
  restoredFrom?: string,
) {
  const pin = <T extends { nodeId?: string; takeId?: string; blobSha?: string }>(entry: T) => {
    if (entry.takeId || !entry.nodeId) return entry
    const source = nodes.get(entry.nodeId)
    // Direct uploads use their own blob. Never replace it with another selection.
    if (!source?.activeTakeId || (entry.blobSha && entry.blobSha !== source.outputData?.blobSha))
      return entry
    return { ...entry, takeId: source.activeTakeId }
  }
  const freeze = (value: WorkflowTimeline) => ({
    ...value,
    clips: value.clips.map(pin),
    audioTracks: value.audioTracks.map(pin),
  })
  next = freeze(next)
  const { revisionId: _a, editedAt: _b, ...prior } = previous
  const { revisionId: _c, editedAt: _d, ...planned } = next
  if (!restoredFrom && previous.revisionId && isDeepStrictEqual(prior, planned)) return previous
  const insert = async (value: WorkflowTimeline, parent?: string, restore?: string) => {
    const revisionId = randomUUID()
    const timeline = { ...freeze(value), revisionId }
    const ids = new Set<string>()
    for (const entry of [...timeline.clips, ...timeline.audioTracks]) {
      const id = entry.takeId
      if (id && UUID.test(id)) ids.add(id)
    }
    if (ids.size) {
      const r = await db.query<{ id: string }>(
        `SELECT id FROM studio_takes WHERE project_id=$1
        AND id=ANY($2::uuid[]) AND status='succeeded' AND blob_sha IS NOT NULL`,
        [projectId, [...ids]],
      )
      if (r.rows.length !== ids.size)
        throw new HttpError(409, 'STUDIO_SOURCE_MISSING', '原素材版本不可用，请核对后再保存。')
    }
    await db.query(
      `INSERT INTO studio_cut_revisions (id, project_id, compose_node_id, parent_id, restored_from, timeline, take_ids)
      VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::uuid[])`,
      [
        revisionId,
        projectId,
        value.composeNodeId ?? null,
        parent ?? null,
        restore ?? null,
        JSON.stringify(timeline),
        [...ids],
      ],
    )
    return timeline
  }
  let parent = previous.revisionId
  if (!parent && (previous.clips.length || previous.audioTracks.length || previous.captionTrack)) {
    parent = (await insert(previous)).revisionId
  }
  return insert(next, parent, restoredFrom)
}

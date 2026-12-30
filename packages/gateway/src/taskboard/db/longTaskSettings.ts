import { createHash } from 'node:crypto'
import { getProject } from './projects.js'
import { listBuiltinPipelineTemplates, pipelineSeedId, stageSeedId } from './seed.js'
import { type TaskboardDb, TaskboardNotFound, nowMs } from './schema.js'
import { getSettings, updateSettings } from './settings.js'

const LEGACY_IDLE_SEC = 8 * 60
const LONG_IDLE_SEC = 40 * 60

// 不凭 480 秒推断来源：只选当前项目内置模板中仍是原位 AI 的启用阶段。
// 即使命中，仍由本人确认；不在开库或种子升级时自动写入。
function longTaskPlan(db: TaskboardDb, projectId: string) {
  const project = getProject(db, projectId)
  if (!project || project.archivedAt != null) throw new TaskboardNotFound('project', projectId)
  const rows = db.prepare(
    `SELECT s.id, s.pipeline_id, s.ordinal, s.updated_at, p.ticket_type
       FROM tb_pipeline_stage s JOIN tb_pipeline p ON p.id = s.pipeline_id
      WHERE p.project_id = ? AND p.is_default = 1 AND s.kind = 'ai'
        AND s.patrol_enabled = 1 AND s.timeout_sec = ? ORDER BY s.id`,
  ).all(projectId, LEGACY_IDLE_SEC) as {
    id: string; pipeline_id: string; ordinal: number; updated_at: number; ticket_type: string
  }[]
  const builtins = listBuiltinPipelineTemplates()
  const targets = rows.filter(row => builtins.some(({ ticketType, stages }) =>
    ticketType === row.ticket_type && stages[row.ordinal]?.kind === 'ai' &&
    row.pipeline_id === pipelineSeedId(projectId, ticketType) &&
    row.id === stageSeedId(projectId, ticketType, row.ordinal),
  ))
  const { maxConcurrentRuns, maxRunsPerTick } = getSettings(db)
  const upgradeGlobal = maxConcurrentRuns === 2 && maxRunsPerTick === 2
  const preview = { projectId, projectKey: project.key, projectName: project.name, stageCount: targets.length, upgradeGlobal }
  const revision = createHash('sha256')
    .update(JSON.stringify({ preview, targets, maxConcurrentRuns, maxRunsPerTick }))
    .digest('hex')
  return { targets, preview: { ...preview, revision } }
}

export function previewLongTaskSettings(db: TaskboardDb, projectId: string) {
  return db.transaction(() => longTaskPlan(db, projectId).preview)()
}

export function applyLongTaskSettings(db: TaskboardDb, projectId: string, expectedRevision: string) {
  return db.transaction(() => {
    const { targets, preview } = longTaskPlan(db, projectId)
    // 全部已完成时重放无副作用；有新目标或部分变更则整批拒绝，要求重新预览。
    if (!targets.length && !preview.upgradeGlobal) return preview
    if (preview.revision !== expectedRevision) return null
    const updateTimeout = db.prepare(
      `UPDATE tb_pipeline_stage SET timeout_sec = ?, updated_at = ?
        WHERE id = ? AND updated_at = ? AND timeout_sec = ? AND patrol_enabled = 1 AND kind = 'ai'`,
    )
    const now = nowMs()
    for (const target of targets) {
      const result = updateTimeout.run(LONG_IDLE_SEC, now, target.id, target.updated_at, LEGACY_IDLE_SEC)
      if (result.changes !== 1) throw new Error('long task stage update conflict')
    }
    if (preview.upgradeGlobal) updateSettings(db, { maxConcurrentRuns: 3, maxRunsPerTick: 3 })
    return preview
  }).immediate()
}

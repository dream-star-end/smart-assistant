/**
 * Cron job project semantics: follow_session (default) vs fixed snapshot.
 * Missing fields on disk = follow_session. Fire fail-closes on missing/archived targets.
 */
import { BOARD_PROJECT_ID_RE } from '@openclaude/storage'
import type { CronJob } from './cronTypes.js'

export type CronProjectMode = 'follow_session' | 'fixed'

export type CronProjectFailureReason =
  | 'fixed_project_missing'
  | 'fixed_project_archived'
  | 'follow_project_missing'
  | 'follow_project_archived'

export type CronProjectResolution =
  | { ok: true; boardProjectId: string | null; mode: CronProjectMode; source: string }
  | { ok: false; mode: CronProjectMode; reason: CronProjectFailureReason }

export function normalizeCronProject(job: Pick<CronJob, 'projectMode' | 'boardProjectId'>): {
  projectMode: CronProjectMode
  boardProjectId: string | null
} {
  const mode = job.projectMode === 'fixed' ? 'fixed' : 'follow_session'
  if (mode !== 'fixed') return { projectMode: 'follow_session', boardProjectId: null }
  const id = typeof job.boardProjectId === 'string' ? job.boardProjectId.trim() : ''
  return { projectMode: 'fixed', boardProjectId: BOARD_PROJECT_ID_RE.test(id) ? id : null }
}

export type CronProjectPorts = {
  getBoardProject(id: string): Promise<{ id: string; archivedAt: number | null } | null>
  getSessionBoardProject(sessionId: string): Promise<string | null>
}

export function originSessionIdFromKey(sourceSessionKey: string | undefined): string | null {
  if (!sourceSessionKey) return null
  const m = /:webchat:dm:([A-Za-z0-9_-]{1,64})$/.exec(sourceSessionKey)
  return m ? m[1] : null
}

export async function resolveCronFireProject(
  job: CronJob,
  ports: CronProjectPorts,
): Promise<CronProjectResolution> {
  const norm = normalizeCronProject(job)
  if (norm.projectMode === 'fixed') {
    if (!norm.boardProjectId) {
      return { ok: false, mode: 'fixed', reason: 'fixed_project_missing' }
    }
    const board = await ports.getBoardProject(norm.boardProjectId)
    if (!board) return { ok: false, mode: 'fixed', reason: 'fixed_project_missing' }
    if (board.archivedAt) return { ok: false, mode: 'fixed', reason: 'fixed_project_archived' }
    return { ok: true, boardProjectId: board.id, mode: 'fixed', source: 'job_fixed' }
  }
  const originId = originSessionIdFromKey(job.sourceSessionKey)
  if (!originId) {
    return { ok: true, boardProjectId: null, mode: 'follow_session', source: 'follow_no_origin' }
  }
  const live = await ports.getSessionBoardProject(originId)
  if (!live) {
    return { ok: true, boardProjectId: null, mode: 'follow_session', source: 'follow_no_bind' }
  }
  const board = await ports.getBoardProject(live)
  if (!board) return { ok: false, mode: 'follow_session', reason: 'follow_project_missing' }
  if (board.archivedAt) return { ok: false, mode: 'follow_session', reason: 'follow_project_archived' }
  return {
    ok: true,
    boardProjectId: board.id,
    mode: 'follow_session',
    source: 'follow_session',
  }
}

export async function filterCronJobsForBoard(
  jobs: CronJob[],
  boardProjectId: string,
  ports: CronProjectPorts,
): Promise<CronJob[]> {
  const wantNone = boardProjectId === 'none'
  const want = wantNone ? null : boardProjectId.trim().toLowerCase()
  const out: CronJob[] = []
  for (const job of jobs) {
    const resolved = await resolveCronFireProject(job, ports)
    if (!resolved.ok) continue
    const got = resolved.boardProjectId ? resolved.boardProjectId.toLowerCase() : null
    if (wantNone ? got === null : got === want) out.push(job)
  }
  return out
}

export async function deriveFixedBoardProjectId(
  ports: CronProjectPorts,
  candidate: string | null | undefined,
): Promise<string | null> {
  const id = typeof candidate === 'string' ? candidate.trim() : ''
  if (!BOARD_PROJECT_ID_RE.test(id)) return null
  const board = await ports.getBoardProject(id)
  if (!board || board.archivedAt) return null
  return board.id
}

export type FollowSessionBoardValidation =
  | { ok: true; boardProjectId: string | null }
  | { ok: false; reason: 'follow_project_missing' | 'follow_project_archived'; error: string }

/**
 * Create/update pre-check for follow_session jobs tied to an origin webchat session.
 * Mirrors resolveCronFireProject so POST/PUT /api/cron never accept a job that is
 * guaranteed to fail-closed on fire because its bound board is missing or archived.
 */
export async function validateFollowSessionBoardProject(
  ports: CronProjectPorts,
  originPeerId: string | null | undefined,
): Promise<FollowSessionBoardValidation> {
  const sessionId = typeof originPeerId === 'string' ? originPeerId.trim() : ''
  if (!sessionId) return { ok: true, boardProjectId: null }
  const live = await ports.getSessionBoardProject(sessionId)
  if (!live) return { ok: true, boardProjectId: null }
  const board = await ports.getBoardProject(live)
  if (!board) {
    return {
      ok: false,
      reason: 'follow_project_missing',
      error:
        '当前对话绑定的看板项目不存在，无法创建跟随会话项目的定时任务。请先将对话切换至有效项目或解除项目绑定，或改用独立会话模式。',
    }
  }
  if (board.archivedAt) {
    return {
      ok: false,
      reason: 'follow_project_archived',
      error:
        '当前对话绑定的看板项目已归档，无法创建跟随会话项目的定时任务。请先取消归档该看板项目或切换会话所属项目，或改用独立会话模式。',
    }
  }
  return { ok: true, boardProjectId: board.id }
}

export function formatCronProjectFailClosedNotice(
  job: Pick<CronJob, 'id' | 'label' | 'oneshot'>,
  reason: CronProjectFailureReason,
  autoDisabled = false,
): string {
  const label = job.label || job.id
  switch (reason) {
    case 'fixed_project_missing':
      return `⚠️ 定时任务「${label}」未执行：其绑定的看板项目已不存在。${
        autoDisabled
          ? '任务已自动停用；改绑有效项目或改为跟随会话后，可在管理中心重新启用。'
          : '如需继续请改绑有效项目后重新创建。'
      }`
    case 'fixed_project_archived':
      return `⚠️ 定时任务「${label}」未执行：其绑定的看板项目已归档。${
        autoDisabled
          ? '任务已自动停用；取消归档或改绑其他项目后，可在管理中心重新启用。'
          : '取消归档该项目后如需继续请重新创建。'
      }`
    case 'follow_project_missing':
      return `⚠️ 定时任务「${label}」未执行：来源对话当前绑定的看板项目已不存在。${
        autoDisabled
          ? '任务已自动停用；将来源对话切换至有效项目或解除绑定后，可在管理中心重新启用。'
          : '将来源对话切换至有效项目或解除绑定后，如需继续请重新创建。'
      }`
    case 'follow_project_archived':
      return `⚠️ 定时任务「${label}」未执行：来源对话当前绑定的看板项目已归档。${
        autoDisabled
          ? '任务已自动停用；取消归档该项目或调整会话所属项目后，可在管理中心重新启用。'
          : '取消归档该项目或调整会话所属项目后，如需继续请重新创建。'
      }`
  }
}

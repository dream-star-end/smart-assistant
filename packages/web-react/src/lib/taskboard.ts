/** Taskboard 公共入口：保留原来的客户端、类型和展示辅助导出。 */
import { bearerHeaders, callWithRefresh, jsonOrThrow } from './api'
import { fetchWithExecutionGuard } from './api/browserTransport'
import type { RequestExecutionGuard } from './api/http'
import { boardGet, boardSend, listTimeline, ticketActionPath } from './taskboardHttp'
import type { AuthSession } from './types'
import type {
  AuthorKind,
  Project,
  Ticket,
  TicketMoveInput,
  TicketMoveResult,
  Pipeline,
  PipelineStage,
  TicketRun,
  TicketComment,
  TicketActivity,
  BoardSnapshot,
  BoardAgent,
  TicketListQuery,
  TicketCreateInput,
  TicketPatchInput,
  ProjectCreateInput,
  ProjectPatchInput,
  PipelineCreateInput,
  PipelinePatchInput,
  StageCreateInput,
  StagePatchInput,
  ListPage,
  TaskboardSettings,
  TaskboardSettingsSnapshot,
  LongTaskSettingsPreview,
  TicketDetail,
  CostStatsQuery,
  CostStatsResult,
  WeeklyReport,
  WeeklyReportQuery,
  PipelineTemplate,
  ApplyTemplateResult,
  ProjectWorkspaceListing,
  ProjectMemoryItem,
  TicketType,
} from './taskboardModel'

export { boardGet } from './taskboardHttp'
export * from './taskboardModel'
export * from './taskboardDisplay'

// ── HTTP 客户端 ────────────────────────────────────────────────────────────

function qs(query?: object): string {
  if (!query) return ''
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue
    sp.set(k, String(v))
  }
  const s = sp.toString()
  return s ? `?${s}` : ''
}

export const taskboardApi = {
  /** 项目文件夹（只读）：列一个目录。path 相对项目文件夹根，'' 为根。 */
  listProjectWorkspace: (a: AuthSession, projectId: string, path = '') =>
    boardGet<ProjectWorkspaceListing>(
      a,
      `/api/board/projects/${encodeURIComponent(projectId)}/workspace${qs({ path: path || undefined })}`,
    ),

  /** 项目文件夹里的一个文件（≤50MB），整体取回。 */
  fetchProjectWorkspaceFile: async (a: AuthSession, projectId: string, path: string): Promise<Blob> => {
    const res = await callWithRefresh(a, (t) =>
      fetchWithExecutionGuard(
        `/api/board/projects/${encodeURIComponent(projectId)}/workspace/file${qs({ path })}`,
        { credentials: 'include', headers: bearerHeaders(t) },
      ),
    )
    if (!res.ok) await jsonOrThrow(Promise.resolve(res))
    return res.blob()
  },

  listProjects: (a: AuthSession, includeArchived = false) =>
    boardGet<{ items: Project[] }>(
      a,
      `/api/board/projects${qs({ includeArchived: includeArchived ? 'true' : undefined })}`,
    ).then((b) => b.items || []),

  getProject: (a: AuthSession, id: string) =>
    boardGet<{ project: Project }>(a, `/api/board/projects/${encodeURIComponent(id)}`).then(
      (b) => b.project,
    ),

  createProject: (a: AuthSession, body: ProjectCreateInput) =>
    boardSend<{ ok: boolean; project: Project }>(a, '/api/board/projects', 'POST', body),

  patchProject: (a: AuthSession, id: string, body: ProjectPatchInput) =>
    boardSend<{ ok: boolean; project: Project }>(
      a,
      `/api/board/projects/${encodeURIComponent(id)}`,
      'PATCH',
      body,
    ),

  archiveProject: (a: AuthSession, id: string) =>
    boardSend<{ ok: boolean; project: Project }>(
      a,
      `/api/board/projects/${encodeURIComponent(id)}`,
      'DELETE',
    ),

  listPipelines: (a: AuthSession, projectId: string) =>
    boardGet<{ items: Pipeline[] }>(a, `/api/board/pipelines${qs({ projectId })}`).then(
      (b) => b.items || [],
    ),

  getPipeline: (a: AuthSession, id: string) =>
    boardGet<{ pipeline: Pipeline; stages: PipelineStage[] }>(
      a,
      `/api/board/pipelines/${encodeURIComponent(id)}`,
    ),

  createPipeline: (a: AuthSession, body: PipelineCreateInput) =>
    boardSend<{ ok: boolean; pipeline: Pipeline }>(a, '/api/board/pipelines', 'POST', body),

  patchPipeline: (a: AuthSession, id: string, body: PipelinePatchInput) =>
    boardSend<{ ok: boolean; pipeline: Pipeline }>(
      a,
      `/api/board/pipelines/${encodeURIComponent(id)}`,
      'PATCH',
      body,
    ),

  listStages: (a: AuthSession, pipelineId: string) =>
    boardGet<{ items: PipelineStage[] }>(
      a,
      `/api/board/pipelines/${encodeURIComponent(pipelineId)}/stages`,
    ).then((b) => b.items || []),

  createStage: (a: AuthSession, pipelineId: string, body: StageCreateInput) =>
    boardSend<{ ok: boolean; stage: PipelineStage }>(
      a,
      `/api/board/pipelines/${encodeURIComponent(pipelineId)}/stages`,
      'POST',
      body,
    ),

  getStage: (a: AuthSession, id: string) =>
    boardGet<{ stage: PipelineStage }>(a, `/api/board/stages/${encodeURIComponent(id)}`).then(
      (b) => b.stage,
    ),

  patchStage: (a: AuthSession, id: string, body: StagePatchInput) =>
    boardSend<{ ok: boolean; stage: PipelineStage }>(
      a,
      `/api/board/stages/${encodeURIComponent(id)}`,
      'PATCH',
      body,
    ),

  reorderStages: (a: AuthSession, pipelineId: string, orderedIds: string[]) =>
    boardSend<{ ok: boolean; items: PipelineStage[] }>(
      a,
      `/api/board/pipelines/${encodeURIComponent(pipelineId)}/reorder`,
      'PUT',
      { orderedIds },
    ),

  listTickets: (a: AuthSession, query?: TicketListQuery) =>
    boardGet<ListPage<Ticket>>(a, `/api/board/tickets${qs(query)}`),

  getTicket: (a: AuthSession, idOrIdent: string, guard?: RequestExecutionGuard) =>
    boardGet<TicketDetail>(a, `/api/board/tickets/${encodeURIComponent(idOrIdent)}`, guard).then(
      (b) => b.ticket,
    ),

  getTicketDetail: (a: AuthSession, idOrIdent: string) =>
    boardGet<TicketDetail>(
      a,
      `/api/board/tickets/${encodeURIComponent(idOrIdent)}${qs({ expand: 'pipeline,stage,execution' })}`,
    ),

  stopRun: (a: AuthSession, idOrIdent: string, expectedVersion: number, runId: string) =>
    boardSend<{ ok: true; state: 'stopping' | 'terminal'; ticket: Ticket; run: TicketRun }>(a, `/api/board/tickets/${encodeURIComponent(idOrIdent)}/stop`, 'POST', { expectedVersion, runId }),

  createTicket: (a: AuthSession, body: TicketCreateInput) =>
    boardSend<{ ok: boolean; ticket: Ticket }>(a, '/api/board/tickets', 'POST', body),

  patchTicket: (a: AuthSession, idOrIdent: string, body: TicketPatchInput) =>
    boardSend<{ ok: boolean; ticket: Ticket }>(
      a,
      `/api/board/tickets/${encodeURIComponent(idOrIdent)}`,
      'PATCH',
      body,
    ),

  getProjectBoard: (a: AuthSession, projectId: string, ticketType?: TicketType) =>
    boardGet<BoardSnapshot>(
      a,
      `/api/board/projects/${encodeURIComponent(projectId)}/board${qs({ ticketType })}`,
    ),

  listAgents: (a: AuthSession) =>
    boardGet<{ items: BoardAgent[] }>(a, '/api/board/agents').then((b) => b.items || []),

  ready: (a: AuthSession, idOrIdent: string, expectedVersion: number) =>
    boardSend<{ ok: boolean; ticket: Ticket }>(a, ticketActionPath(idOrIdent, 'ready'), 'POST', {
      expectedVersion,
    }),

  claim: (a: AuthSession, idOrIdent: string, expectedVersion: number, owner: string) =>
    boardSend<{ ok: boolean; ticket: Ticket }>(a, ticketActionPath(idOrIdent, 'claim'), 'POST', {
      expectedVersion,
      owner,
    }),

  advance: (
    a: AuthSession,
    idOrIdent: string,
    body: { expectedVersion: number; summary?: string; outputMd?: string; runId?: string },
  ) =>
    boardSend<{ ok: boolean; ticket: Ticket }>(
      a,
      ticketActionPath(idOrIdent, 'advance'),
      'POST',
      body,
    ),

  block: (a: AuthSession, idOrIdent: string, expectedVersion: number, reason: string) =>
    boardSend<{ ok: boolean; ticket: Ticket }>(a, ticketActionPath(idOrIdent, 'block'), 'POST', {
      expectedVersion,
      reason,
    }),

  approve: (a: AuthSession, idOrIdent: string, expectedVersion: number, close = false, guard?: RequestExecutionGuard) =>
    boardSend<{ ok: boolean; ticket: Ticket }>(a, ticketActionPath(idOrIdent, 'approve'), 'POST', {
      expectedVersion,
      close,
    }, guard),

  reject: (
    a: AuthSession,
    idOrIdent: string,
    expectedVersion: number,
    reason: string,
    targetStageId?: string | null,
    guard?: RequestExecutionGuard,
  ) =>
    boardSend<{ ok: boolean; ticket: Ticket }>(a, ticketActionPath(idOrIdent, 'reject'), 'POST', {
      expectedVersion,
      reason,
      targetStageId: targetStageId ?? null,
    }, guard),

  done: (a: AuthSession, idOrIdent: string, expectedVersion: number) =>
    boardSend<{ ok: boolean; ticket: Ticket }>(a, ticketActionPath(idOrIdent, 'done'), 'POST', {
      expectedVersion,
    }),

  cancel: (a: AuthSession, idOrIdent: string, expectedVersion: number, reason?: string | null) =>
    boardSend<{ ok: boolean; ticket: Ticket }>(a, ticketActionPath(idOrIdent, 'cancel'), 'POST', {
      expectedVersion,
      reason: reason ?? null,
    }),

  moveTicket: (a: AuthSession, idOrIdent: string, body: TicketMoveInput) =>
    boardSend<TicketMoveResult>(a, ticketActionPath(idOrIdent, 'move'), 'POST', body),

  comment: (
    a: AuthSession,
    idOrIdent: string,
    body: { body: string; authorKind?: AuthorKind; author?: string; runId?: string | null },
  ) =>
    boardSend<{ ok: boolean; comment: TicketComment }>(
      a,
      ticketActionPath(idOrIdent, 'comment'),
      'POST',
      body,
    ),

  patrol: (a: AuthSession, idOrIdent: string, expectedVersion: number, stageId?: string | null) =>
    boardSend<{ ok: boolean; run: TicketRun; ticket: Ticket }>(
      a,
      ticketActionPath(idOrIdent, 'patrol'),
      'POST',
      { expectedVersion, stageId: stageId ?? null },
    ),

  listRuns: (a: AuthSession, idOrIdent: string) =>
    boardGet<ListPage<TicketRun>>(a, `${ticketActionPath(idOrIdent, 'runs')}`),

  listComments: (a: AuthSession, idOrIdent: string) =>
    boardGet<{ items: TicketComment[] }>(a, ticketActionPath(idOrIdent, 'comments')).then(
      (b) => b.items || [],
    ),

  listActivity: (a: AuthSession, idOrIdent: string) =>
    boardGet<{ items: TicketActivity[] }>(a, ticketActionPath(idOrIdent, 'activity')).then(
      (b) => b.items || [],
    ),

  getRun: (a: AuthSession, id: string) =>
    boardGet<{ run: TicketRun }>(a, `/api/board/runs/${encodeURIComponent(id)}`).then((body) => body.run),

  listTimelinePage: (a: AuthSession, id: string, options: { before?: string; ifHead?: string } = {}) =>
    import('./taskboardTimelinePage').then((module) => module.loadTimelinePage(a, id, options, taskboardApi.listTimeline)),

  listTimeline,

  getSettings: (a: AuthSession) => boardGet<TaskboardSettingsSnapshot>(a, '/api/board/settings'),

  previewLongTaskSettings: (a: AuthSession, projectId: string, guard: RequestExecutionGuard) =>
    boardGet<{ longTaskPreview: LongTaskSettingsPreview }>(
      a, `/api/board/settings${qs({ longTaskProjectId: projectId })}`, guard,
    ).then(out => out.longTaskPreview),

  applyLongTaskSettings: (a: AuthSession, projectId: string, revision: string, guard: RequestExecutionGuard) =>
    boardSend<TaskboardSettingsSnapshot & { ok: boolean; longTaskApplied: LongTaskSettingsPreview }>(
      a, '/api/board/settings', 'PATCH', { applyLongTaskSettings: { projectId, revision } }, guard,
    ),

  patchSettings: (a: AuthSession, body: Partial<TaskboardSettings>) =>
    boardSend<TaskboardSettingsSnapshot & { ok: boolean }>(a, '/api/board/settings', 'PATCH', body),

  getCostStats: (a: AuthSession, query?: CostStatsQuery) =>
    boardGet<CostStatsResult>(a, `/api/board/stats/cost${qs(query)}`),

  getWeeklyReport: (a: AuthSession, query?: WeeklyReportQuery) =>
    boardGet<{ report: WeeklyReport }>(a, `/api/board/reports/weekly${qs(query)}`).then(
      (b) => b.report,
    ),

  listTemplates: (a: AuthSession) =>
    boardGet<{ items: PipelineTemplate[] }>(a, '/api/board/templates').then((b) => b.items || []),

  getTemplate: (a: AuthSession, id: string) =>
    boardGet<{ template: PipelineTemplate }>(
      a,
      `/api/board/templates/${encodeURIComponent(id)}`,
    ).then((b) => b.template),

  createTemplate: (a: AuthSession, body: { pipelineId: string; name?: string; slug?: string }) =>
    boardSend<{ ok: boolean; template: PipelineTemplate }>(a, '/api/board/templates', 'POST', body),

  deleteTemplate: (a: AuthSession, id: string) =>
    boardSend<{ ok: boolean }>(a, `/api/board/templates/${encodeURIComponent(id)}`, 'DELETE'),

  applyTemplate: (a: AuthSession, id: string, body: { projectId: string; asDefault?: boolean; executionAgentId?: string | null }) =>
    boardSend<ApplyTemplateResult>(
      a,
      `/api/board/templates/${encodeURIComponent(id)}/apply`,
      'POST',
      body,
    ),

  listProjectMemories: (a: AuthSession, projectId: string, status?: string) =>
    boardGet<{
      projectId: string
      official: ProjectMemoryItem[]
      candidates: ProjectMemoryItem[]
    }>(a, `/api/board/projects/${encodeURIComponent(projectId)}/memories${qs({ status })}`),

  createProjectMemory: (
    a: AuthSession,
    projectId: string,
    body: { slug: string; content: string; supersedes?: string; sourceSession?: string },
  ) =>
    boardSend<{ ok: boolean; candidate: ProjectMemoryItem }>(
      a,
      `/api/board/projects/${encodeURIComponent(projectId)}/memories`,
      'POST',
      body,
    ),

  // Nested payload: an older gateway must reject this, not treat an edit as
  // an unconditional creation with automatic promotion.
  updateProjectMemory: (
    a: AuthSession,
    projectId: string,
    slug: string,
    expectedVersion: number,
    content: string,
    expectedSha256: string,
  ) =>
    boardSend<{ ok: true; official: ProjectMemoryItem }>(
      a,
      `/api/board/projects/${encodeURIComponent(projectId)}/memories`,
      'POST',
      { edit: { slug, expectedVersion, content, expectedSha256 } },
    ),

  promoteProjectMemory: (
    a: AuthSession,
    projectId: string,
    candidateId: string,
    expectedVersion: number,
  ) =>
    boardSend<{ ok: boolean; official: ProjectMemoryItem; idempotent?: boolean }>(
      a,
      `/api/board/projects/${encodeURIComponent(projectId)}/memories/${encodeURIComponent(candidateId)}/promote`,
      'POST',
      { expectedVersion },
    ),

  rejectProjectMemory: (
    a: AuthSession,
    projectId: string,
    candidateId: string,
    expectedVersion: number,
  ) =>
    boardSend<{ ok: boolean; candidate: ProjectMemoryItem; idempotent?: boolean }>(
      a,
      `/api/board/projects/${encodeURIComponent(projectId)}/memories/${encodeURIComponent(candidateId)}/reject`,
      'POST',
      { expectedVersion },
    ),

  getProjectContext: (a: AuthSession, id: string) =>
    boardGet<Record<string, unknown> & { version?: number; instructions?: string | null }>(
      a,
      `/api/board/projects/${encodeURIComponent(id)}/context`,
    ),

  putProjectContext: (
    a: AuthSession,
    id: string,
    body: { expectedVersion: number; instructions?: string | null; skillNames?: string[] },
  ) =>
    boardSend<{ ok: boolean; context: { version: number; instructions: string | null } }>(
      a,
      `/api/board/projects/${encodeURIComponent(id)}/context`,
      'PUT',
      body,
    ),

  previewProjectContext: (a: AuthSession, id: string, q?: { agentId?: string }) =>
    boardGet<Record<string, unknown>>(
      a,
      `/api/board/projects/${encodeURIComponent(id)}/context/preview${qs(q)}`,
    ),

  getRunContext: (a: AuthSession, runId: string) =>
    boardGet<{
      runId: string
      contextSnapshotId: string | null
      contextSha256: string | null
      contextVersion: number | null
      currentVersion: number | null
      changed: boolean
      disclaimer: string
    }>(a, `/api/board/runs/${encodeURIComponent(runId)}/context`),

  deprecateProjectMemory: (
    a: AuthSession,
    projectId: string,
    slug: string,
    expectedVersion: number,
  ) =>
    boardSend<{ ok: boolean; official: ProjectMemoryItem; idempotent?: boolean }>(
      a,
      `/api/board/projects/${encodeURIComponent(projectId)}/memories/${encodeURIComponent(slug)}/deprecate`,
      'POST',
      { expectedVersion },
    ),

  /** OCV5-840: 恢复已废弃的项目记忆（POST /api/board/projects/:id/memories/:slug/restore）。 */
  restoreProjectMemory: (a: AuthSession, projectId: string, slug: string) =>
    boardSend<{ ok: boolean; restored?: boolean; official?: ProjectMemoryItem }>(
      a,
      `/api/board/projects/${encodeURIComponent(projectId)}/memories/${encodeURIComponent(slug)}/restore`,
      'POST',
      {},
    ),
}

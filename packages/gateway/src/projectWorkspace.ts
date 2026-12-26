/**
 * Bound-chat / taskboard cwd for a turn.
 *
 * Flag off → default cwd (old behavior). Bound session without a ready
 * session-repo uses the project workspace spec. session_repo overlay is
 * applied later in decideEngineCwd when the clone is ready.
 */
import { desktopWorkspaceSettings } from './gatewayRuntimeSettings.js'
import {
  isProjectContextEnabled,
  loadProjectContextAllowReadOnly,
  parseProjectWorkspace,
  projectSessionFingerprint,
  resolveProjectCwd,
  skillOverlayManifestSha256,
  type ProjectWorkspace,
} from '@openclaude/storage'
import { type EngineCwdSource, resolveDesktopProjectRoot } from './engineCwd.js'
import { type ProjectContextUnavailableReason, resolveTurnProjectContext } from './projectContextRuntime.js'

export interface ChatRunWorkspace {
  projectId: string | null
  workspaceCwd?: string
  spec: ProjectWorkspace | null
  cwdSource: EngineCwdSource
  bound: boolean
  contextFingerprint: string
  assetsRevision: number
  /**
   * Chat project the turn resolved at start (bound or not). Frozen for the
   * turn's output assets. undefined when not resolved (flag off).
   */
  chatProjectId?: string | null
  /** The project context could not be read; the caller must not run the turn as unbound. */
  unavailable?: ProjectContextUnavailableReason
  unavailableCode?: string
  /**
   * Desktop only (OPENCLAUDE_PROJECT_ROOTS_FILE set): the local folder bound to
   * this chat's project, or null when none. Also set as workspaceCwd.
   */
  desktopProjectRoot?: string | null
}

export interface BoardProjectWorkspaceView {
  workspaceSpec?: ProjectWorkspace | null
  workspace?: string | null
}

const UNBOUND: ChatRunWorkspace = {
  projectId: null,
  spec: null,
  cwdSource: 'default',
  bound: false,
  contextFingerprint: projectSessionFingerprint({ projectId: null }),
  assetsRevision: 0,
}

async function defaultGetBoardProject(id: string): Promise<BoardProjectWorkspaceView | null> {
  try {
    const { getProject, getTaskboardDb } = await import('./taskboard/db/index.js')
    const project = getProject(getTaskboardDb(), id)
    if (!project) return null
    return {
      workspaceSpec: parseProjectWorkspace(project.workspaceSpec ?? project.workspace),
      workspace: project.workspace,
    }
  } catch {
    return null
  }
}

export async function resolveChatRunWorkspace(opts: {
  sessionId?: string
  boardProjectId?: string
  /** Master-attested chat project of this turn (desktop frames carry `_chatProjectId`). */
  chatProjectId?: string
  env?: NodeJS.ProcessEnv
  getBoardProject?: (id: string) => BoardProjectWorkspaceView | null | Promise<BoardProjectWorkspaceView | null>
}): Promise<ChatRunWorkspace> {
  const ws = await resolveCloudChatRunWorkspace(opts)
  return applyDesktopProjectRoot(ws, opts.chatProjectId, opts.env ?? desktopWorkspaceSettings())
}

/**
 * Desktop: a chat in a project the user bound to a local folder runs in that
 * folder. The roots file is re-read every turn so bind/unbind needs no restart.
 */
async function applyDesktopProjectRoot(
  ws: ChatRunWorkspace,
  chatProjectId: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<ChatRunWorkspace> {
  if (ws.unavailable || !env.OPENCLAUDE_PROJECT_ROOTS_FILE?.trim()) return ws
  const root = await resolveDesktopProjectRoot([chatProjectId, ws.chatProjectId], env)
  if (!root) return { ...ws, desktopProjectRoot: null }
  return { ...ws, workspaceCwd: root, cwdSource: 'project_workspace', desktopProjectRoot: root }
}

async function resolveCloudChatRunWorkspace(opts: {
  sessionId?: string
  boardProjectId?: string
  env?: NodeJS.ProcessEnv
  getBoardProject?: (id: string) => BoardProjectWorkspaceView | null | Promise<BoardProjectWorkspaceView | null>
}): Promise<ChatRunWorkspace> {
  if (!isProjectContextEnabled(opts.env)) return UNBOUND
  const resolved = await resolveTurnProjectContext({
    sessionId: opts.sessionId,
    boardProjectId: opts.boardProjectId,
    env: opts.env,
  })
  if (resolved?.unavailable) {
    return {
      ...UNBOUND,
      unavailable: resolved.unavailable,
      ...(resolved.unavailableCode ? { unavailableCode: resolved.unavailableCode } : {}),
    }
  }
  const projectId = resolved?.boardProjectId ?? null
  if (!projectId || !resolved?.bound) return { ...UNBOUND, chatProjectId: resolved?.chatProjectId ?? null }
  const lookup = opts.getBoardProject ?? defaultGetBoardProject
  const project = await lookup(projectId)
  const spec =
    project?.workspaceSpec ?? parseProjectWorkspace(project?.workspace) ?? { kind: 'default' as const }
  const cwd = resolveProjectCwd(spec, projectId, opts.env)
  let contextFingerprint = projectSessionFingerprint({
    projectId,
    assetsRevision: resolved.assetsRevision,
  })
  try {
    const snap = await loadProjectContextAllowReadOnly(projectId)
    contextFingerprint = projectSessionFingerprint({
      projectId,
      contextVersion: snap.version,
      assetsRevision: resolved.assetsRevision,
      projectMdSha256: snap.meta.contentManifest?.projectMdSha256 ?? snap.meta.instructionsSha256 ?? null,
      skillManifestSha256: skillOverlayManifestSha256(snap.meta.contentManifest?.skills ?? []),
      officialMemoryManifestSha256: snap.meta.promotion.manifestSha256 ?? null,
    })
  } catch {
    /* volume missing still binds by id */
  }
  if (!cwd.ok) {
    return {
      projectId,
      spec,
      cwdSource: 'default',
      bound: true,
      contextFingerprint,
      assetsRevision: resolved.assetsRevision,
      chatProjectId: resolved.chatProjectId ?? null,
    }
  }
  return {
    projectId,
    workspaceCwd: cwd.cwd,
    spec,
    cwdSource: spec.kind === 'default' ? 'default' : 'project_workspace',
    bound: true,
    contextFingerprint,
    assetsRevision: resolved.assetsRevision,
    chatProjectId: resolved.chatProjectId ?? null,
  }
}

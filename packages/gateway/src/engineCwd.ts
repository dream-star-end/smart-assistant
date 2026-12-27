/**
 * Engine spawn cwd: bound project workspace, optional session-repo overlay.
 *
 * session_repo overlay is allowed: when the GitHub clone is `ready`, adapters
 * switch to snapshot.workspaceDir. Ordinary bound sessions (no repo, or repo
 * not ready) MUST keep the project workspace passed as agentBaseDir.
 * ~/.openclaude/projects is never a cwd (enforced by resolveProjectCwd).
 *
 * Desktop Host may inject OPENCLAUDE_ENGINE_CWD / OPENCLAUDE_ADD_DIRS; when
 * set, they provide a fallback for legacy sessions, not a turn-specific cwd.
 * Unset → existing container/personal behavior.
 *
 * Desktop project folders: OPENCLAUDE_PROJECT_ROOTS_FILE points at
 * `{"version":1,"projects":{"<chatProjectId>":"<absPath>"}}`, rewritten by the
 * desktop shell whenever the user binds/unbinds a folder. The inbound path
 * re-reads it on every turn (no restart) and passes the bound folder as
 * agentBaseDir; spawn-time checks use that turn's read. A bound folder as
 * agentBaseDir wins over the device-wide OPENCLAUDE_ENGINE_CWD.
 */
import { desktopWorkspaceSettings } from './gatewayRuntimeSettings.js'
import { readFile } from 'node:fs/promises'
import { isAbsolute, posix, win32 } from 'node:path'

export type EngineCwdSource = 'project_workspace' | 'session_repo' | 'default'

export interface EngineCwdDecision {
  cwd: string
  source: EngineCwdSource
  agentBaseDir: string
  sessionRepoOverlay: boolean
}

/** Latest read of the roots file, so spawn-time checks stay synchronous. */
let lastProjectRoots: { file: string; roots: Record<string, string> } = { file: '', roots: {} }

function parseDesktopProjectRoots(text: string): Record<string, string> {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== 'object') return {}
  const { version, projects } = parsed as { version?: unknown; projects?: unknown }
  if (version !== 1 || !projects || typeof projects !== 'object' || Array.isArray(projects)) return {}
  const out: Record<string, string> = {}
  for (const [id, dir] of Object.entries(projects as Record<string, unknown>)) {
    if (typeof dir !== 'string') continue
    const trimmed = dir.trim()
    if (id && trimmed && isAbsolute(trimmed)) out[id] = trimmed
  }
  return out
}

/** Bound desktop project folders keyed by chat project id; {} when unset or unreadable. */
export async function loadDesktopProjectRoots(env: NodeJS.ProcessEnv = desktopWorkspaceSettings()): Promise<Record<string, string>> {
  const file = env.OPENCLAUDE_PROJECT_ROOTS_FILE?.trim() || ''
  let roots: Record<string, string> = {}
  if (file) {
    try {
      roots = parseDesktopProjectRoots(await readFile(file, 'utf8'))
    } catch {
      roots = {}
    }
  }
  lastProjectRoots = { file, roots }
  return roots
}

/** Folder bound to the first of `projectIds` that has one; '' when none. Re-reads the file. */
export async function resolveDesktopProjectRoot(
  projectIds: ReadonlyArray<string | null | undefined>,
  env: NodeJS.ProcessEnv = desktopWorkspaceSettings(),
): Promise<string> {
  if (!env.OPENCLAUDE_PROJECT_ROOTS_FILE?.trim()) return ''
  const roots = await loadDesktopProjectRoots(env)
  for (const id of projectIds) {
    if (id && roots[id]) return roots[id]
  }
  return ''
}

/** Whether `dir` is a bound project folder in the latest read of the roots file. */
export function isDesktopProjectRoot(dir: string | null | undefined, env: NodeJS.ProcessEnv = desktopWorkspaceSettings()): boolean {
  const target = dir?.trim()
  const file = env.OPENCLAUDE_PROJECT_ROOTS_FILE?.trim()
  if (!target || !file || lastProjectRoots.file !== file) return false
  return Object.values(lastProjectRoots.roots).includes(target)
}

/** Keep engine and native tools on the same turn root. Only recognize the
 * exact isolated_v1 layout produced by resolveDefaultWorkspaceCwd. */
export function isDesktopTurnWorkspace(
  dir: string | null | undefined,
  env: NodeJS.ProcessEnv = desktopWorkspaceSettings(),
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (isDesktopProjectRoot(dir, env)) return true
  const root = env.OPENCLAUDE_DEFAULT_WORKSPACE?.trim()
  if (!dir || !root || env.OPENCLAUDE_DESKTOP_EXEC_ENV !== '1') return false
  const paths = platform === 'win32' ? win32 : posix
  if (!paths.isAbsolute(root) || !paths.isAbsolute(dir)) return false
  const id = paths.basename(dir)
  return /^[A-Za-z0-9_-]{8,50}$/.test(id) && dir === paths.join(root, 'sessions', id)
}

/** A turn-specific root takes precedence over the device-wide default. */
export function resolveDesktopWorkspaceDir(
  env: NodeJS.ProcessEnv = desktopWorkspaceSettings(),
  platform: NodeJS.Platform = process.platform,
  agentBaseDir?: string,
): string {
  if (agentBaseDir && isDesktopTurnWorkspace(agentBaseDir, env, platform)) return agentBaseDir.trim()
  const cwd = env.OPENCLAUDE_ENGINE_CWD?.trim() || ''
  if (cwd) return cwd
  const delim = platform === 'win32' ? ';' : ':'
  const first = (env.OPENCLAUDE_ADD_DIRS || '')
    .split(delim)
    .map((entry) => entry.trim())
    .filter(Boolean)[0]
  return first || ''
}

export function decideEngineCwd(opts: {
  agentBaseDir: string
  repoSnapshot?: { status?: string; workspaceDir?: string | null } | null
  projectBound?: boolean
  desktopWorkspaceDir?: string
}): EngineCwdDecision {
  const agentBaseDir = opts.agentBaseDir
  const repoDir =
    opts.repoSnapshot?.status === 'ready' && opts.repoSnapshot.workspaceDir
      ? opts.repoSnapshot.workspaceDir
      : null
  if (repoDir) {
    return {
      cwd: repoDir,
      source: 'session_repo',
      agentBaseDir,
      sessionRepoOverlay: true,
    }
  }
  const desktop = typeof opts.desktopWorkspaceDir === 'string' ? opts.desktopWorkspaceDir.trim() : ''
  if (desktop) {
    return {
      cwd: desktop,
      source: 'project_workspace',
      agentBaseDir,
      sessionRepoOverlay: false,
    }
  }
  return {
    cwd: agentBaseDir,
    source: opts.projectBound ? 'project_workspace' : 'default',
    agentBaseDir,
    sessionRepoOverlay: false,
  }
}

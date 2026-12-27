/**
 * Resolve per-turn project context for promptSlots / patrol.
 * Master is the live source for bind + pinned assets; volume PROJECT.md is
 * the bound-instructions authority after a one-time seed.
 *
 * A failed master read is never treated as "this chat has no project": that
 * used to drop the binding, the instructions and the project cwd silently.
 * The read is retried once; if it still fails the result carries
 * `unavailable` and server.ts holds the turn before dispatch. A failed read
 * says nothing about membership, and a chat can be moved into a project at
 * any time, so no earlier "not in a project" answer can stand in for it.
 *
 * Every turn passes the server's read first and is held if that read fails,
 * so a spawn always has a successful read from its own turn. The prompt
 * builder uses it while it is recent (`reuseRecentMs`) and otherwise reads
 * again, falling back to it (`reuseLastOnFailure`) instead of building a
 * prompt without the project.
 */
import { persistRunContextSnapshot, type PersistRunContextInput } from './runContextPersist.js'
import { usesLiveSettings } from './settings/sessionPolicy.js'
import {
  containerOwnerSetting,
  directMasterSettings,
  hasDirectMaster,
} from './gatewayRuntimeSettings.js'
import {
  getChatProjectBindByBoardProjectId,
  getChatProjectBindBySessionId,
  isProjectContextEnabled,
  isProjectStorageReadOnlyError,
  listPinnedProjectAssetsForChatProject,
  loadProjectContext,
  loadProjectContextReadonly,
  parseBoardProjectId,
  paths,
  projectInstructionsWithUnwrittenSeed,
  seedProjectInstructionsIfEmpty,
  type ProjectAsset,
  type ProjectContextSnapshot,
  type SqlDb,
} from '@openclaude/storage'
import { type MasterRequest, readMasterStream } from './transport/masterRpc.js'

import { createLogger } from './logger.js'
import { runtimeConfigClient } from './runtimeConfigClient.js'

import { PROJECT_CONTEXT_PATH } from '@openclaude/protocol'
export { PROJECT_CONTEXT_PATH }
const FETCH_TIMEOUT_MS = 5_000
const FETCH_ATTEMPTS = 2
/**
 * A spawn follows its turn's server read by milliseconds to seconds. Within
 * this age the cached answer is that read, so the spawn uses it instead of
 * asking the master again (a stalled second read once cost a first turn 10 s).
 */
export const SPAWN_REUSE_TURN_READ_MS = 60_000
/** Session → latest successful session-scoped resolution (for reuseLastOnFailure). */
const LAST_RESOLVED_MAX = 2_000
const lastResolved = new Map<string, { value: ResolvedTurnProjectContext; at: number }>()
const log = createLogger({ module: 'projectContext' })

export type ProjectContextUnavailableReason =
  | 'timeout'
  | 'http_error'
  | 'network'
  | 'bad_response'
  /** The project's work project could not be created/read in this container. */
  | 'board_unavailable'
  /** The project's files in this container cannot be read (e.g. EACCES). */
  | 'project_storage_unavailable'

export interface ResolvedTurnProjectContext {
  boardProjectId: string | null
  chatProjectId: string | null
  name: string | null
  instructions: string | null
  assets: ProjectAsset[]
  assetsRevision: number
  bound: boolean
  /** Set when the master could not be read and the session is or may be in a project. */
  unavailable?: ProjectContextUnavailableReason
  /** errno code behind `project_storage_unavailable`. */
  unavailableCode?: string
  /** Instructions the seed would have written to the read-only project dir. */
  unwrittenSeed?: string
}

export interface ResolveTurnProjectContextOpts {
  sessionId?: string
  boardProjectId?: string
  env?: NodeJS.ProcessEnv
  fetcher?: MasterRequest
  timeoutMs?: number
  /** Prompt building only: on a failed read, use this session's latest successful resolution. */
  reuseLastOnFailure?: boolean
  /** Prompt building only: a successful resolution at most this old is used without a read. */
  reuseRecentMs?: number
  now?: () => number
}

interface MasterBody {
  userId?: string
  chatProjectId?: string | null
  boardProjectId?: string | null
  name?: string | null
  instructions?: string | null
  template?: string | null
  pinnedAssets?: ProjectAsset[]
  assetsRevision?: number
}

/**
 * Every new board gets its own folder: a new project's files no longer land in
 * the workspace shared with unfiled chats and other projects. Existing boards
 * keep their workspace; the user can switch a project back to the shared one
 * in its settings.
 */
const NEW_BOARD_WORKSPACE = { kind: 'isolated' } as const

const loadProjectBoardDb = () => import('./taskboard/db/index.js')

// Resolve the current handle on every live read, including after a board reopen.
export async function projectPromptDb(): Promise<SqlDb> {
  const { getTaskboardDb } = await loadProjectBoardDb()
  return getTaskboardDb()
}

/**
 * The chat project reserved this work-project id in the master database; the
 * board lives in this container and is created here on first use. Only when
 * the master told us the project (name known) — a trusted cron override
 * without a master answer must already point at an existing board.
 */
async function ensureBoardForProject(boardProjectId: string, remote: MasterBody | null): Promise<boolean> {
  if (!remote?.name) return true
  try {
    const { ensureProjectById, getTaskboardDb } = await loadProjectBoardDb()
    ensureProjectById(getTaskboardDb(), {
      id: boardProjectId,
      name: remote.name,
      workspaceSpec: NEW_BOARD_WORKSPACE,
    })
    return true
  } catch {
    return false
  }
}

type MasterRead = { ok: true; body: MasterBody } | { ok: false; reason: ProjectContextUnavailableReason }

async function fetchMasterOnce(url: string, bearer: string, opts: ResolveTurnProjectContextOpts): Promise<MasterRead> {
  const fetcher = opts.fetcher
  const timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await readMasterStream(url, bearer, controller.signal, fetcher)
    if (res.statusCode !== 200) {
      await res.body.text().catch(() => '')
      return { ok: false, reason: 'http_error' }
    }
    const text = await res.body.text()
    const body = JSON.parse(text) as unknown
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, reason: 'bad_response' }
    return { ok: true, body: body as MasterBody }
  } catch (err) {
    if (controller.signal.aborted) return { ok: false, reason: 'timeout' }
    if (err instanceof SyntaxError) return { ok: false, reason: 'bad_response' }
    return { ok: false, reason: 'network' }
  } finally {
    clearTimeout(timer)
  }
}

async function fetchMaster(query: string, opts: ResolveTurnProjectContextOpts): Promise<MasterRead | null> {
  const { baseUrl, bearer } = directMasterSettings(opts.env)
  if (!baseUrl || !bearer) return null
  const url = `${baseUrl.replace(/\/+$/, '')}${PROJECT_CONTEXT_PATH}?${query}`
  let last: MasterRead = { ok: false, reason: 'network' }
  const startedAt = performance.now()
  for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt += 1) {
    last = await fetchMasterOnce(url, bearer, opts)
    if (last.ok) return last
  }
  log.warn('project context master read failed', {
    reason: last.reason,
    attempts: FETCH_ATTEMPTS,
    elapsedMs: Math.round(performance.now() - startedAt),
  })
  return last
}

function rememberResolved(
  sessionId: string,
  value: ResolvedTurnProjectContext,
  opts: ResolveTurnProjectContextOpts,
): ResolvedTurnProjectContext {
  lastResolved.delete(sessionId)
  lastResolved.set(sessionId, { value, at: (opts.now ?? Date.now)() })
  if (lastResolved.size > LAST_RESOLVED_MAX) {
    const oldest = lastResolved.keys().next().value
    if (oldest !== undefined) lastResolved.delete(oldest)
  }
  return value
}

/** Test seam. */
export function _resetProjectContextCacheForTest(): void {
  lastResolved.clear()
}

function errnoCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return typeof code === 'string' && code ? code : 'unknown'
}

async function hydrateBound(
  boardProjectId: string,
  remote: MasterBody | null,
): Promise<ResolvedTurnProjectContext> {
  let instructions: string | null
  let unwrittenSeed: string | undefined
  try {
    await seedProjectInstructionsIfEmpty(boardProjectId, remote?.instructions ?? null, remote?.name ?? undefined)
    instructions = (await loadProjectContext(boardProjectId)).instructions
  } catch (writeErr) {
    // The locked path writes (lock file, seed, meta key). A project dir this
    // process may only read must not cost the turn its project: read it
    // without the lock and use what the seed would have written. Any other
    // failure (lock timeout, bug) is not a safe read-only snapshot.
    if (!isProjectStorageReadOnlyError(writeErr)) throw writeErr
    let local: ProjectContextSnapshot
    try {
      local = await loadProjectContextReadonly(boardProjectId, paths)
    } catch (readErr) {
      const code = errnoCode(readErr)
      log.warn('project files unreadable; turn held', {
        boardProjectId,
        writeErrorCode: errnoCode(writeErr),
        readErrorCode: code,
      })
      return {
        boardProjectId: null,
        chatProjectId: remote?.chatProjectId ?? null,
        name: remote?.name ?? null,
        instructions: null,
        assets: [],
        assetsRevision: 0,
        bound: false,
        unavailable: 'project_storage_unavailable',
        unavailableCode: code,
      }
    }
    log.warn('project files not writable; continuing read-only', {
      boardProjectId,
      errorCode: errnoCode(writeErr),
    })
    instructions = projectInstructionsWithUnwrittenSeed(local, remote?.instructions)
    if (instructions && !local.instructions) unwrittenSeed = instructions
  }
  return {
    boardProjectId,
    chatProjectId: remote?.chatProjectId ?? null,
    name: remote?.name ?? null,
    instructions,
    assets: remote?.pinnedAssets ?? [],
    assetsRevision: Number(remote?.assetsRevision) || 0,
    bound: true,
    ...(unwrittenSeed ? { unwrittenSeed } : {}),
  }
}

export function isProjectContextRuntimeEnabled(env?: NodeJS.ProcessEnv): boolean {
  if (usesLiveSettings(env)) {
    const hot = runtimeConfigClient.getRuntimeValue('OC_PROJECT_CONTEXT')
    if (typeof hot === 'boolean') return hot
  }
  return isProjectContextEnabled(env)
}

export async function resolveTurnProjectContext(
  opts: ResolveTurnProjectContextOpts,
): Promise<ResolvedTurnProjectContext | null> {
  if (!isProjectContextRuntimeEnabled(opts.env)) return null
  const sessionId = opts.sessionId?.trim()
  const boardParsed = opts.boardProjectId ? parseBoardProjectId(opts.boardProjectId) : { present: false as const }
  const boardId =
    'present' in boardParsed && boardParsed.present && boardParsed.value ? boardParsed.value : null

  const hasMaster = hasDirectMaster(opts.env)

  // Trusted override (cron fixed / explicit board) wins over session bind.
  // The board id and PROJECT.md are local here, so a failed master read only
  // costs the pinned-asset index; the run still has its project.
  if (boardId) {
    if (hasMaster) {
      const read = await fetchMaster(`boardProjectId=${encodeURIComponent(boardId)}`, opts)
      const remote = read?.ok ? read.body : null
      // Only a board the master knows as a chat project's is created here.
      if (remote?.chatProjectId) await ensureBoardForProject(boardId, remote)
      return hydrateBound(boardId, remote)
    }
    const userId = containerOwnerSetting()?.trim() || 'default'
    const bind =
      (await getChatProjectBindByBoardProjectId(userId, boardId)) ??
      (userId !== 'default' ? await getChatProjectBindByBoardProjectId('default', boardId) : null)
    const pinned = bind
      ? await listPinnedProjectAssetsForChatProject(bind.userId, bind.chatProjectId)
      : { assets: [] as ProjectAsset[], revision: 0 }
    return hydrateBound(boardId, {
      chatProjectId: bind?.chatProjectId ?? null,
      boardProjectId: boardId,
      name: bind?.name ?? null,
      instructions: bind?.instructions ?? null,
      pinnedAssets: pinned.assets,
      assetsRevision: pinned.revision,
    })
  }

  if (hasMaster) {
    if (sessionId) {
      const cached = lastResolved.get(sessionId)
      if (cached && opts.reuseRecentMs !== undefined && (opts.now ?? Date.now)() - cached.at <= opts.reuseRecentMs) {
        return cached.value
      }
      const read = await fetchMaster(`sessionId=${encodeURIComponent(sessionId)}`, opts)
      if (read && !read.ok) {
        const last = opts.reuseLastOnFailure ? lastResolved.get(sessionId)?.value : undefined
        if (last) return last
        return {
          boardProjectId: null,
          chatProjectId: null,
          name: null,
          instructions: null,
          assets: [],
          assetsRevision: 0,
          bound: false,
          unavailable: read.reason,
        }
      }
      const remote = read?.ok ? read.body : null
      const boundId = remote?.boardProjectId ? parseBoardProjectId(remote.boardProjectId) : { present: false as const }
      const id = 'present' in boundId && boundId.present ? boundId.value : null
      if (id) {
        if (!(await ensureBoardForProject(id, remote))) {
          return {
            boardProjectId: null,
            chatProjectId: remote?.chatProjectId ?? null,
            name: remote?.name ?? null,
            instructions: null,
            assets: [],
            assetsRevision: 0,
            bound: false,
            unavailable: 'board_unavailable',
          }
        }
        const hydrated = await hydrateBound(id, remote)
        return hydrated.unavailable ? hydrated : rememberResolved(sessionId, hydrated, opts)
      }
      return rememberResolved(sessionId, {
        boardProjectId: null,
        chatProjectId: remote?.chatProjectId ?? null,
        name: remote?.name ?? null,
        instructions: remote?.instructions ?? null,
        assets: remote?.pinnedAssets ?? [],
        assetsRevision: Number(remote?.assetsRevision) || 0,
        bound: false,
      }, opts)
    }
    return null
  }

  // Personal / test: local sqlite backend.
  if (sessionId) {
    const bind = await getChatProjectBindBySessionId(sessionId)
    if (!bind) return null
    const pinned = await listPinnedProjectAssetsForChatProject(bind.userId, bind.chatProjectId)
    if (bind.boardProjectId) {
      return hydrateBound(bind.boardProjectId, {
        chatProjectId: bind.chatProjectId,
        boardProjectId: bind.boardProjectId,
        name: bind.name,
        instructions: bind.instructions,
        pinnedAssets: pinned.assets,
        assetsRevision: pinned.revision,
      })
    }
    return {
      boardProjectId: null,
      chatProjectId: bind.chatProjectId,
      name: bind.name,
      instructions: bind.instructions,
      assets: pinned.assets,
      assetsRevision: pinned.revision,
      bound: false,
    }
  }
  return null
}

export type LaunchRunTarget = Pick<PersistRunContextInput, 'descriptor' | 'cwd' | 'cwdSource' | 'sessionRepoOverlay'>

/** Persist the actual selected slot set, not a fresh projection reconstructed
 * from the project's current state. The descriptor may be adopted between turns. */
export function recordProjectRunContext(target: LaunchRunTarget, prompt: {
  applied: PersistRunContextInput['applied']
  contentSha256: string
  frozenProjectContext?: PersistRunContextInput['frozen']
}) {
  return persistRunContextSnapshot({
    descriptor: target.descriptor,
    applied: prompt.applied,
    promptContentSha256: prompt.contentSha256,
    frozen: prompt.frozenProjectContext,
    cwd: target.cwd,
    cwdSource: target.cwdSource,
    sessionRepoOverlay: target.sessionRepoOverlay,
  })
}

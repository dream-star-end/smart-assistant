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
import { createLimitRegistry } from '@openclaude/kernel'
import { PROJECT_CONTEXT_PATH } from '@openclaude/protocol'
import type { ProjectAsset, ProjectContextSnapshot, SqlDb } from '@openclaude/storage'
import { usesLiveSettings } from '../settings/sessionPolicy.js'
import { containerOwnerSetting, directMasterSettings, hasDirectMaster } from '../gatewayRuntimeSettings.js'
import { type MasterRequest, readMasterStream } from '../transport/masterRpc.js'
import { createLogger } from '../logger.js'

type ProjectStorage = Pick<typeof import('@openclaude/storage'),
  | 'getChatProjectBindByBoardProjectId'
  | 'getChatProjectBindBySessionId'
  | 'isProjectContextEnabled'
  | 'isProjectStorageReadOnlyError'
  | 'listPinnedProjectAssetsForChatProject'
  | 'loadProjectContext'
  | 'loadProjectContextReadonly'
  | 'parseBoardProjectId'
  | 'paths'
  | 'projectInstructionsWithUnwrittenSeed'
  | 'seedProjectInstructionsIfEmpty'
>
type ProjectSettings = { getRuntimeValue(key: string): unknown }

const limits = createLimitRegistry()
limits.register({
  id: 'gateway.project_context.read_ms', domain: 'gateway.project_context',
  tier: 'L2_budget', unit: 'ms', owner: 'gateway', value: 5_000,
  rationale: 'Bound each master read; after the second failed attempt a turn must wait instead of dropping its project.',
  onHit: 'fail_loud', tunable: false,
})
limits.register({
  id: 'gateway.project_context.recent_sessions', domain: 'gateway.project_context',
  tier: 'L2_budget', unit: 'sessions', owner: 'gateway', value: 2_000,
  rationale: 'Bound per-session reuse memory; evict the oldest successful entry and require another read on a miss.',
  onHit: 'backpressure', tunable: false,
})
const FETCH_TIMEOUT_MS = limits.resolve('gateway.project_context.read_ms')
const FETCH_ATTEMPTS = 2
/**
 * A spawn follows its turn's server read by milliseconds to seconds. Within
 * this age the cached answer is that read, so the spawn uses it instead of
 * asking the master again (a stalled second read once cost a first turn 10 s).
 */
export const SPAWN_REUSE_TURN_READ_MS = 60_000
/** Session → latest successful session-scoped resolution (for reuseLastOnFailure). */
const LAST_RESOLVED_MAX = limits.resolve('gateway.project_context.recent_sessions')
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

const loadProjectBoardDb = () => import('../taskboard/db/index.js')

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
  storage: ProjectStorage,
  boardProjectId: string,
  remote: MasterBody | null,
): Promise<ResolvedTurnProjectContext> {
  let instructions: string | null
  let unwrittenSeed: string | undefined
  try {
    await storage.seedProjectInstructionsIfEmpty(boardProjectId, remote?.instructions ?? null, remote?.name ?? undefined)
    instructions = (await storage.loadProjectContext(boardProjectId)).instructions
  } catch (writeErr) {
    // The locked path writes (lock file, seed, meta key). A project dir this
    // process may only read must not cost the turn its project: read it
    // without the lock and use what the seed would have written. Any other
    // failure (lock timeout, bug) is not a safe read-only snapshot.
    if (!storage.isProjectStorageReadOnlyError(writeErr)) throw writeErr
    let local: ProjectContextSnapshot
    try {
      local = await storage.loadProjectContextReadonly(boardProjectId, storage.paths)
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
    instructions = storage.projectInstructionsWithUnwrittenSeed(local, remote?.instructions)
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

function isEnabled(
  storage: ProjectStorage, settings: ProjectSettings, env?: NodeJS.ProcessEnv,
): boolean {
  if (usesLiveSettings(env)) {
    const hot = settings.getRuntimeValue('OC_PROJECT_CONTEXT')
    if (typeof hot === 'boolean') return hot
  }
  return storage.isProjectContextEnabled(env)
}

async function resolveBoard(
  storage: ProjectStorage,
  boardId: string,
  opts: ResolveTurnProjectContextOpts,
): Promise<ResolvedTurnProjectContext> {
  if (hasDirectMaster(opts.env)) {
    const read = await fetchMaster(`boardProjectId=${encodeURIComponent(boardId)}`, opts)
    const remote = read?.ok ? read.body : null
    // Only a board the master knows as a chat project's is created here.
    if (remote?.chatProjectId) await ensureBoardForProject(boardId, remote)
    return hydrateBound(storage, boardId, remote)
  }
  const userId = containerOwnerSetting()?.trim() || 'default'
  const bind =
    (await storage.getChatProjectBindByBoardProjectId(userId, boardId)) ??
    (userId !== 'default' ? await storage.getChatProjectBindByBoardProjectId('default', boardId) : null)
  const pinned = bind
    ? await storage.listPinnedProjectAssetsForChatProject(bind.userId, bind.chatProjectId)
    : { assets: [] as ProjectAsset[], revision: 0 }
  return hydrateBound(storage, boardId, {
    chatProjectId: bind?.chatProjectId ?? null,
    boardProjectId: boardId,
    name: bind?.name ?? null,
    instructions: bind?.instructions ?? null,
    pinnedAssets: pinned.assets,
    assetsRevision: pinned.revision,
  })
}

async function resolveMasterSession(
  storage: ProjectStorage,
  sessionId: string,
  opts: ResolveTurnProjectContextOpts,
): Promise<ResolvedTurnProjectContext | null> {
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
  const boundId = remote?.boardProjectId ? storage.parseBoardProjectId(remote.boardProjectId) : { present: false as const }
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
    const hydrated = await hydrateBound(storage, id, remote)
    return hydrated.unavailable ? hydrated : rememberResolved(sessionId, hydrated, opts)
  }
  return rememberResolved(sessionId, unboundMasterProject(remote), opts)
}

// A master project without a board can still supply instructions and assets.
// Unlike an unavailable read, this is a successful, reusable observation.
function unboundMasterProject(remote: MasterBody | null): ResolvedTurnProjectContext {
  return {
    boardProjectId: null,
    chatProjectId: remote?.chatProjectId ?? null,
    name: remote?.name ?? null,
    instructions: remote?.instructions ?? null,
    assets: remote?.pinnedAssets ?? [],
    assetsRevision: Number(remote?.assetsRevision) || 0,
    bound: false,
  }
}

async function resolveLocalSession(
  storage: ProjectStorage,
  sessionId: string,
): Promise<ResolvedTurnProjectContext | null> {
  const bind = await storage.getChatProjectBindBySessionId(sessionId)
  if (!bind) return null
  const pinned = await storage.listPinnedProjectAssetsForChatProject(bind.userId, bind.chatProjectId)
  if (bind.boardProjectId) {
    return hydrateBound(storage, bind.boardProjectId, {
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

/** The entry points have different caller policies but share one recent-read
 * map. Capture neither a database handle nor the current feature setting. */
export function bindProjectReader(storage: ProjectStorage, settings: ProjectSettings) {
  const isProjectContextRuntimeEnabled = (env?: NodeJS.ProcessEnv) => isEnabled(storage, settings, env)
  async function resolveTurnProjectContext(
    opts: ResolveTurnProjectContextOpts,
  ): Promise<ResolvedTurnProjectContext | null> {
    if (!isProjectContextRuntimeEnabled(opts.env)) return null
    const sessionId = opts.sessionId?.trim()
    const parsed = opts.boardProjectId ? storage.parseBoardProjectId(opts.boardProjectId) : null
    // A trusted override (cron fixed / explicit board) wins over the session bind.
    if (parsed && 'present' in parsed && parsed.present && parsed.value) {
      return resolveBoard(storage, parsed.value, opts)
    }
    if (!sessionId) return null
    return hasDirectMaster(opts.env)
      ? resolveMasterSession(storage, sessionId, opts)
      : resolveLocalSession(storage, sessionId)
  }
  return { isProjectContextRuntimeEnabled, resolveTurnProjectContext }
}

/** Prompt consumers read ledger metadata, never a writable board handle.
 * Keep acquisition here so both rendering paths follow close/reopen. */
export function bindPromptProjects(
  storage: ProjectStorage & Pick<typeof import('@openclaude/storage'), 'ProjectMemoryLedger' | 'loadFrozenProjectContext'>,
  settings: ProjectSettings,
) {
  const { resolveTurnProjectContext } = bindProjectReader(storage, settings)
  return {
    resolveTurnProjectContext,
    async listOfficial(boardId: string) {
      return new storage.ProjectMemoryLedger(await projectPromptDb()).listOfficial(boardId)
    },
    async freeze(input: Pick<ResolvedTurnProjectContext, 'assets' | 'assetsRevision' | 'unwrittenSeed'> & {
      boardProjectId: string
    }) {
      let db: SqlDb | null
      try {
        db = await projectPromptDb()
      } catch {
        // Preserve file-only prompt construction on a read-only/unavailable board.
        db = null
      }
      return storage.loadFrozenProjectContext({ ...input, db })
    },
  }
}

/**
 * Git worktree lifecycle & boot-time reconciliation for `RemoteSwarmRuntime` (P2-1 / P2-3).
 *
 * Responsibilities:
 *   1. Worktree isolation helpers (`createWorkerGitWorktree`, `removeWorkerGitWorktree`,
 *      dirty/unmerged-commit safety checks) shared by `RemoteSwarmRuntime` and boot reconcile.
 *   2. `reconcileRemoteSwarmOnBoot`: called on gateway startup to flip stale on-disk
 *      `RUNNING` members (left behind by a crash/restart) to `STOPPED`, and safely prune
 *      CLEAN orphan/archived `.oc-swarm-worktrees` directories. Worktrees with uncommitted
 *      changes OR unmerged commits are NEVER deleted.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { antigravityRoot } from './engine/antigravityPlatform.js'
import { isTransientNativeWorktreePorcelain } from './engine/antigravitySwarmCleanup.js'
import {
  type RemoteSwarmLocation,
  atomicWriteJson,
  ensurePrivateDir,
  readRosterStrict,
  withAsyncSwarmFileLock,
} from './remoteSwarmLocks.js'

const SWARM_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SLOT_DIR_RE = /^s-[0-9a-f]{16}$/i

export type GitWorkspaceProbeResult =
  | { readonly state: 'git_repo'; readonly repoTop: string }
  | { readonly state: 'non_git' }
  | { readonly state: 'git_error'; readonly reason: string }

interface GitExecResult {
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
  readonly status: number | null
  readonly signal: string | null
  readonly errCode?: string
}

function execGitCaptured(cwd: string, args: readonly string[], timeout = 5_000): GitExecResult {
  try {
    const stdout = execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
    })
    return { ok: true, stdout, stderr: '', status: 0, signal: null }
  } catch (err: unknown) {
    const rec = err && typeof err === 'object' ? (err as Record<string, unknown>) : {}
    const stderr =
      typeof rec.stderr === 'string'
        ? rec.stderr
        : Buffer.isBuffer(rec.stderr)
          ? rec.stderr.toString('utf8')
          : ''
    const stdout =
      typeof rec.stdout === 'string'
        ? rec.stdout
        : Buffer.isBuffer(rec.stdout)
          ? rec.stdout.toString('utf8')
          : ''
    return {
      ok: false,
      stdout,
      stderr,
      status: typeof rec.status === 'number' ? rec.status : null,
      signal: typeof rec.signal === 'string' ? rec.signal : null,
      ...(typeof rec.code === 'string' ? { errCode: rec.code } : {}),
    }
  }
}

function lstatWithErrCode(targetPath: string): { stat: ReturnType<typeof lstatSync> | null; errCode?: string } {
  try {
    return { stat: lstatSync(targetPath) }
  } catch (err: unknown) {
    const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined
    return { stat: null, ...(typeof code === 'string' ? { errCode: code } : {}) }
  }
}

function inspectAncestorGitMarkers(startDir: string): {
  validStartDir: boolean
  sawGitMarker: boolean
  ioErrorReason?: string
} {
  const startProbe = lstatWithErrCode(startDir)
  if (!startProbe.stat || !startProbe.stat.isDirectory()) {
    return {
      validStartDir: false,
      sawGitMarker: false,
      ioErrorReason: `workspace_not_accessible:${startProbe.errCode ?? 'NOT_DIRECTORY'}`,
    }
  }
  const mountDev = startProbe.stat.dev
  let cur = startDir
  for (let depth = 0; depth < 128; depth += 1) {
    const dirProbe = depth === 0 ? startProbe : lstatWithErrCode(cur)
    if (!dirProbe.stat) {
      return { validStartDir: true, sawGitMarker: false, ioErrorReason: `ancestor_stat_failed:${dirProbe.errCode ?? 'IO'}` }
    }
    if (depth > 0 && dirProbe.stat.dev !== mountDev) break
    const dotGitProbe = lstatWithErrCode(join(cur, '.git'))
    if (dotGitProbe.stat) {
      return { validStartDir: true, sawGitMarker: true }
    }
    if (dotGitProbe.errCode && dotGitProbe.errCode !== 'ENOENT') {
      return { validStartDir: true, sawGitMarker: true, ioErrorReason: `dot_git_stat_failed:${dotGitProbe.errCode}` }
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return { validStartDir: true, sawGitMarker: false }
}

function isConfirmedNonGitStderr(stderr: string): boolean {
  if (!/fatal:\s*not a git repository\b/i.test(stderr)) return false
  if (/dubious ownership|permission denied|unable to read|cannot change to/i.test(stderr)) return false
  // Broken `.git` file pointers emit `fatal: not a git repository: /unreachable/gitdir`,
  // whereas genuine non-repo directories end with `: .git` (or mount-point notice).
  const colonTail = /not a git repository[^:\n]*:\s*([^\r\n]+)/i.exec(stderr)?.[1]?.trim() ?? ''
  return !colonTail || colonTail === '.git'
}

/**
 * B04: Three-state Git workspace probe separating:
 *   - `git_repo` : valid Git working tree with resolved `repoTop`
 *   - `non_git`  : proven non-Git directory (zero `.git` entries up to mount boundary AND Git
 *                  explicitly exited 128 with `not a git repository`)
 *   - `git_error`: broken `.git` gitdir pointer, dubious ownership, permission error, or timeout
 *                  (callers MUST fail closed instead of downgrading `share` writers to `inherit`).
 */
export function probeGitWorkspaceState(cwd: string, timeoutMs = 5_000): GitWorkspaceProbeResult {
  const trimmed = cwd.trim()
  if (!trimmed) return { state: 'git_error', reason: 'empty_workspace_cwd' }
  const startDir = resolve(trimmed)
  const walk = inspectAncestorGitMarkers(startDir)
  if (!walk.validStartDir) {
    return { state: 'git_error', reason: walk.ioErrorReason ?? 'workspace_not_directory' }
  }
  if (walk.ioErrorReason) {
    return { state: 'git_error', reason: walk.ioErrorReason }
  }
  const gitRes = execGitCaptured(startDir, ['rev-parse', '--show-toplevel'], timeoutMs)
  if (gitRes.ok) {
    const top = gitRes.stdout.trim()
    return top ? { state: 'git_repo', repoTop: top } : { state: 'git_error', reason: 'empty_git_toplevel' }
  }
  if (
    !walk.sawGitMarker &&
    !gitRes.errCode &&
    gitRes.signal === null &&
    gitRes.status === 128 &&
    isConfirmedNonGitStderr(gitRes.stderr)
  ) {
    return { state: 'non_git' }
  }
  const detail = gitRes.stderr.trim() || gitRes.errCode || gitRes.signal || `exit_${String(gitRes.status)}`
  return {
    state: 'git_error',
    reason: walk.sawGitMarker ? `git_marker_unresolvable:${detail}` : detail,
  }
}

export function findGitRepoTopLevel(cwd: string): string | null {
  const res = execGitCaptured(cwd, ['rev-parse', '--show-toplevel'], 5_000)
  return res.ok ? res.stdout.trim() || null : null
}

export function isGitWorktreeDirty(wtPath: string): boolean {
  const res = execGitCaptured(wtPath, ['status', '--porcelain=v1', '--ignored=matching', '-z', '-uall'], 5_000)
  return !res.ok || !isTransientNativeWorktreePorcelain(res.stdout).clean
}

/**
 * Check whether a worktree's HEAD commit is unmerged into the main repository's HEAD (I6).
 * In `share` (detached HEAD) mode, a worker can commit changes leaving porcelain clean;
 * deleting the worktree without proving its commit is reachable from main HEAD orphans work.
 */
export function hasUnmergedGitWorktreeCommits(repoTop: string, wtPath: string): boolean {
  const headRes = execGitCaptured(wtPath, ['rev-parse', 'HEAD'], 5_000)
  const wtHead = headRes.ok ? headRes.stdout.trim() : ''
  if (!wtHead) return true
  return !execGitCaptured(repoTop, ['merge-base', '--is-ancestor', wtHead, 'HEAD'], 5_000).ok
}

/**
 * List canonical realpaths of all git worktrees registered in `repoTop` via
 * `git worktree list --porcelain` (B1). Fails closed (returns empty Set) on error.
 */
export function listRegisteredGitWorktrees(repoTop: string): Set<string> {
  const registered = new Set<string>()
  const res = execGitCaptured(repoTop, ['worktree', 'list', '--porcelain'], 5_000)
  if (!res.ok) return registered
  for (const line of res.stdout.split('\n')) {
    if (!line.startsWith('worktree ')) continue
    const rawPath = line.slice('worktree '.length).trim()
    if (!rawPath) continue
    try { registered.add(realpathSync(rawPath)) } catch { registered.add(resolve(rawPath)) }
  }
  return registered
}

function listRegisteredGitWorktreeBranches(repoTop: string): Map<string, string> {
  const byPath = new Map<string, string>()
  const res = execGitCaptured(repoTop, ['worktree', 'list', '--porcelain'], 5_000)
  if (!res.ok) return byPath
  for (const block of res.stdout.split(/\n\n+/)) {
    const lines = block.split('\n')
    const wtLine = lines.find((l) => l.startsWith('worktree '))
    const brLine = lines.find((l) => l.startsWith('branch refs/heads/'))
    if (!wtLine || !brLine) continue
    const rawPath = wtLine.slice('worktree '.length).trim()
    const branch = brLine.slice('branch refs/heads/'.length).trim()
    if (!rawPath || !branch) continue
    try { byPath.set(realpathSync(rawPath), branch) } catch { byPath.set(resolve(rawPath), branch) }
  }
  return byPath
}

/**
 * Prove that `wtPath` is a real, registered linked git worktree of `repoTop` (B1):
 *   1. Not a symlink, is a directory, contains `.git`.
 *   2. Its canonical `realpath` is strictly in `git worktree list --porcelain` for `repoTop`
 *      and is NOT the main `repoTop` itself.
 *   3. `git -C <wtPath> rev-parse --show-toplevel` resolves strictly to `wtPath`'s own `realpath`
 *      (preventing an unregistered directory inside an ignored `.oc-swarm-worktrees/` from
 *      inheriting the parent repository's clean status).
 */
export function isRegisteredGitWorktree(
  repoTop: string,
  wtPath: string,
  registeredWorktrees?: ReadonlySet<string>,
): boolean {
  try {
    const st = lstatWithErrCode(wtPath).stat
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return false
    const realWt = realpathSync(wtPath)
    const realRepoTop = realpathSync(repoTop)
    if (realWt === realRepoTop) return false
    if (!existsSync(join(realWt, '.git'))) return false
    const registered = registeredWorktrees ?? listRegisteredGitWorktrees(repoTop)
    if (!registered.has(realWt)) return false
    const wtTop = findGitRepoTopLevel(realWt)
    if (!wtTop) return false
    return realpathSync(wtTop) === realWt
  } catch {
    return false
  }
}

export function isGitWorktreeUnsafeToDelete(
  repoTop: string,
  wtPath: string,
  registeredWorktrees?: ReadonlySet<string>,
): boolean {
  if (!isRegisteredGitWorktree(repoTop, wtPath, registeredWorktrees)) {
    return true
  }
  return isGitWorktreeDirty(wtPath) || hasUnmergedGitWorktreeCommits(repoTop, wtPath)
}

export function worktreePathForWorker(repoTop: string, swarmId: string, workerName: string): string {
  const wtBase = join(repoTop, '.oc-swarm-worktrees')
  const slug = `${swarmId.slice(0, 8)}-${workerName}`
  const wtPath = resolve(wtBase, slug)
  if (!wtPath.startsWith(`${resolve(wtBase)}/`)) {
    throw new Error(`SWARM_WORKTREE_CREATE_FAILED: invalid worktree path (${slug})`)
  }
  return wtPath
}

/**
 * When `workspace: "share"` is requested inside a confirmed non-Git workspace directory,
 * downgrade to `"inherit"` and log a structured warning. If `.git` is broken/unreachable
 * or Git probing errors (`git_error`), fail closed BEFORE recruiting any writer (B04).
 */
export function normalizeRemoteSwarmAddArgsForWorkspace(
  workspaceCwd: string,
  swarmId: string,
  args: Record<string, unknown>,
  log?: { warn?: (msg: string, fields?: Record<string, unknown>) => void },
): { args: Record<string, unknown>; fellBackFromShare: boolean } {
  if (args.workspace !== 'share') {
    return { args, fellBackFromShare: false }
  }
  const probe = probeGitWorkspaceState(workspaceCwd)
  if (probe.state === 'git_repo') {
    return { args, fellBackFromShare: false }
  }
  if (probe.state === 'git_error') {
    throw new Error(
      `SWARM_GIT_PROBE_FAILED: cannot verify git repository for isolated workspace (${workspaceCwd}): ${probe.reason}`,
    )
  }
  log?.warn?.('remote_swarm_share_workspace_fallback_inherit', {
    swarmId,
    workspaceCwd,
    requestedWorkspace: 'share',
    effectiveWorkspace: 'inherit',
    reason: 'workspace_not_git_repository',
  })
  return {
    args: { ...args, workspace: 'inherit' },
    fellBackFromShare: true,
  }
}

export function resolveWorkerWorkspaceForCwd(
  baseCwd: string,
  swarmId: string,
  workerName: string,
  mode: 'inherit' | 'share' | 'branch',
  log?: { warn?: (msg: string, fields?: Record<string, unknown>) => void },
): { mode: 'inherit' | 'share' | 'branch'; path: string; branch?: string; fellBackFromShare?: boolean } {
  if (mode === 'inherit') return { mode: 'inherit', path: baseCwd }
  const probe = probeGitWorkspaceState(baseCwd)
  if (probe.state === 'git_error') {
    throw new Error(
      `SWARM_GIT_PROBE_FAILED: cannot verify git repository for isolated workspace (${baseCwd}): ${probe.reason}`,
    )
  }
  if (mode === 'share' && probe.state === 'non_git') {
    log?.warn?.('remote_swarm_share_workspace_fallback_inherit', {
      swarmId,
      workerName,
      workspaceCwd: baseCwd,
      requestedWorkspace: 'share',
      effectiveWorkspace: 'inherit',
      reason: 'workspace_not_git_repository',
    })
    return { mode: 'inherit', path: baseCwd, fellBackFromShare: true }
  }
  return createWorkerGitWorktree(baseCwd, swarmId, workerName, mode)
}

export function createWorkerGitWorktree(
  baseCwd: string,
  swarmId: string,
  workerName: string,
  mode: 'share' | 'branch',
): { mode: 'share' | 'branch'; path: string; branch?: string } {
  const probe = probeGitWorkspaceState(baseCwd)
  if (probe.state === 'git_error') {
    throw new Error(
      `SWARM_GIT_PROBE_FAILED: cannot verify git repository (${baseCwd}): ${probe.reason}`,
    )
  }
  if (probe.state === 'non_git') {
    throw new Error(`SWARM_WORKTREE_CREATE_FAILED: workspace is not a git repository (${baseCwd})`)
  }
  const repoTop = probe.repoTop
  const wtBase = join(repoTop, '.oc-swarm-worktrees')
  ensurePrivateDir(wtBase)
  const slug = `${swarmId.slice(0, 8)}-${workerName}`
  const wtPath = worktreePathForWorker(repoTop, swarmId, workerName)
  try {
    if (existsSync(wtPath)) {
      if (isGitWorktreeUnsafeToDelete(repoTop, wtPath)) {
        throw new Error(`existing worktree has uncommitted or unmerged changes (${wtPath})`)
      }
      const rmRes = execGitCaptured(repoTop, ['worktree', 'remove', '--force', wtPath], 10_000)
      if (!rmRes.ok) throw new Error(rmRes.stderr.trim() || 'git worktree remove failed')
    }
    if (mode === 'branch') {
      const branchName = `swarm/${slug}-${Date.now().toString(36)}`
      const addRes = execGitCaptured(repoTop, ['worktree', 'add', '-b', branchName, wtPath, 'HEAD'], 15_000)
      if (!addRes.ok) throw new Error(addRes.stderr.trim() || 'git worktree add -b failed')
      return { mode: 'branch', path: wtPath, branch: branchName }
    }
    const detachRes = execGitCaptured(repoTop, ['worktree', 'add', '--detach', wtPath, 'HEAD'], 15_000)
    if (!detachRes.ok) throw new Error(detachRes.stderr.trim() || 'git worktree add --detach failed')
    return { mode: 'share', path: wtPath }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`SWARM_WORKTREE_CREATE_FAILED: ${detail}`)
  }
}

const SAFE_SWARM_BRANCH_RE = /^swarm\/[A-Za-z0-9._/-]{1,120}$/

function getCheckedOutBranch(wtPath: string): string | null {
  const res = execGitCaptured(wtPath, ['symbolic-ref', '--short', 'HEAD'], 3_000)
  return res.ok ? res.stdout.trim() || null : null
}

/**
 * B6 / P1-11: Delete a `swarm/*` branch ONLY when:
 *   1. It carries the trusted `swarm/` namespace (never user branches).
 *   2. When `expectedSwarmId` / `expectedMemberName` are supplied, the branch name proves
 *      ownership by that swarm (e.g. `swarm/<swarmId8>-<member>-<ts>`) rather than any
 *      unrelated `swarm/*` branch in the same repository.
 *   3. Its current commit OID is an ancestor of `repoTop` `HEAD` (`merge-base --is-ancestor`).
 *   4. `git branch -d` (non-force) succeeds.
 * Missing worktree directories NEVER bypass the ownership or merge-base proofs.
 */
function branchMatchesSwarmOwner(
  branchName: string,
  opts?: { expectedSwarmId?: string; expectedMemberName?: string },
): boolean {
  if (!SAFE_SWARM_BRANCH_RE.test(branchName)) return false
  if (branchName.includes('..') || branchName.includes('//') || branchName.endsWith('.lock')) {
    return false
  }
  const branchLower = branchName.toLowerCase()
  const expectedSwarmId = opts?.expectedSwarmId?.trim().toLowerCase()
  if (expectedSwarmId) {
    const swarmPrefix = expectedSwarmId.slice(0, 8)
    const matchesSwarm =
      branchLower.startsWith(`swarm/${swarmPrefix}-`) ||
      branchLower.startsWith(`swarm/${swarmPrefix}/`) ||
      branchLower.startsWith(`swarm/${expectedSwarmId}-`) ||
      branchLower.startsWith(`swarm/${expectedSwarmId}/`)
    if (!matchesSwarm) return false
  }
  const expectedMember = opts?.expectedMemberName?.trim().toLowerCase()
  if (expectedMember) {
    const matchesMember =
      branchLower.endsWith(`-${expectedMember}`) ||
      branchLower.includes(`-${expectedMember}-`) ||
      branchLower.endsWith(`/${expectedMember}`) ||
      branchLower.includes(`/${expectedMember}-`)
    if (!matchesMember) return false
  }
  return true
}

export function deleteMergedSwarmBranchIfSafe(
  repoTop: string,
  branchName: string | undefined,
  opts?: { expectedSwarmId?: string; expectedMemberName?: string },
): boolean {
  if (!branchName || !branchMatchesSwarmOwner(branchName, opts)) return false
  const fullRef = `refs/heads/${branchName}`
  return (
    execGitCaptured(repoTop, ['rev-parse', '--verify', `${fullRef}^{commit}`], 3_000).ok &&
    execGitCaptured(repoTop, ['merge-base', '--is-ancestor', fullRef, 'HEAD'], 3_000).ok &&
    execGitCaptured(repoTop, ['branch', '-d', branchName], 5_000).ok
  )
}

export function removeWorkerGitWorktree(
  baseCwd: string,
  wtPath: string | undefined,
  opts?: {
    forceDirty?: boolean
    branchName?: string
    registeredWorktrees?: ReadonlySet<string>
    expectedSwarmId?: string
    expectedMemberName?: string
  },
): { removed: boolean; branchDeleted?: boolean; preservedDirtyPath?: string } {
  if (!wtPath) return { removed: false }
  const repoTop = findGitRepoTopLevel(baseCwd)
  const wtBase = repoTop ? resolve(repoTop, '.oc-swarm-worktrees') : null
  const resolvedWt = resolve(wtPath)
  if (!wtBase || !resolvedWt.startsWith(`${wtBase}/`)) {
    return { removed: false }
  }
  const branchOwnershipOpts =
    opts?.expectedSwarmId || opts?.expectedMemberName
      ? {
          ...(opts.expectedSwarmId ? { expectedSwarmId: opts.expectedSwarmId } : {}),
          ...(opts.expectedMemberName ? { expectedMemberName: opts.expectedMemberName } : {}),
        }
      : undefined
  if (!existsSync(resolvedWt)) {
    const branchDeleted = opts?.branchName
      ? deleteMergedSwarmBranchIfSafe(repoTop!, opts.branchName, branchOwnershipOpts)
      : false
    return { removed: branchDeleted, branchDeleted }
  }
  // B1: Never remove symlinks or unregistered plain directories (no fs.rmSync fallback!).
  if (!isRegisteredGitWorktree(repoTop!, resolvedWt, opts?.registeredWorktrees)) {
    return { removed: false, preservedDirtyPath: resolvedWt }
  }
  if (!opts?.forceDirty && isGitWorktreeUnsafeToDelete(repoTop!, resolvedWt, opts?.registeredWorktrees)) {
    return { removed: false, preservedDirtyPath: resolvedWt }
  }
  // P1-11: Verify worktree path & checked-out branch ownership BEFORE removing either
  // the worktree directory or branch ref (stale roster must never delete another member's dir).
  const wtBaseName = resolvedWt.slice(wtBase.length + 1).toLowerCase()
  if (opts?.expectedSwarmId) {
    const expectedPrefix = `${opts.expectedSwarmId.slice(0, 8).toLowerCase()}-`
    if (!wtBaseName.startsWith(expectedPrefix)) {
      return { removed: false, preservedDirtyPath: resolvedWt }
    }
    if (opts.expectedMemberName) {
      const expectedSlug = `${expectedPrefix}${opts.expectedMemberName.trim().toLowerCase()}`
      if (wtBaseName !== expectedSlug) {
        return { removed: false, preservedDirtyPath: resolvedWt }
      }
    }
  }
  const actualBranch = getCheckedOutBranch(resolvedWt)
  if (opts?.branchName && actualBranch !== opts.branchName) {
    return { removed: false, preservedDirtyPath: resolvedWt }
  }
  if (actualBranch && branchOwnershipOpts && !branchMatchesSwarmOwner(actualBranch, branchOwnershipOpts)) {
    return { removed: false, preservedDirtyPath: resolvedWt }
  }
  const branchToDelete = actualBranch ?? undefined
  if (!execGitCaptured(repoTop!, ['worktree', 'remove', '--force', resolvedWt], 10_000).ok) {
    // B1: Fail closed when git refuses worktree removal — never fallback to recursive fs.rmSync.
    return { removed: false, preservedDirtyPath: resolvedWt }
  }
  const branchDeleted = branchToDelete
    ? deleteMergedSwarmBranchIfSafe(repoTop!, branchToDelete, branchOwnershipOpts)
    : false
  return { removed: true, branchDeleted }
}

export interface ReconcileRemoteSwarmOptions {
  rootBase?: string
  /** Optional workspace/repo directories whose `.oc-swarm-worktrees` should also be scanned for clean orphans. */
  workspaceRoots?: readonly string[]
  /** Active swarmIds that must NOT be reconciled as dead or have worktrees pruned. */
  activeSwarmIds?: ReadonlySet<string>
  /** Optional predicate returning true when a persisted swarm belongs to an archived session. */
  isSessionArchived?: (info: {
    slot: string
    swarmId: string
    sessionKey?: string
    membersPath: string
  }) => boolean | Promise<boolean>
  log?: {
    info?: (msg: string, fields?: Record<string, unknown>) => void
    warn?: (msg: string, fields?: Record<string, unknown>) => void
  }
}

export interface ReconcileRemoteSwarmResult {
  reconciledSwarms: number
  reconciledMembers: number
  cleanedWorktrees: string[]
  preservedDirtyWorktrees: string[]
  corruptRosters: number
}

function lstatSafe(p: string) {
  try {
    return lstatSync(p)
  } catch {
    return null
  }
}

function inferRepoTopFromWorktreePath(wtPath: string): string | null {
  const resolved = resolve(wtPath)
  const parent = dirname(resolved)
  if (parent.endsWith('/.oc-swarm-worktrees')) {
    return findGitRepoTopLevel(dirname(parent))
  }
  return null
}

/**
 * Boot-time self-healing for on-disk Remote Swarm state:
 *   1. Transitions stale non-killed `RUNNING` members left on disk from prior crashes to `STOPPED`.
 *   2. Never overwrites corrupt/unreadable `members.json` (fail-closed, logs warning).
 *   3. Safely prunes CLEAN `.oc-swarm-worktrees` belonging to archived sessions, killed members,
 *      or orphaned worktree directories whose swarm no longer exists on disk. Dirty or unmerged
 *      worktrees are NEVER deleted.
 */
export async function reconcileRemoteSwarmOnBoot(
  opts: ReconcileRemoteSwarmOptions = {},
): Promise<ReconcileRemoteSwarmResult> {
  const rootBase = opts.rootBase ?? antigravityRoot()
  const remoteBase = join(rootBase, 'remote-swarm')
  const result: ReconcileRemoteSwarmResult = {
    reconciledSwarms: 0,
    reconciledMembers: 0,
    cleanedWorktrees: [],
    preservedDirtyWorktrees: [],
    corruptRosters: 0,
  }

  const candidateRepoTops = new Set<string>()
  for (const wsRoot of opts.workspaceRoots ?? []) {
    if (!wsRoot) continue
    const top = findGitRepoTopLevel(wsRoot)
    if (top) candidateRepoTops.add(top)
  }

  // Track swarm prefixes still alive/non-archived so orphan scan never touches active worktrees.
  const retainedSwarmPrefixes = new Set<string>()
  for (const activeId of opts.activeSwarmIds ?? []) {
    if (activeId.length >= 8) retainedSwarmPrefixes.add(activeId.slice(0, 8).toLowerCase())
  }
  const seenWorktrees = new Set<string>()

  const remoteStat = lstatSafe(remoteBase)
  if (remoteStat && !remoteStat.isSymbolicLink() && remoteStat.isDirectory()) {
    let slotEntries: string[] = []
    try {
      slotEntries = readdirSync(remoteBase)
    } catch {
      slotEntries = []
    }

    for (const slot of slotEntries) {
      if (!SLOT_DIR_RE.test(slot)) continue
      const slotDir = join(remoteBase, slot)
      const slotStat = lstatSafe(slotDir)
      if (!slotStat || slotStat.isSymbolicLink() || !slotStat.isDirectory()) continue
      const brainDir = join(slotDir, 'brain')
      const brainStat = lstatSafe(brainDir)
      if (!brainStat || brainStat.isSymbolicLink() || !brainStat.isDirectory()) continue

      let convEntries: string[] = []
      try {
        convEntries = readdirSync(brainDir)
      } catch {
        continue
      }

      for (const swarmId of convEntries) {
        if (!SWARM_UUID_RE.test(swarmId)) continue
        if (opts.activeSwarmIds?.has(swarmId)) continue
        const swarmDir = join(brainDir, swarmId, '.system_generated', 'swarm')
        const membersPath = join(swarmDir, 'members.json')
        const membersStat = lstatSafe(membersPath)
        if (!membersStat || membersStat.isSymbolicLink() || !membersStat.isFile()) continue

        const location: RemoteSwarmLocation = { brainDir, swarmId, swarmDir }
        let rosterSnapshot: ReturnType<typeof readRosterStrict> = null
        let flippedInThisSwarm = 0

        try {
          rosterSnapshot = await withAsyncSwarmFileLock(location, '.roster.lock', () => {
            const roster = readRosterStrict(location)
            if (!roster) return null
            let changed = false
            for (const member of Object.values(roster.members)) {
              if (!member.killed && String(member.phase).toUpperCase() === 'RUNNING') {
                member.phase = 'STOPPED'
                changed = true
                flippedInThisSwarm += 1
              }
            }
            if (roster.pending_adds && Object.keys(roster.pending_adds).length > 0) {
              delete roster.pending_adds
              changed = true
            }
            if (changed) {
              atomicWriteJson(membersPath, roster)
            }
            return roster
          })
        } catch (err) {
          result.corruptRosters += 1
          opts.log?.warn?.('remote swarm boot reconcile skipped unreadable roster', {
            swarmId,
            error: err instanceof Error ? err.message : String(err),
          })
          // Retain prefix conservatively so orphan scanner never deletes worktrees of an unreadable roster.
          retainedSwarmPrefixes.add(swarmId.slice(0, 8).toLowerCase())
          continue
        }

        if (!rosterSnapshot) continue
        if (flippedInThisSwarm > 0) {
          result.reconciledSwarms += 1
          result.reconciledMembers += flippedInThisSwarm
        }

        if (rosterSnapshot.workspace_cwd) {
          const top = findGitRepoTopLevel(rosterSnapshot.workspace_cwd)
          if (top) candidateRepoTops.add(top)
        }

        const archived = Boolean(
          await opts.isSessionArchived?.({
            slot,
            swarmId,
            sessionKey: rosterSnapshot.session_key,
            membersPath,
          }),
        )

        if (!archived) {
          retainedSwarmPrefixes.add(swarmId.slice(0, 8).toLowerCase())
        }

        for (const [memberName, member] of Object.entries(rosterSnapshot.members)) {
          const wtPath = member.workspace?.path
          if (!wtPath || member.workspace?.mode === 'inherit') continue
          const repoTop =
            (rosterSnapshot.workspace_cwd ? findGitRepoTopLevel(rosterSnapshot.workspace_cwd) : null) ??
            inferRepoTopFromWorktreePath(wtPath)
          if (repoTop) candidateRepoTops.add(repoTop)

          if ((archived || member.killed) && repoTop) {
            const resolvedWt = resolve(wtPath)
            seenWorktrees.add(resolvedWt)
            const wtExisted = existsSync(resolvedWt)
            if (!wtExisted && !member.workspace?.branch) continue
            const wtRes = removeWorkerGitWorktree(repoTop, resolvedWt, {
              forceDirty: false,
              ...(member.workspace?.branch ? { branchName: member.workspace.branch } : {}),
              expectedSwarmId: swarmId,
              expectedMemberName: memberName,
            })
            if (wtRes.removed && (wtExisted || wtRes.branchDeleted === true) && !existsSync(resolvedWt)) {
              result.cleanedWorktrees.push(resolvedWt)
            } else if (wtRes.preservedDirtyPath) {
              result.preservedDirtyWorktrees.push(wtRes.preservedDirtyPath)
            }
          }
        }
      }
    }
  }

  // Scan discovered repo `.oc-swarm-worktrees` for true orphan directories whose swarm prefix is
  // neither active nor retained by a non-archived on-disk roster.
  // B1: Verify every candidate against `git worktree list --porcelain` and its own toplevel.
  for (const repoTop of candidateRepoTops) {
    const wtBase = join(repoTop, '.oc-swarm-worktrees')
    const baseStat = lstatSafe(wtBase)
    if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) continue
    const registeredWorktrees = listRegisteredGitWorktrees(repoTop)
    const registeredBranches = listRegisteredGitWorktreeBranches(repoTop)
    let entries: string[] = []
    try {
      entries = readdirSync(wtBase)
    } catch {
      continue
    }
    let prunedAny = false
    for (const entry of entries) {
      const m = /^([0-9a-f]{8})-([a-z0-9][a-z0-9_-]*)$/i.exec(entry)
      if (!m) continue
      const prefix = m[1]!.toLowerCase()
      const inferredMember = m[2]!.toLowerCase()
      if (retainedSwarmPrefixes.has(prefix)) continue
      const wtPath = resolve(wtBase, entry)
      if (seenWorktrees.has(wtPath)) continue
      seenWorktrees.add(wtPath)
      let realCandidate = wtPath
      try {
        realCandidate = realpathSync(wtPath)
      } catch {
        /* keep resolved */
      }
      const detectedBranch = registeredBranches.get(realCandidate) ?? registeredBranches.get(wtPath)
      const wtRes = removeWorkerGitWorktree(repoTop, wtPath, {
        forceDirty: false,
        registeredWorktrees,
        expectedSwarmId: prefix,
        expectedMemberName: inferredMember,
        ...(detectedBranch && /^swarm\//i.test(detectedBranch) ? { branchName: detectedBranch } : {}),
      })
      if (wtRes.removed) {
        result.cleanedWorktrees.push(wtPath)
        prunedAny = true
      } else if (wtRes.preservedDirtyPath) {
        result.preservedDirtyWorktrees.push(wtRes.preservedDirtyPath)
      }
    }
    if (prunedAny) {
      void execGitCaptured(repoTop, ['worktree', 'prune'], 5_000)
    }
  }

  if (
    result.reconciledMembers > 0 ||
    result.cleanedWorktrees.length > 0 ||
    result.corruptRosters > 0
  ) {
    opts.log?.info?.('remote_swarm_boot_reconcile', {
      reconciledSwarms: result.reconciledSwarms,
      reconciledMembers: result.reconciledMembers,
      cleanedWorktrees: result.cleanedWorktrees.length,
      preservedDirtyWorktrees: result.preservedDirtyWorktrees.length,
      corruptRosters: result.corruptRosters,
    })
  }

  return result
}

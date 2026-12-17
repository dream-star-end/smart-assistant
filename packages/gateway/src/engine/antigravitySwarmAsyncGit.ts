/**
 * Deadline-governed async Git & filesystem primitives for native Swarm turn-end cleanup
 * and remote worker dirty-worktree probing (OCV5-945 R13-B5 / R14-B3 / R14-B4 / R15-B4).
 *
 * Architecture invariants (`gateway-engines` L2):
 *   - Zero `syncIo`, zero `process.env`, zero `node:crypto`, zero `emptyCatch`, zero `typeEscape`.
 */
import { spawn } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import {
  type FileHandle,
  lstat as fsLstat,
  open as fsOpen,
  readdir as fsReaddir,
  realpath as fsRealpath,
  rename as fsRename,
  rm as fsRm,
  unlink as fsUnlink,
  writeFile as fsWriteFile,
} from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isTransientNativeWorktreePorcelain } from './antigravitySwarmCleanup.js'

export interface AsyncCleanupFsOps {
  readonly lstat: typeof fsLstat
  readonly open: typeof fsOpen
  readonly readdir: typeof fsReaddir
  readonly realpath: typeof fsRealpath
  readonly rename: typeof fsRename
  readonly rm: typeof fsRm
  readonly unlink: typeof fsUnlink
  readonly writeFile: typeof fsWriteFile
}

export const DEFAULT_ASYNC_CLEANUP_FS_OPS: AsyncCleanupFsOps = {
  lstat: fsLstat,
  open: fsOpen,
  readdir: fsReaddir,
  realpath: fsRealpath,
  rename: fsRename,
  rm: fsRm,
  unlink: fsUnlink,
  writeFile: fsWriteFile,
}

export interface CleanupDeadlineContext {
  readonly deadlineAtMs: number
  readonly signal: AbortSignal
  readonly fsOps: AsyncCleanupFsOps
  cancelled: boolean
  abort: () => void
}

export function createCleanupDeadlineContext(
  budgetMs: number,
  fsOverrides?: Partial<AsyncCleanupFsOps>,
): CleanupDeadlineContext {
  const ac = new AbortController()
  const ctx: CleanupDeadlineContext = {
    deadlineAtMs: Date.now() + Math.max(20, budgetMs),
    signal: ac.signal,
    fsOps: fsOverrides ? { ...DEFAULT_ASYNC_CLEANUP_FS_OPS, ...fsOverrides } : DEFAULT_ASYNC_CLEANUP_FS_OPS,
    cancelled: false,
    abort: () => {
      ctx.cancelled = true
      if (!ac.signal.aborted) ac.abort()
    },
  }
  return ctx
}

export function isCleanupExpired(ctx: CleanupDeadlineContext): boolean {
  return ctx.cancelled || ctx.signal.aborted || Date.now() >= ctx.deadlineAtMs
}

export async function runWithHardCleanupBudget<T>(
  ctx: CleanupDeadlineContext,
  fallbackValue: T,
  work: () => Promise<T>,
): Promise<T> {
  const remaining = Math.max(1, ctx.deadlineAtMs - Date.now())
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeoutPromise = new Promise<T>((resolveTimeout) => {
    timer = setTimeout(() => {
      ctx.abort()
      resolveTimeout(fallbackValue)
    }, remaining)
    timer.unref?.()
  })
  try {
    return await Promise.race([
      work().catch(() => {
        // best-effort: cleanup deadline wrapper falls back to fallbackValue when async probe fails
        return fallbackValue
      }),
      timeoutPromise,
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

export async function tryLstatAsync(
  targetPath: string,
  ctx?: CleanupDeadlineContext,
) {
  if (ctx && isCleanupExpired(ctx)) return null
  const fn = ctx ? ctx.fsOps.lstat : fsLstat
  try {
    const st = await fn(targetPath)
    return ctx && isCleanupExpired(ctx) ? null : st
  } catch {
    // best-effort: stat probe returns null on ENOENT/permission error or expired deadline
    return null
  }
}

export async function tryRealpathAsync(
  targetPath: string,
  ctx?: CleanupDeadlineContext,
): Promise<string | null> {
  if (ctx && isCleanupExpired(ctx)) return null
  const fn = ctx ? ctx.fsOps.realpath : fsRealpath
  try {
    const rp = await fn(targetPath)
    return ctx && isCleanupExpired(ctx) ? null : rp
  } catch {
    // best-effort: realpath probe returns null when target does not exist or cannot be resolved
    return null
  }
}

export async function verifySymlinkFreeDirChainAsync(
  rootDir: string,
  segments: readonly string[],
  ctx?: CleanupDeadlineContext,
): Promise<string | null> {
  const rootStat = await tryLstatAsync(rootDir, ctx)
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null
  let cur = rootDir
  for (const seg of segments) {
    if (ctx && isCleanupExpired(ctx)) return null
    cur = join(cur, seg)
    const st = await tryLstatAsync(cur, ctx)
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return null
  }
  return cur
}

export interface AsyncGitResult {
  readonly ok: boolean
  readonly stdout: string
  readonly timedOut: boolean
}

function bindAbortKill(signal: AbortSignal | undefined, onAbortKill: () => void): () => void {
  if (!signal) return () => {}
  if (signal.aborted) {
    onAbortKill()
    return () => {}
  }
  signal.addEventListener('abort', onAbortKill, { once: true })
  return () => signal.removeEventListener('abort', onAbortKill)
}

export function runGitAsyncWithDeadline(
  gitBin: string,
  cwd: string,
  args: readonly string[],
  deadlineAtMs: number,
  maxCallMs = 3_000,
  signal?: AbortSignal,
): Promise<AsyncGitResult> {
  const remaining = deadlineAtMs - Date.now()
  if (signal?.aborted || remaining <= 10) {
    return Promise.resolve({ ok: false, stdout: '', timedOut: true })
  }
  const timeoutMs = Math.max(10, Math.min(remaining, maxCallMs))
  return new Promise<AsyncGitResult>((resolveGit) => {
    let settled = false
    let timedOut = false
    const chunks: Buffer[] = []
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(gitBin, ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'ignore'] })
    } catch {
      // best-effort: treat git spawn failure as non-ok result so caller falls back safely
      resolveGit({ ok: false, stdout: '', timedOut: false })
      return
    }
    let unbindAbort = () => {}
    const finish = (res: AsyncGitResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unbindAbort()
      resolveGit(res)
    }
    const abortOrTimeout = () => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {
        // best-effort: git subprocess may have already exited before deadline kill
      }
      finish({ ok: false, stdout: '', timedOut: true })
    }
    const timer = setTimeout(abortOrTimeout, timeoutMs)
    timer.unref?.()
    unbindAbort = bindAbortKill(signal, abortOrTimeout)
    child.stdout?.on('data', (c: Buffer) => chunks.push(c))
    child.once('error', () => finish({ ok: false, stdout: '', timedOut }))
    child.once('close', (code, sig) => {
      const stdout = Buffer.concat(chunks).toString('utf8')
      finish({ ok: !timedOut && code === 0 && sig === null, stdout, timedOut })
    })
  })
}

export async function probeGitWorktreeDirtyAsync(
  wtPath: string,
  opts?: { signal?: AbortSignal; timeoutMs?: number; gitBin?: string },
): Promise<{ ok: boolean; dirty: boolean }> {
  const timeoutMs = Math.max(20, opts?.timeoutMs ?? 2_500)
  const res = await runGitAsyncWithDeadline(
    opts?.gitBin || 'git',
    wtPath,
    ['status', '--porcelain=v1', '--ignored=matching', '-z', '-uall'],
    Date.now() + timeoutMs,
    timeoutMs,
    opts?.signal,
  )
  if (!res.ok) return { ok: false, dirty: true }
  return { ok: true, dirty: !isTransientNativeWorktreePorcelain(res.stdout).clean }
}

export interface WorktreeHeadLockHandle {
  readonly fh: FileHandle
  readonly headLockPath: string
  readonly wtGitDir: string
}

export async function acquireWorktreeHeadLockAsync(
  ctx: CleanupDeadlineContext,
  gitBin: string,
  realWt: string,
  commonGitDir: string,
): Promise<WorktreeHeadLockHandle | null> {
  if (isCleanupExpired(ctx)) return null
  const gdRes = await runGitAsyncWithDeadline(
    gitBin, realWt, ['rev-parse', '--git-dir'], ctx.deadlineAtMs, 2_000, ctx.signal,
  )
  if (!gdRes.ok || !gdRes.stdout.trim() || isCleanupExpired(ctx)) return null
  const wtGitDir = await tryRealpathAsync(resolve(realWt, gdRes.stdout.trim()), ctx)
  if (!wtGitDir || !wtGitDir.startsWith(`${commonGitDir}/worktrees/`)) return null
  if (await tryLstatAsync(join(wtGitDir, 'locked'), ctx)) return null
  if (isCleanupExpired(ctx)) return null
  const headLockPath = join(wtGitDir, 'HEAD.lock')
  try {
    const flags =
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      fsConstants.O_WRONLY |
      (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
    const fh = await ctx.fsOps.open(headLockPath, flags, 0o600)
    if (isCleanupExpired(ctx)) {
      await releaseWorktreeHeadLockAsync(ctx, { fh, headLockPath, wtGitDir })
      return null
    }
    return { fh, headLockPath, wtGitDir }
  } catch {
    // best-effort: return null if HEAD.lock already exists or cannot be opened exclusively
    return null
  }
}

export async function releaseWorktreeHeadLockAsync(
  ctx: CleanupDeadlineContext,
  lock: WorktreeHeadLockHandle,
): Promise<void> {
  let sameInode = false
  try {
    const [fdSt, pathSt] = await Promise.all([
      lock.fh.stat(),
      ctx.fsOps.lstat(lock.headLockPath).catch(() => null),
    ])
    sameInode = Boolean(pathSt && fdSt.dev === pathSt.dev && fdSt.ino === pathSt.ino)
  } catch {
    // best-effort: skip inode check if HEAD.lock vanished before release
  }
  // best-effort: close HEAD.lock handle during lock release
  await lock.fh.close().catch(() => {})
  if (sameInode) {
    // best-effort: HEAD.lock may already be unlinked concurrently during release
    await ctx.fsOps.unlink(lock.headLockPath).catch(() => {})
  }
}

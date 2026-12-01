/**
 * Non-blocking async turn-end native swarm member convergence & Git worktree hygiene
 * (OCV5-945 R13-B5 / R14-B3 / R15-B4).
 *
 * Governs the ENTIRE turn-end pipeline (roster discovery, ghost sibling scan, atomic
 * `members.json` convergence write, and `HEAD.lock`-protected Git worktree sweep) under a
 * single hard deadline (`default 2000ms`). Once expired, the turn settles immediately and
 * cancelled tasks are strictly barred from performing late roster writes or worktree removals.
 *
 * Architecture invariants (`gateway-engines` L2):
 *   - Zero `syncIo`, zero `process.env`, zero `node:crypto`, zero `emptyCatch`, zero `typeEscape`.
 */
import { constants as fsConstants } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import {
  type AsyncCleanupFsOps,
  type CleanupDeadlineContext,
  acquireWorktreeHeadLockAsync,
  createCleanupDeadlineContext,
  isCleanupExpired,
  probeGitWorktreeDirtyAsync,
  releaseWorktreeHeadLockAsync,
  runGitAsyncWithDeadline,
  runWithHardCleanupBudget,
  tryLstatAsync,
  tryRealpathAsync,
  verifySymlinkFreeDirChainAsync,
} from './antigravitySwarmAsyncGit.js'
import {
  type ExpectedNativeRepoContext,
  MAX_PRESERVED_DIRTY_WORKTREES,
  convergeOrphanChildMembers,
  extractLocalGhostSignal,
  extractOwnedChildConvIds,
  formatPreservedWorktreeName,
  isTransientNativeWorktreePorcelain,
  resolveCandidateWorktreePath,
  verifyNativeWorktreeOwnership,
} from './antigravitySwarmCleanup.js'
import { CONVERSATION_ID_RE, recordOf } from './antigravitySwarmTelemetry.js'

export { probeGitWorktreeDirtyAsync }

export const DEFAULT_TURN_END_CLEANUP_BUDGET_MS = 2_000
const DEFAULT_ASYNC_GIT_CONCURRENCY = 3
const MAX_ROSTER_BYTES = 512 * 1024

const nativeRosterWriteQueues = new Map<string, Promise<void>>()
let nextNativeRosterTmpSeq = 0

function nativeRosterWriteLockKey(brainDir: string, conversationId: string): string {
  return `${resolve(brainDir)}\0${conversationId.trim().toLowerCase()}`
}

/**
 * Serialize all native `members.json` commits for the same `(brainDir, conversationId)` across
 * turns so an in-flight delayed `rename` after budget expiry finishes before any newer turn can
 * commit its own roster update.
 */
export async function withSerializedNativeRosterWriteLock<T>(
  brainDir: string,
  conversationId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = nativeRosterWriteLockKey(brainDir, conversationId)
  const prev = nativeRosterWriteQueues.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate
  })
  const chained = prev.catch((err) => { void err }).then(() => gate)
  nativeRosterWriteQueues.set(key, chained)
  await prev.catch((err) => { void err })
  try {
    return await fn()
  } finally {
    release()
    if (nativeRosterWriteQueues.get(key) === chained) {
      nativeRosterWriteQueues.delete(key)
    }
  }
}

export async function awaitPendingNativeRosterWriteAsync(
  brainDir: string,
  conversationId: string | null | undefined,
): Promise<void> {
  if (!conversationId) return
  const pending = nativeRosterWriteQueues.get(nativeRosterWriteLockKey(brainDir, conversationId))
  if (pending) await pending.catch((err) => { void err })
}

export interface AsyncNativeSwarmCleanupOptions {
  readonly allowRemove?: boolean
  readonly totalBudgetMs?: number
  readonly maxConcurrency?: number
  readonly gitBin?: string
  readonly fsOpsForTests?: Partial<AsyncCleanupFsOps>
  readonly onBeforeAcquireHeadLockForTests?: (realWt: string) => Promise<void> | void
  readonly onWhileHoldingHeadLockForTests?: (
    realWt: string,
    headLockPath: string,
  ) => Promise<void> | void
}

async function readVerifiedRegularRosterTextAsync(
  ctx: CleanupDeadlineContext,
  fullPath: string,
  expectedDev: number,
  expectedIno: number,
): Promise<string | null> {
  let fh: FileHandle | null = null
  try {
    const flags =
      fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
    fh = await ctx.fsOps.open(fullPath, flags)
    if (isCleanupExpired(ctx)) return null
    const fst = await fh.stat()
    if (!fst.isFile() || fst.dev !== expectedDev || fst.ino !== expectedIno) return null
    if (fst.size <= 0 || fst.size > MAX_ROSTER_BYTES || isCleanupExpired(ctx)) return null
    const raw = await fh.readFile({ encoding: 'utf8' })
    return isCleanupExpired(ctx) ? null : raw
  } catch (err) {
    void err
    return null
  } finally {
    if (fh !== null) {
      await fh.close().catch((e) => { void e })
    }
  }
}

async function readSafeNativeRosterAsync(
  ctx: CleanupDeadlineContext,
  brainDir: string,
  conversationId: string,
): Promise<{ roster: Record<string, unknown>; membersPath: string } | null> {
  if (!CONVERSATION_ID_RE.test(conversationId) || isCleanupExpired(ctx)) return null
  const swarmDir = await verifySymlinkFreeDirChainAsync(
    brainDir,
    [conversationId, '.system_generated', 'swarm'],
    ctx,
  )
  if (!swarmDir) return null
  const fullPath = join(swarmDir, 'members.json')
  const leafStat = await tryLstatAsync(fullPath, ctx)
  if (!leafStat || leafStat.isSymbolicLink() || !leafStat.isFile()) return null
  const raw = await readVerifiedRegularRosterTextAsync(ctx, fullPath, leafStat.dev, leafStat.ino)
  if (!raw) return null
  try {
    const roster = recordOf(JSON.parse(raw) as unknown)
    return roster ? { roster, membersPath: fullPath } : null
  } catch (err) {
    void err
    return null
  }
}

interface OwnedOrphanMemberSnapshot {
  readonly conversationId: string
  readonly workspace: string
  readonly role: string
}

function readMemberIdentityString(rec: Record<string, unknown>, key: string): string {
  const val = rec[key]
  return typeof val === 'string' ? val.trim() : ''
}

function snapshotOwnedOrphanCandidates(
  members: Record<string, unknown>,
  convergedNames: readonly string[],
): Map<string, OwnedOrphanMemberSnapshot> {
  const owned = new Map<string, OwnedOrphanMemberSnapshot>()
  for (const name of convergedNames) {
    const rec = recordOf(members[name])
    if (!rec) continue
    owned.set(name, {
      conversationId:
        readMemberIdentityString(rec, 'conversation_id') || readMemberIdentityString(rec, 'conversationId'),
      workspace: readMemberIdentityString(rec, 'workspace'),
      role: readMemberIdentityString(rec, 'role').toLowerCase(),
    })
  }
  return owned
}

function convergeOwnedOrphanMembersInPlace(
  currentMembers: Record<string, unknown>,
  owned: ReadonlyMap<string, OwnedOrphanMemberSnapshot>,
): string[] {
  const subset: Record<string, unknown> = {}
  for (const [name, expected] of owned.entries()) {
    const rec = recordOf(currentMembers[name])
    if (!rec || rec.killed === true) continue
    const curConv =
      readMemberIdentityString(rec, 'conversation_id') || readMemberIdentityString(rec, 'conversationId')
    const curWs = readMemberIdentityString(rec, 'workspace')
    const curRole = readMemberIdentityString(rec, 'role').toLowerCase()
    if (curConv !== expected.conversationId || curWs !== expected.workspace || curRole !== expected.role) {
      continue
    }
    subset[name] = rec
  }
  return convergeOrphanChildMembers(subset)
}

async function commitConvergedNativeRosterSerializedAsync(
  ctx: CleanupDeadlineContext,
  brainDir: string,
  conversationId: string,
  owned: ReadonlyMap<string, OwnedOrphanMemberSnapshot>,
): Promise<{ ok: boolean; reconciledMembers: string[]; latestMembers: Record<string, unknown> | null }> {
  if (owned.size === 0 || isCleanupExpired(ctx)) {
    return { ok: false, reconciledMembers: [], latestMembers: null }
  }
  return withSerializedNativeRosterWriteLock(brainDir, conversationId, async () => {
    if (isCleanupExpired(ctx)) return { ok: false, reconciledMembers: [], latestMembers: null }
    const fresh = await readSafeNativeRosterAsync(ctx, brainDir, conversationId)
    const freshMembers = recordOf(fresh?.roster.members)
    if (!fresh || !freshMembers || isCleanupExpired(ctx)) {
      return { ok: false, reconciledMembers: [], latestMembers: null }
    }
    const runtimeRaw =
      typeof fresh.roster.runtime === 'string' ? fresh.roster.runtime.trim().toLowerCase() : ''
    if (runtimeRaw === 'remote' || extractLocalGhostSignal(conversationId, fresh.roster)) {
      return { ok: false, reconciledMembers: [], latestMembers: null }
    }
    const converged = convergeOwnedOrphanMembersInPlace(freshMembers, owned)
    if (converged.length === 0) {
      return { ok: true, reconciledMembers: [], latestMembers: freshMembers }
    }
    const swarmDir = await verifySymlinkFreeDirChainAsync(
      brainDir,
      [conversationId, '.system_generated', 'swarm'],
      ctx,
    )
    if (!swarmDir || dirname(fresh.membersPath) !== swarmDir || isCleanupExpired(ctx)) {
      return { ok: false, reconciledMembers: [], latestMembers: freshMembers }
    }
    const leafStat = await tryLstatAsync(fresh.membersPath, ctx)
    if (!leafStat || leafStat.isSymbolicLink() || !leafStat.isFile() || isCleanupExpired(ctx)) {
      return { ok: false, reconciledMembers: [], latestMembers: freshMembers }
    }
    nextNativeRosterTmpSeq += 1
    const tmpPath = join(
      swarmDir,
      `.members.${process.pid}.${Date.now().toString(36)}.${nextNativeRosterTmpSeq}.tmp`,
    )
    try {
      await ctx.fsOps.writeFile(tmpPath, `${JSON.stringify(fresh.roster, null, 2)}\n`, { mode: 0o600 })
      if (isCleanupExpired(ctx)) {
        await ctx.fsOps.unlink(tmpPath).catch((e) => { void e })
        return { ok: false, reconciledMembers: [], latestMembers: freshMembers }
      }
      // Once rename starts, the serialized lock stays held until rename settles even if the
      // caller's budget expires, preventing a late rename from clobbering any newer turn's write.
      await ctx.fsOps.rename(tmpPath, fresh.membersPath)
      return { ok: true, reconciledMembers: converged, latestMembers: freshMembers }
    } catch (err) {
      void err
      await ctx.fsOps.unlink(tmpPath).catch((e) => { void e })
      return { ok: false, reconciledMembers: [], latestMembers: freshMembers }
    }
  })
}

async function isGhostRosterAsync(
  ctx: CleanupDeadlineContext,
  brainDir: string,
  conversationId: string,
  roster: Record<string, unknown>,
): Promise<boolean> {
  if (extractLocalGhostSignal(conversationId, roster)) return true
  if (isCleanupExpired(ctx)) return true
  let entries: string[]
  try {
    entries = await ctx.fsOps.readdir(brainDir)
  } catch (err) {
    void err
    return isCleanupExpired(ctx)
  }
  const targetLower = conversationId.trim().toLowerCase()
  for (const entry of entries) {
    if (isCleanupExpired(ctx)) return true
    if (!CONVERSATION_ID_RE.test(entry) || entry.toLowerCase() === targetLower) continue
    const sibling = await readSafeNativeRosterAsync(ctx, brainDir, entry)
    if (sibling && extractOwnedChildConvIds(entry, sibling.roster).has(targetLower)) return true
  }
  return isCleanupExpired(ctx)
}

async function resolveExpectedRepoWithWorktreesAsync(
  ctx: CleanupDeadlineContext,
  gitBin: string,
  dir: string,
): Promise<{
  ctx: ExpectedNativeRepoContext | null
  registeredBranches: Map<string, string | null>
  timedOut: boolean
}> {
  if (isCleanupExpired(ctx)) {
    return { ctx: null, registeredBranches: new Map(), timedOut: true }
  }
  const [topRes, commonRes] = await Promise.all([
    runGitAsyncWithDeadline(gitBin, dir, ['rev-parse', '--show-toplevel'], ctx.deadlineAtMs, 2_500, ctx.signal),
    runGitAsyncWithDeadline(gitBin, dir, ['rev-parse', '--git-common-dir'], ctx.deadlineAtMs, 2_500, ctx.signal),
  ])
  if (topRes.timedOut || commonRes.timedOut || isCleanupExpired(ctx)) {
    return { ctx: null, registeredBranches: new Map(), timedOut: true }
  }
  const topRaw = topRes.ok ? topRes.stdout.trim() : ''
  const commonRaw = commonRes.ok ? commonRes.stdout.trim() : ''
  if (!topRaw || !commonRaw) return { ctx: null, registeredBranches: new Map(), timedOut: false }
  const [coordinatorTopLevel, commonGitDir] = await Promise.all([
    tryRealpathAsync(resolve(dir, topRaw), ctx),
    tryRealpathAsync(resolve(dir, commonRaw), ctx),
  ])
  if (!coordinatorTopLevel || !commonGitDir) {
    return { ctx: null, registeredBranches: new Map(), timedOut: isCleanupExpired(ctx) }
  }
  const repoTop = dirname(commonGitDir)
  const listRes = await runGitAsyncWithDeadline(
    gitBin, repoTop, ['worktree', 'list', '--porcelain'], ctx.deadlineAtMs, 3_000, ctx.signal,
  )
  if (listRes.timedOut || isCleanupExpired(ctx)) {
    return { ctx: { commonGitDir, coordinatorTopLevel }, registeredBranches: new Map(), timedOut: true }
  }
  const registeredBranches = new Map<string, string | null>()
  if (listRes.ok) {
    const blocks = listRes.stdout.split(/\n\n+/)
    for (let i = 1; i < blocks.length; i += 1) {
      if (isCleanupExpired(ctx)) break
      const lines = blocks[i]!.split('\n')
      const wtLine = lines.find((l) => l.startsWith('worktree '))
      if (!wtLine) continue
      const rawEntry = wtLine.slice('worktree '.length).trim()
      const entryReal = (await tryRealpathAsync(rawEntry, ctx)) ?? resolve(rawEntry)
      const brLine = lines.find((l) => l.startsWith('branch refs/heads/'))
      registeredBranches.set(entryReal, brLine ? brLine.slice('branch refs/heads/'.length).trim() : null)
    }
  }
  return { ctx: { commonGitDir, coordinatorTopLevel }, registeredBranches, timedOut: isCleanupExpired(ctx) }
}

async function removeSafeTransientEntriesAsync(
  ctx: CleanupDeadlineContext,
  realWt: string,
  relPaths: readonly string[],
): Promise<boolean> {
  for (const rel of relPaths) {
    if (isCleanupExpired(ctx)) return false
    const segs = rel.split('/')
    if (segs.some((s) => !s || s === '.' || s === '..')) return false
    const parentDir =
      segs.length > 1 ? await verifySymlinkFreeDirChainAsync(realWt, segs.slice(0, -1), ctx) : realWt
    if (!parentDir || isCleanupExpired(ctx)) return false
    const fullLeaf = join(parentDir, segs[segs.length - 1]!)
    const lst = await tryLstatAsync(fullLeaf, ctx)
    if (!lst) continue
    if (isCleanupExpired(ctx)) return false
    try {
      if (lst.isSymbolicLink() || lst.isFile()) await ctx.fsOps.unlink(fullLeaf)
      else if (lst.isDirectory()) await ctx.fsOps.rm(fullLeaf, { recursive: true, force: true })
      else return false
    } catch (err) {
      void err
      return false
    }
  }
  return !isCleanupExpired(ctx)
}

async function mapBoundedConcurrency<T, R>(
  ctx: CleanupDeadlineContext,
  items: readonly T[],
  concurrency: number,
  onSkippedExpired: (item: T) => R,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const limit = Math.max(1, Math.min(items.length || 1, Math.floor(concurrency)))
  const out = new Array<R>(items.length)
  let nextIdx = 0
  const runners = Array.from({ length: limit }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx
      nextIdx += 1
      const item = items[idx]!
      out[idx] = isCleanupExpired(ctx) ? onSkippedExpired(item) : await worker(item)
    }
  })
  await Promise.all(runners)
  return out
}

interface VerifiedOwnedWorktree {
  readonly resolvedWt: string
  readonly realWt: string
  readonly commonGitDir: string
  readonly mergeTargetCwd: string
  readonly checkedOutBranch: string | null
  readonly hasSwarmBranch: boolean
}

type OwnershipProbeResult =
  | { readonly kind: 'skip' }
  | { readonly kind: 'preserve'; readonly resolvedWt: string }
  | { readonly kind: 'owned'; readonly target: VerifiedOwnedWorktree }

async function resolveRegisteredBranchAsync(
  ctx: CleanupDeadlineContext,
  gitBin: string,
  repoTop: string,
  realWt: string,
  preloadedBranches?: ReadonlyMap<string, string | null>,
): Promise<{ ok: true; branch: string | null } | { ok: false; timedOut: boolean }> {
  if (preloadedBranches) {
    if (!preloadedBranches.has(realWt)) return { ok: false, timedOut: false }
    return { ok: true, branch: preloadedBranches.get(realWt) ?? null }
  }
  const repoProbe = await resolveExpectedRepoWithWorktreesAsync(ctx, gitBin, repoTop)
  if (repoProbe.timedOut) return { ok: false, timedOut: true }
  if (!repoProbe.registeredBranches.has(realWt)) return { ok: false, timedOut: false }
  return { ok: true, branch: repoProbe.registeredBranches.get(realWt) ?? null }
}

interface SingleCandidateCleanupInput {
  ctx: CleanupDeadlineContext
  gitBin: string
  realBrainDir: string | null
  conversationId: string
  memberName: string
  wsRawPath: string
  expectedRepo?: ExpectedNativeRepoContext
  preloadedBranches?: ReadonlyMap<string, string | null>
  allowRemove: boolean
  onBeforeAcquireHeadLockForTests?: (realWt: string) => Promise<void> | void
  onWhileHoldingHeadLockForTests?: (realWt: string, headLockPath: string) => Promise<void> | void
}

async function resolveCandidateWorktreeRepoAsync(
  ctx: CleanupDeadlineContext,
  gitBin: string,
  resolvedWt: string,
): Promise<
  | { kind: 'skip' }
  | { kind: 'preserve' }
  | { kind: 'ok'; realWt: string; commonGitDir: string; repoTop: string }
> {
  if (isCleanupExpired(ctx)) return { kind: 'preserve' }
  const wtStat = await tryLstatAsync(resolvedWt, ctx)
  if (!wtStat) return isCleanupExpired(ctx) ? { kind: 'preserve' } : { kind: 'skip' }
  if (wtStat.isSymbolicLink() || !wtStat.isDirectory()) return { kind: 'skip' }
  const realWt = await tryRealpathAsync(resolvedWt, ctx)
  if (!realWt) return isCleanupExpired(ctx) ? { kind: 'preserve' } : { kind: 'skip' }

  const commonRes = await runGitAsyncWithDeadline(
    gitBin, realWt, ['rev-parse', '--git-common-dir'], ctx.deadlineAtMs, 2_500, ctx.signal,
  )
  if (commonRes.timedOut || isCleanupExpired(ctx)) return { kind: 'preserve' }
  if (!commonRes.ok || !commonRes.stdout.trim()) return { kind: 'skip' }
  const commonGitDir = await tryRealpathAsync(resolve(realWt, commonRes.stdout.trim()), ctx)
  const repoTop = commonGitDir ? dirname(commonGitDir) : null
  if (!commonGitDir || !repoTop || repoTop === realWt) {
    return isCleanupExpired(ctx) ? { kind: 'preserve' } : { kind: 'skip' }
  }
  return { kind: 'ok', realWt, commonGitDir, repoTop }
}

async function probeCandidateOwnershipAsync(
  input: SingleCandidateCleanupInput,
): Promise<OwnershipProbeResult> {
  const resolvedWt = resolve(input.wsRawPath)
  const wtRepo = await resolveCandidateWorktreeRepoAsync(input.ctx, input.gitBin, resolvedWt)
  if (wtRepo.kind !== 'ok') {
    return wtRepo.kind === 'preserve' ? { kind: 'preserve', resolvedWt } : { kind: 'skip' }
  }
  const { realWt, commonGitDir, repoTop } = wtRepo
  if (input.expectedRepo && (commonGitDir !== input.expectedRepo.commonGitDir || realWt === input.expectedRepo.coordinatorTopLevel)) {
    return { kind: 'skip' }
  }

  const branchRes = await resolveRegisteredBranchAsync(
    input.ctx, input.gitBin, repoTop, realWt, input.preloadedBranches,
  )
  if (!branchRes.ok) return branchRes.timedOut ? { kind: 'preserve', resolvedWt } : { kind: 'skip' }

  const ownership = verifyNativeWorktreeOwnership({
    realBrainDir: input.realBrainDir,
    conversationId: input.conversationId,
    memberName: input.memberName,
    repoTop,
    coordinatorTopLevel: input.expectedRepo?.coordinatorTopLevel,
    realWt,
    checkedOutBranch: branchRes.branch,
  })
  if (!ownership.owned) return { kind: 'skip' }
  return {
    kind: 'owned',
    target: {
      resolvedWt,
      realWt,
      commonGitDir,
      mergeTargetCwd: input.expectedRepo?.coordinatorTopLevel ?? repoTop,
      checkedOutBranch: branchRes.branch,
      hasSwarmBranch: ownership.hasSwarmBranch,
    },
  }
}

async function verifyCandidateCleanAndMergedAsync(
  ctx: CleanupDeadlineContext,
  gitBin: string,
  target: VerifiedOwnedWorktree,
): Promise<{ ok: true; transientRelPaths: string[] } | { ok: false }> {
  if (isCleanupExpired(ctx)) return { ok: false }
  const [statusRes, headRes] = await Promise.all([
    runGitAsyncWithDeadline(
      gitBin, target.realWt, ['status', '--porcelain=v1', '--ignored=matching', '-z', '-uall'], ctx.deadlineAtMs, 3_000, ctx.signal,
    ),
    runGitAsyncWithDeadline(
      gitBin, target.realWt, ['rev-parse', '--verify', 'HEAD'], ctx.deadlineAtMs, 2_500, ctx.signal,
    ),
  ])
  if (statusRes.timedOut || headRes.timedOut || !statusRes.ok || isCleanupExpired(ctx)) {
    return { ok: false }
  }
  const wtHead = headRes.ok ? headRes.stdout.trim() : ''
  const statusCheck = isTransientNativeWorktreePorcelain(statusRes.stdout)
  if (!statusCheck.clean || !wtHead) return { ok: false }

  const mergedHead = await runGitAsyncWithDeadline(
    gitBin, target.mergeTargetCwd, ['merge-base', '--is-ancestor', wtHead, 'HEAD'], ctx.deadlineAtMs, 2_500, ctx.signal,
  )
  if (mergedHead.timedOut || !mergedHead.ok || isCleanupExpired(ctx)) return { ok: false }
  if (target.hasSwarmBranch && target.checkedOutBranch !== null) {
    const mergedBr = await runGitAsyncWithDeadline(
      gitBin, target.mergeTargetCwd, ['merge-base', '--is-ancestor', `refs/heads/${target.checkedOutBranch}`, 'HEAD'], ctx.deadlineAtMs, 2_500, ctx.signal,
    )
    if (mergedBr.timedOut || !mergedBr.ok || isCleanupExpired(ctx)) return { ok: false }
  }
  return { ok: true, transientRelPaths: statusCheck.transientRelPaths }
}

async function verifyHeadSymbolicRefMatchesAsync(
  ctx: CleanupDeadlineContext,
  gitBin: string,
  realWt: string,
  expectedBranch: string | null,
): Promise<boolean> {
  const symRes = await runGitAsyncWithDeadline(
    gitBin, realWt, ['symbolic-ref', '-q', '--short', 'HEAD'], ctx.deadlineAtMs, 2_000, ctx.signal,
  )
  if (symRes.timedOut || isCleanupExpired(ctx)) return false
  const actualBranch = symRes.ok ? symRes.stdout.trim() || null : null
  return actualBranch === expectedBranch
}

async function removeOwnedCandidateUnderHeadLockAsync(
  input: SingleCandidateCleanupInput,
  initialTarget: VerifiedOwnedWorktree,
): Promise<{ cleaned?: string; preserved?: string }> {
  if (isCleanupExpired(input.ctx)) return { preserved: initialTarget.resolvedWt }
  await input.onBeforeAcquireHeadLockForTests?.(initialTarget.realWt)
  if (isCleanupExpired(input.ctx)) return { preserved: initialTarget.resolvedWt }
  const lock = await acquireWorktreeHeadLockAsync(
    input.ctx, input.gitBin, initialTarget.realWt, initialTarget.commonGitDir,
  )
  if (!lock) return { preserved: initialTarget.resolvedWt }
  try {
    await input.onWhileHoldingHeadLockForTests?.(initialTarget.realWt, lock.headLockPath)
    if (isCleanupExpired(input.ctx) || (await tryLstatAsync(join(lock.wtGitDir, 'locked'), input.ctx))) {
      return { preserved: initialTarget.resolvedWt }
    }
    const reprobed = await probeCandidateOwnershipAsync({ ...input, preloadedBranches: undefined })
    if (reprobed.kind !== 'owned') {
      return reprobed.kind === 'preserve' ? { preserved: initialTarget.resolvedWt } : {}
    }
    const lockedTarget = reprobed.target
    if (
      !(await verifyHeadSymbolicRefMatchesAsync(
        input.ctx, input.gitBin, lockedTarget.realWt, lockedTarget.checkedOutBranch,
      ))
    ) {
      return { preserved: lockedTarget.resolvedWt }
    }
    const reverified = await verifyCandidateCleanAndMergedAsync(input.ctx, input.gitBin, lockedTarget)
    if (!reverified.ok || isCleanupExpired(input.ctx) || input.ctx.deadlineAtMs - Date.now() <= 25) {
      return { preserved: lockedTarget.resolvedWt }
    }
    if (
      reverified.transientRelPaths.length > 0 &&
      !(await removeSafeTransientEntriesAsync(input.ctx, lockedTarget.realWt, reverified.transientRelPaths))
    ) {
      return { preserved: lockedTarget.resolvedWt }
    }
    if (isCleanupExpired(input.ctx)) return { preserved: lockedTarget.resolvedWt }
    const rmRes = await runGitAsyncWithDeadline(
      input.gitBin, lockedTarget.mergeTargetCwd, ['worktree', 'remove', lockedTarget.realWt], input.ctx.deadlineAtMs, 5_000, input.ctx.signal,
    )
    if (!rmRes.ok) {
      return (await tryLstatAsync(lockedTarget.resolvedWt)) ? { preserved: lockedTarget.resolvedWt } : {}
    }
    if (!isCleanupExpired(input.ctx) && lockedTarget.hasSwarmBranch && lockedTarget.checkedOutBranch !== null) {
      await runGitAsyncWithDeadline(
        input.gitBin, lockedTarget.mergeTargetCwd, ['branch', '-d', lockedTarget.checkedOutBranch], input.ctx.deadlineAtMs, 2_000, input.ctx.signal,
      )
    }
    return { cleaned: lockedTarget.resolvedWt }
  } finally {
    await releaseWorktreeHeadLockAsync(input.ctx, lock)
  }
}

async function processSingleCandidateAsync(
  input: SingleCandidateCleanupInput,
): Promise<{ cleaned?: string; preserved?: string }> {
  const probed = await probeCandidateOwnershipAsync(input)
  if (probed.kind === 'skip') return {}
  if (probed.kind === 'preserve') return { preserved: probed.resolvedWt }
  const { target } = probed

  const verified = await verifyCandidateCleanAndMergedAsync(input.ctx, input.gitBin, target)
  if (!verified.ok) return { preserved: target.resolvedWt }
  if (!input.allowRemove) return {}
  if (isCleanupExpired(input.ctx) || input.ctx.deadlineAtMs - Date.now() <= 25) {
    return { preserved: target.resolvedWt }
  }
  return removeOwnedCandidateUnderHeadLockAsync(input, target)
}

async function sweepNativeSwarmWorktreesAsync(opts: {
  ctx: CleanupDeadlineContext
  brainDir: string
  conversationId: string
  members: Record<string, unknown>
  expectedWorkspaceCwd?: string | null
  includeStoppedChildren: boolean
  allowRemove: boolean
  gitBin: string
  maxConcurrency: number
  onBeforeAcquireHeadLockForTests?: (realWt: string) => Promise<void> | void
  onWhileHoldingHeadLockForTests?: (realWt: string, headLockPath: string) => Promise<void> | void
}): Promise<{ cleanedWorktrees: string[]; preservedDirtyWorktrees: string[] }> {
  const candidates: Array<{ memberName: string; wsRawPath: string }> = []
  for (const [memberName, rawVal] of Object.entries(opts.members)) {
    const wsRawPath = resolveCandidateWorktreePath(
      memberName, rawVal, opts.includeStoppedChildren, !opts.allowRemove && opts.includeStoppedChildren,
    )
    if (wsRawPath) candidates.push({ memberName, wsRawPath })
  }
  if (candidates.length === 0 || isCleanupExpired(opts.ctx)) {
    return { cleanedWorktrees: [], preservedDirtyWorktrees: [] }
  }

  const hasExpectedCwd = opts.expectedWorkspaceCwd !== undefined && opts.expectedWorkspaceCwd !== null
  let expectedRepo: ExpectedNativeRepoContext | undefined
  let preloadedBranches: ReadonlyMap<string, string | null> | undefined
  if (hasExpectedCwd) {
    const probed = await resolveExpectedRepoWithWorktreesAsync(opts.ctx, opts.gitBin, opts.expectedWorkspaceCwd!)
    if (probed.timedOut || isCleanupExpired(opts.ctx)) {
      return { cleanedWorktrees: [], preservedDirtyWorktrees: [] }
    }
    if (!probed.ctx) return { cleanedWorktrees: [], preservedDirtyWorktrees: [] }
    expectedRepo = probed.ctx
    preloadedBranches = probed.registeredBranches
  }

  const realBrainDir = await tryRealpathAsync(opts.brainDir, opts.ctx)
  if (isCleanupExpired(opts.ctx)) return { cleanedWorktrees: [], preservedDirtyWorktrees: [] }
  const outcomes = await mapBoundedConcurrency<
    { memberName: string; wsRawPath: string },
    { cleaned?: string; preserved?: string }
  >(
    opts.ctx,
    candidates,
    opts.maxConcurrency,
    (c) => ({ preserved: resolve(c.wsRawPath) }),
    (c) =>
      processSingleCandidateAsync({
        ctx: opts.ctx,
        gitBin: opts.gitBin,
        realBrainDir,
        conversationId: opts.conversationId,
        memberName: c.memberName,
        wsRawPath: c.wsRawPath,
        expectedRepo,
        preloadedBranches,
        allowRemove: opts.allowRemove,
        onBeforeAcquireHeadLockForTests: opts.onBeforeAcquireHeadLockForTests,
        onWhileHoldingHeadLockForTests: opts.onWhileHoldingHeadLockForTests,
      }),
  )
  const cleanedWorktrees: string[] = []
  const preservedDirtyWorktrees: string[] = []
  const seenPreserved = new Set<string>()
  for (let i = 0; i < outcomes.length; i += 1) {
    const outcome = outcomes[i]!
    if (outcome.cleaned) cleanedWorktrees.push(outcome.cleaned)
    if (outcome.preserved && preservedDirtyWorktrees.length < MAX_PRESERVED_DIRTY_WORKTREES) {
      const label = formatPreservedWorktreeName(candidates[i]!.memberName, outcome.preserved, seenPreserved)
      if (label) preservedDirtyWorktrees.push(label)
    }
  }
  return { cleanedWorktrees, preservedDirtyWorktrees }
}

export async function cleanupKilledNativeSwarmWorktreesAsync(
  brainDir: string,
  conversationId: string | null | undefined,
  expectedWorkspaceCwd?: string | null,
  opts?: AsyncNativeSwarmCleanupOptions,
): Promise<string[]> {
  if (!conversationId) return []
  const budgetMs = Math.max(50, opts?.totalBudgetMs ?? DEFAULT_TURN_END_CLEANUP_BUDGET_MS)
  const ctx = createCleanupDeadlineContext(budgetMs, opts?.fsOpsForTests)
  return runWithHardCleanupBudget(ctx, [], async () => {
    const loaded = await readSafeNativeRosterAsync(ctx, brainDir, conversationId)
    const members = recordOf(loaded?.roster.members)
    if (!loaded || !members || isCleanupExpired(ctx)) return []
    const res = await sweepNativeSwarmWorktreesAsync({
      ctx,
      brainDir,
      conversationId,
      members,
      expectedWorkspaceCwd,
      includeStoppedChildren: false,
      allowRemove: true,
      gitBin: opts?.gitBin || 'git',
      maxConcurrency: opts?.maxConcurrency ?? DEFAULT_ASYNC_GIT_CONCURRENCY,
      onBeforeAcquireHeadLockForTests: opts?.onBeforeAcquireHeadLockForTests,
      onWhileHoldingHeadLockForTests: opts?.onWhileHoldingHeadLockForTests,
    })
    return res.cleanedWorktrees
  })
}

export async function reconcileAndCleanupNativeSwarmOnTurnEndAsync(
  brainDir: string,
  conversationId: string | null | undefined,
  expectedWorkspaceCwd?: string | null,
  opts?: AsyncNativeSwarmCleanupOptions,
): Promise<{
  reconciledMembers: string[]
  cleanedWorktrees: string[]
  preservedDirtyWorktrees: string[]
}> {
  const empty = { reconciledMembers: [], cleanedWorktrees: [], preservedDirtyWorktrees: [] }
  if (!conversationId) return empty
  const budgetMs = Math.max(50, opts?.totalBudgetMs ?? DEFAULT_TURN_END_CLEANUP_BUDGET_MS)
  const ctx = createCleanupDeadlineContext(budgetMs, opts?.fsOpsForTests)
  return runWithHardCleanupBudget(ctx, empty, async () => {
    const loaded = await readSafeNativeRosterAsync(ctx, brainDir, conversationId)
    const members = recordOf(loaded?.roster.members)
    if (!loaded || !members || isCleanupExpired(ctx)) return empty
    const runtimeRaw = typeof loaded.roster.runtime === 'string' ? loaded.roster.runtime.trim().toLowerCase() : ''
    if (runtimeRaw === 'remote') return empty
    if (await isGhostRosterAsync(ctx, brainDir, conversationId, loaded.roster)) return empty

    let allowRemove = opts?.allowRemove !== false
    let reconciledMembers: string[] = []
    let sweepMembers = members
    if (allowRemove && !isCleanupExpired(ctx)) {
      const converged = convergeOrphanChildMembers(members)
      if (converged.length > 0) {
        const owned = snapshotOwnedOrphanCandidates(members, converged)
        const committed = await commitConvergedNativeRosterSerializedAsync(
          ctx, brainDir, conversationId, owned,
        )
        if (committed.ok) {
          reconciledMembers = committed.reconciledMembers
          if (committed.latestMembers) sweepMembers = committed.latestMembers
        } else {
          allowRemove = false
        }
      }
    }
    if (isCleanupExpired(ctx)) {
      return { reconciledMembers, cleanedWorktrees: [], preservedDirtyWorktrees: [] }
    }
    const { cleanedWorktrees, preservedDirtyWorktrees } = await sweepNativeSwarmWorktreesAsync({
      ctx,
      brainDir,
      conversationId,
      members: sweepMembers,
      expectedWorkspaceCwd,
      includeStoppedChildren: true,
      allowRemove,
      gitBin: opts?.gitBin || 'git',
      maxConcurrency: opts?.maxConcurrency ?? DEFAULT_ASYNC_GIT_CONCURRENCY,
      onBeforeAcquireHeadLockForTests: opts?.onBeforeAcquireHeadLockForTests,
      onWhileHoldingHeadLockForTests: opts?.onWhileHoldingHeadLockForTests,
    })
    return { reconciledMembers, cleanedWorktrees, preservedDirtyWorktrees }
  })
}

/**
 * Mid-turn playbook read-only policy tightening recovery for `RemoteSwarmRuntime` (OCV5-945 R8 / R15).
 *
 * Separates board reading position (`last_read_seq`) from batch completion position
 * (`last_completed_seq`), and snapshots worktree state + diffs (including already-dirty
 * worktrees) to distinguish `no_new_changes` / `new_changes` / `unknown`:
 *   1. If zero mutating tool telemetry, zero board posts by this worker, and worktree delta
 *      is proven `no_new_changes`, restores `last_completed_seq = preReadSeq` (preserving any
 *      newer `last_read_seq` advanced by `read_board`) and schedules a clean read-only replay.
 *   2. If side effects occurred, worktree delta is `new_changes` or `unknown`, or the batch
 *      completion cursor cannot be rolled back safely, retains consumption progress without
 *      blind replay and appends an explicit `[worker-aborted]` report to `@coordinator`.
 */
import { createHash } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, open, readdir, readlink, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import { isReadOnlyAllowedCanonicalTool } from '@openclaude/protocol'
import { isTransientNativeWorktreePorcelain } from '../engine/antigravitySwarmCleanup.js'
import { runGitAsyncWithDeadline } from '../engine/antigravitySwarmAsyncGit.js'
import { isBrokerIntrinsicReadOnlyTool } from '../remotePool/swarmReadOnlyLeasePolicy.js'
import {
  isPostRelevantForWorker,
  type RemoteSwarmOpsHost,
  type SwarmSessionState,
  type WorkerRuntimeState,
} from './types.js'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L1_protocol', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'gateway.worker_policy_recovery', tier, unit, rationale, onHit, owner: 'gateway', value }); return _lim.resolve(id) }
export const POLICY_TIGHTENED_READ_ONLY_ABORT = 'SWARM_POLICY_TIGHTENED:read_only'
const DEFAULT_WORKTREE_DIRTY_PROBE_TIMEOUT_MS = reg('gateway.worker_policy_recovery.default_worktree_dirty_probe_timeout_ms', 2_500, 'ms', 'Git status/diff probe timeout when checking worker worktree dirty delta')
const MAX_SNAPSHOT_FILE_BYTES = reg('gateway.worker_policy_recovery.max_snapshot_file_bytes', 2 * 1024 * 1024, 'bytes', 'Per-file byte cap when fingerprinting dirty worktree entries before turn', 'L0_physical', 'truncate_with_ref')
const MAX_SNAPSHOT_TOTAL_BYTES = reg('gateway.worker_policy_recovery.max_snapshot_total_bytes', 16 * 1024 * 1024, 'bytes', 'Total byte budget for pre-turn dirty worktree snapshot hashing', 'L0_physical', 'truncate_with_ref')
const MAX_SNAPSHOT_ENTRIES = reg('gateway.worker_policy_recovery.max_snapshot_entries', 256, 'entries', 'Maximum dirty worktree paths fingerprinted before falling back to unknown', 'L0_physical', 'truncate_with_ref')

export type WorktreeDeltaProbeOutcome = 'no_new_changes' | 'new_changes' | 'unknown'

export interface PreTurnWorktreeSnapshot {
  readonly status: 'clean' | 'dirty' | 'unknown'
  readonly fingerprint: string | null
}

let gitBinOverrideForTests: string | null = null
let probeTimeoutOverrideForTests: number | null = null

export const _workerRecoveryTestHooks = {
  setGitBinForTests(bin: string | null): void {
    gitBinOverrideForTests = bin
  },
  setWorktreeProbeTimeoutMsForTests(ms: number | null): void {
    probeTimeoutOverrideForTests = ms
  },
}

export function isPolicyTightenedReadOnlyAbort(signal: AbortSignal): boolean {
  if (!signal.aborted) return false
  const reason = signal.reason
  const msg = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : ''
  return msg === POLICY_TIGHTENED_READ_ONLY_ABORT
}

function isSideEffectFreeSwarmControl(toolArgs?: Readonly<Record<string, unknown>>): boolean {
  const action = typeof toolArgs?.action === 'string' ? toolArgs.action.trim().toLowerCase() : ''
  if (action === 'status' || action === 'models') return true
  if (action === 'channel') {
    const op = typeof toolArgs?.op === 'string' ? toolArgs.op.trim().toLowerCase() : 'list'
    return op === 'list'
  }
  return false
}

export function isMutatingTelemetryTool(
  toolName: string | undefined,
  toolArgs?: Readonly<Record<string, unknown>>,
): boolean {
  if (typeof toolName !== 'string') return false
  const clean = toolName.trim()
  if (!clean) return false
  if (isReadOnlyAllowedCanonicalTool(clean, toolArgs)) return false
  if (!isReadOnlyAllowedCanonicalTool('Read', toolArgs)) return true
  if (isBrokerIntrinsicReadOnlyTool(clean)) return false
  if (clean === 'swarm' || clean === 'mcp__openclaude-memory__swarm' || clean === 'mcp_openclaude-memory_swarm') {
    return !isSideEffectFreeSwarmControl(toolArgs)
  }
  return true
}

function extractNonCacheUntrackedPaths(porcelainZ: string): string[] | null {
  if (!porcelainZ) return []
  const tokens = porcelainZ.split('\0')
  const paths = new Set<string>()
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (!token) continue
    if (token.length < 4 || token[2] !== ' ') return null
    const xy = token.slice(0, 2)
    const relPath = token.slice(3)
    if (xy.includes('R') || xy.includes('C')) {
      i += 1
      continue
    }
    if (xy !== '??' && xy !== '!!') continue
    if (isTransientNativeWorktreePorcelain(`${token}\0`).clean) continue
    const cleanRel = relPath.replace(/\/+$/, '')
    if (!cleanRel || cleanRel.startsWith('/') || cleanRel.split('/').some((s) => s === '..')) return null
    paths.add(cleanRel)
  }
  return [...paths].sort()
}

interface SnapshotReadBudget {
  remainingBytes: number
  remainingEntries: number
}

async function hashRegularFileBounded(
  fullPath: string,
  expectedDev: number,
  expectedIno: number,
  budget: SnapshotReadBudget,
): Promise<string | null> {
  let fh: FileHandle | null = null
  try {
    const flags =
      fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
    fh = await open(fullPath, flags)
    const st = await fh.stat()
    if (!st.isFile() || st.dev !== expectedDev || st.ino !== expectedIno) return null
    if (st.size > MAX_SNAPSHOT_FILE_BYTES || st.size > budget.remainingBytes) return null
    budget.remainingBytes -= st.size
    const buf = await fh.readFile()
    return `${st.size}:${createHash('sha256').update(buf).digest('hex')}`
  } catch {
    // best-effort: return null if file vanished, changed inode, or exceeded snapshot budget
    return null
  } finally {
    // best-effort: close file handle in finally block after snapshot read
    if (fh !== null) await fh.close().catch(() => {})
  }
}

async function appendEntryFingerprint(
  workspacePath: string,
  relPath: string,
  out: string[],
  budget: SnapshotReadBudget,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted || budget.remainingEntries <= 0) return false
  budget.remainingEntries -= 1
  const fullPath = join(workspacePath, relPath)
  let st: Awaited<ReturnType<typeof lstat>>
  try {
    st = await lstat(fullPath)
  } catch {
    // best-effort: return unknown snapshot if entry cannot be stat'd
    return false
  }
  if (st.isSymbolicLink()) {
    try {
      const target = await readlink(fullPath)
      out.push(`l:${relPath}:${createHash('sha256').update(target, 'utf8').digest('hex')}`)
      return true
    } catch {
      // best-effort: return unknown snapshot if symlink target cannot be read
      return false
    }
  }
  if (st.isFile()) {
    const digest = await hashRegularFileBounded(fullPath, st.dev, st.ino, budget)
    if (digest === null) return false
    out.push(`f:${relPath}:${digest}`)
    return true
  }
  if (st.isDirectory()) {
    out.push(`d:${relPath}`)
    let children: string[]
    try {
      children = (await readdir(fullPath)).sort()
    } catch {
      // best-effort: return unknown snapshot if directory cannot be listed
      return false
    }
    for (const child of children) {
      if (!(await appendEntryFingerprint(workspacePath, `${relPath}/${child}`, out, budget, signal))) {
        return false
      }
    }
    return true
  }
  return false
}

async function captureWorktreeSnapshotAsync(
  workspacePath: string,
  signal?: AbortSignal,
): Promise<PreTurnWorktreeSnapshot> {
  const timeoutMs = Math.max(20, probeTimeoutOverrideForTests ?? DEFAULT_WORKTREE_DIRTY_PROBE_TIMEOUT_MS)
  const deadlineAtMs = Date.now() + timeoutMs
  const gitBin = gitBinOverrideForTests || 'git'

  // Sequential git invocations keep peak concurrent git subprocesses bounded by `maxParallelWorkers`.
  const statusRes = await runGitAsyncWithDeadline(
    gitBin, workspacePath, ['status', '--porcelain=v1', '--ignored=matching', '-z', '-uall'],
    deadlineAtMs, timeoutMs, signal,
  )
  if (!statusRes.ok) return { status: 'unknown', fingerprint: null }

  const headRes = await runGitAsyncWithDeadline(
    gitBin, workspacePath, ['rev-parse', '--verify', 'HEAD'],
    deadlineAtMs, timeoutMs, signal,
  )
  if (headRes.timedOut) return { status: 'unknown', fingerprint: null }
  const headSha = headRes.ok ? headRes.stdout.trim() : '<unborn>'

  if (isTransientNativeWorktreePorcelain(statusRes.stdout).clean) {
    const fp = createHash('sha256')
      .update(`clean\0${headSha}\0${statusRes.stdout}`, 'utf8')
      .digest('hex')
    return { status: 'clean', fingerprint: fp }
  }

  const unstagedRes = await runGitAsyncWithDeadline(
    gitBin, workspacePath, ['diff', '--binary', '--no-ext-diff'],
    deadlineAtMs, timeoutMs, signal,
  )
  if (!unstagedRes.ok) return { status: 'unknown', fingerprint: null }

  const stagedRes = await runGitAsyncWithDeadline(
    gitBin, workspacePath, ['diff', '--cached', '--binary', '--no-ext-diff'],
    deadlineAtMs, timeoutMs, signal,
  )
  if (!stagedRes.ok) return { status: 'unknown', fingerprint: null }

  const extraPaths = extractNonCacheUntrackedPaths(statusRes.stdout)
  if (extraPaths === null) return { status: 'unknown', fingerprint: null }

  const extraDigests: string[] = []
  const budget: SnapshotReadBudget = {
    remainingBytes: MAX_SNAPSHOT_TOTAL_BYTES,
    remainingEntries: MAX_SNAPSHOT_ENTRIES,
  }
  for (const relPath of extraPaths) {
    if (!(await appendEntryFingerprint(workspacePath, relPath, extraDigests, budget, signal))) {
      return { status: 'unknown', fingerprint: null }
    }
  }

  const fp = createHash('sha256')
    .update('dirty\0', 'utf8')
    .update(headSha, 'utf8')
    .update('\0', 'utf8')
    .update(statusRes.stdout, 'utf8')
    .update('\0', 'utf8')
    .update(unstagedRes.stdout, 'utf8')
    .update('\0', 'utf8')
    .update(stagedRes.stdout, 'utf8')
    .update('\0', 'utf8')
    .update(extraDigests.join('\n'), 'utf8')
    .digest('hex')
  return { status: 'dirty', fingerprint: fp }
}

export async function capturePreTurnWorktreeSnapshot(
  workspacePath: string | undefined,
  signal?: AbortSignal,
): Promise<PreTurnWorktreeSnapshot> {
  if (!workspacePath) return { status: 'clean', fingerprint: null }
  return captureWorktreeSnapshotAsync(workspacePath, signal)
}

export async function probeKnownDirtyBeforeTurn(
  workspacePath: string | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  const snap = await capturePreTurnWorktreeSnapshot(workspacePath, signal)
  return snap.status === 'dirty'
}

export async function evaluatePostTurnWorktreeDelta(
  workspacePath: string | undefined,
  preSnapshot: PreTurnWorktreeSnapshot | undefined,
  legacyPreWorktreeDirty: boolean,
  signal: AbortSignal,
): Promise<WorktreeDeltaProbeOutcome> {
  if (!workspacePath) {
    return preSnapshot?.status === 'unknown' ? 'unknown' : 'no_new_changes'
  }
  if (preSnapshot !== undefined) {
    if (preSnapshot.status === 'unknown' || preSnapshot.fingerprint === null) return 'unknown'
    const post = await captureWorktreeSnapshotAsync(workspacePath, signal)
    if (post.status === 'unknown' || post.fingerprint === null) return 'unknown'
    return post.fingerprint === preSnapshot.fingerprint ? 'no_new_changes' : 'new_changes'
  }
  if (legacyPreWorktreeDirty) return 'unknown'
  const post = await captureWorktreeSnapshotAsync(workspacePath, signal)
  if (post.status === 'unknown') return 'unknown'
  return post.status === 'clean' ? 'no_new_changes' : 'new_changes'
}

export function readSafeBoardHeadSeq(
  host: RemoteSwarmOpsHost,
  swarmDir: string,
  fallbackSeq: number,
): number {
  try {
    return Math.max(fallbackSeq, host.boardCache.sync(swarmDir).headSeq)
  } catch {
    // best-effort: fall back to prior seq if board log cannot be synced
    return fallbackSeq
  }
}

export function queryWorkerOwnPostsSinceSeq(
  host: RemoteSwarmOpsHost,
  swarmDir: string,
  workerName: string,
  sinceSeq: number,
  trackedOwnPostSeq = 0,
): { hasOwnPost: boolean; maxOwnSeq: number } {
  const lower = workerName.toLowerCase()
  const queried = host.boardCache.querySinceSeq(swarmDir, sinceSeq, {
    maxPosts: 512,
    filter: (p) => p.agent.toLowerCase() === lower,
  })
  let maxOwnSeq = trackedOwnPostSeq > sinceSeq ? trackedOwnPostSeq : 0
  for (const p of queried.posts) {
    if (p.seq > maxOwnSeq) maxOwnSeq = p.seq
  }
  return {
    hasOwnPost: maxOwnSeq > sinceSeq || queried.posts.length > 0,
    maxOwnSeq,
  }
}

export async function drainWorkerPendingReleases(
  host: RemoteSwarmOpsHost,
  rt: WorkerRuntimeState,
  opts?: { keepSessionKey?: string; forceAttemptCurrent?: boolean },
): Promise<boolean> {
  const executor = host.getExecutor()
  const candidates = new Set<string>(rt.pendingReleaseSessionKeys)
  if (opts?.forceAttemptCurrent) {
    if (rt.workerSessionKey) candidates.add(rt.workerSessionKey)
    if (rt.warmSessionKey) candidates.add(rt.warmSessionKey)
  }
  let allConfirmed = true
  for (const key of candidates) {
    if (!key || key === opts?.keepSessionKey) continue
    if (key !== rt.workerSessionKey && key !== rt.warmSessionKey) host.deleteMcpContext(key)
    if (!executor) {
      rt.pendingReleaseSessionKeys.delete(key)
      continue
    }
    try {
      const rel = await executor.releaseWorkerSession(key)
      if (!rel || rel.released || rel.state === 'not_found' || rel.state === 'mismatch') {
        rt.pendingReleaseSessionKeys.delete(key)
      } else {
        allConfirmed = false
      }
    } catch (err) {
      console.warn('[remoteSwarm] releaseWorkerSession failed; keeping key for retry:', key, err)
      allConfirmed = false
    }
  }
  return allConfirmed
}

type CleanRollbackOutcome = 'rolled_back' | 'stale' | 'inactive' | 'cursor_mismatch'

async function rollbackCleanTightenedCursor(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  rt: WorkerRuntimeState,
  preReadSeq: number,
  consumedSeq: number,
  isStaleGeneration: () => boolean,
): Promise<CleanRollbackOutcome> {
  const outcomeBox: { value: CleanRollbackOutcome } = { value: 'inactive' }
  await host.mutateRoster(state, (roster) => {
    if (isStaleGeneration()) {
      outcomeBox.value = 'stale'
      return
    }
    const m = roster.members[rt.name]
    if (!m || m.killed) {
      outcomeBox.value = 'inactive'
      return
    }
    const batchCursor = m.last_completed_seq ?? m.last_read_seq ?? 0
    if (batchCursor !== consumedSeq) {
      outcomeBox.value = 'cursor_mismatch'
      return
    }
    m.last_completed_seq = preReadSeq
    if ((m.last_read_seq ?? 0) <= consumedSeq) {
      m.last_read_seq = preReadSeq
    }
    outcomeBox.value = 'rolled_back'
  })
  const outcome = outcomeBox.value
  if (outcome !== 'rolled_back' || isStaleGeneration()) {
    return isStaleGeneration() ? 'stale' : outcome
  }
  rt.lastConsumedSeq = preReadSeq
  rt.pendingWake = true
  return 'rolled_back'
}

async function reportSideEffectTightenedAbort(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  rt: WorkerRuntimeState,
  consumedSeq: number,
  myGeneration: number,
  hasOwnPostsThisTurn: boolean,
  isStaleGeneration: () => boolean,
  detailReason = '已检测到潜在工具或工作区副作用，未自动重放',
): Promise<void> {
  const curRoster = await host.readRoster(state)
  if (isStaleGeneration()) return
  const curMember = curRoster.members[rt.name]
  const committedSeq = Math.max(
    consumedSeq,
    curMember?.last_completed_seq ?? curMember?.last_read_seq ?? 0,
  )
  const hasUnseenRelevantAfterCommitted =
    Boolean(curMember && !curMember.killed) &&
    (rt.pendingWakeSeq > committedSeq ||
      host.boardCache.querySinceSeq(state.location.swarmDir, committedSeq, {
        maxPosts: 1,
        filter: (p) => isPostRelevantForWorker(p, rt.name, curMember!),
      }).posts.length > 0)
  if (isStaleGeneration()) return
  rt.pendingWake = hasUnseenRelevantAfterCommitted
  if (!hasOwnPostsThisTurn) {
    await host.appendBoardPost(state, {
      agent: rt.name,
      channel: 'main',
      text: `@coordinator [worker-aborted] 成员 ${rt.name} 在处理 #${consumedSeq} 期间因权限收紧为只读被中止（${detailReason}，请核查当前状态）。`,
      expectedGeneration: myGeneration,
    })
  }
}

export async function recoverPolicyTightenedTurnOp(
  host: RemoteSwarmOpsHost,
  state: SwarmSessionState,
  rt: WorkerRuntimeState,
  input: {
    preReadSeq: number
    consumedSeq: number
    turnStartBoardHeadSeq: number
    myGeneration: number
    sawMutatingTool: boolean
    workspacePath?: string
    preWorktreeDirty?: boolean
    preWorktreeSnapshot?: PreTurnWorktreeSnapshot
  },
): Promise<void> {
  const recoveryAc = new AbortController()
  const prevController = rt.abortController
  rt.abortController = recoveryAc
  const isStaleGeneration = () =>
    state.shuttingDown || state.interruptGeneration !== input.myGeneration || recoveryAc.signal.aborted
  try {
    if (isStaleGeneration()) return
    const postBaselineSeq = Math.max(input.consumedSeq, input.turnStartBoardHeadSeq)
    const ownPostCheck = queryWorkerOwnPostsSinceSeq(
      host,
      state.location.swarmDir,
      rt.name,
      postBaselineSeq,
      rt.lastOwnPostSeq,
    )
    const worktreeOutcome = await evaluatePostTurnWorktreeDelta(
      input.workspacePath,
      input.preWorktreeSnapshot,
      input.preWorktreeDirty ?? false,
      recoveryAc.signal,
    )
    if (isStaleGeneration()) return
    const sideEffectsObserved =
      ownPostCheck.hasOwnPost || input.sawMutatingTool || worktreeOutcome !== 'no_new_changes'

    if (!sideEffectsObserved) {
      const rollbackOutcome = await rollbackCleanTightenedCursor(
        host, state, rt, input.preReadSeq, input.consumedSeq, isStaleGeneration,
      )
      if (rollbackOutcome !== 'cursor_mismatch') return
      await reportSideEffectTightenedAbort(
        host,
        state,
        rt,
        input.consumedSeq,
        input.myGeneration,
        ownPostCheck.hasOwnPost,
        isStaleGeneration,
        '批次完成游标已变化，无法安全回滚未完成批次',
      )
      return
    }
    const abortReason =
      worktreeOutcome === 'unknown'
        ? '无法证明工作区无新增改动（探测失败或超出快照范围），未自动重放'
        : '已检测到潜在工具或工作区副作用，未自动重放'
    await reportSideEffectTightenedAbort(
      host,
      state,
      rt,
      input.consumedSeq,
      input.myGeneration,
      ownPostCheck.hasOwnPost,
      isStaleGeneration,
      abortReason,
    )
  } catch (recErr) {
    host.logWarn('policy-tightened worker turn recovery failed', {
      worker: rt.name,
      error: recErr instanceof Error ? recErr.message : String(recErr),
    })
  } finally {
    if (rt.abortController === recoveryAc) rt.abortController = prevController
  }
}

/**
 * Ghost-fork roster predicates and turn-end native swarm orphan member convergence +
 * Git worktree hygiene logic (OCV5-945).
 *
 * Pure memory watermark parsing lives in `./cgroupMemoryWatermarks.ts` and is re-exported
 * here for existing callers. Strictly side-effect-free (`0` sync I/O, `0` empty catches).
 */
import { basename, dirname, join, sep } from 'node:path'
import { CONVERSATION_ID_RE, recordOf } from './antigravitySwarmTelemetry.js'
import {
  DEFAULT_CGROUP_V1_CURRENT_PATH,
  DEFAULT_CGROUP_V1_MAX_PATH,
  DEFAULT_CGROUP_V1_STAT_PATH,
  DEFAULT_CGROUP_V2_CURRENT_PATH,
  DEFAULT_CGROUP_V2_MAX_PATH,
  DEFAULT_CGROUP_V2_STAT_PATH,
  DEFAULT_MAX_RESIDENT_RUNNERS,
  DEFAULT_MEMORY_PRESSURE_RATIO,
  DEFAULT_NODE_MAX_OLD_SPACE_SIZE_MB,
  DEFAULT_PROC_MEMINFO_PATH,
  DEFAULT_SWARM_MEMORY_HARD_RATIO,
  DEFAULT_SWARM_MEMORY_MAX_WAIT_MS,
  DEFAULT_SWARM_MEMORY_POLL_MS,
  DEFAULT_SWARM_MEMORY_SOFT_RATIO,
  ensureDefaultMaxOldSpaceSize,
  formatSwarmMemoryPressureError,
  parseCgroupPair,
  parseProcMeminfoUsage,
  parseReclaimableFileCacheBytes,
  parseShmemBytes,
  resolveMeminfoFallbackPath,
  resolveStatPath,
  type CgroupMemoryPaths,
  type CgroupMemoryReading,
} from './cgroupMemoryWatermarks.js'

export {
  DEFAULT_CGROUP_V1_CURRENT_PATH,
  DEFAULT_CGROUP_V1_MAX_PATH,
  DEFAULT_CGROUP_V1_STAT_PATH,
  DEFAULT_CGROUP_V2_CURRENT_PATH,
  DEFAULT_CGROUP_V2_MAX_PATH,
  DEFAULT_CGROUP_V2_STAT_PATH,
  DEFAULT_MAX_RESIDENT_RUNNERS,
  DEFAULT_MEMORY_PRESSURE_RATIO,
  DEFAULT_NODE_MAX_OLD_SPACE_SIZE_MB,
  DEFAULT_PROC_MEMINFO_PATH,
  DEFAULT_SWARM_MEMORY_HARD_RATIO,
  DEFAULT_SWARM_MEMORY_MAX_WAIT_MS,
  DEFAULT_SWARM_MEMORY_POLL_MS,
  DEFAULT_SWARM_MEMORY_SOFT_RATIO,
  ensureDefaultMaxOldSpaceSize,
  formatSwarmMemoryPressureError,
  parseCgroupPair,
  parseProcMeminfoUsage,
  parseReclaimableFileCacheBytes,
  parseShmemBytes,
  resolveMeminfoFallbackPath,
  resolveStatPath,
}
export type { CgroupMemoryPaths, CgroupMemoryReading }

const SWARM_BRANCH_RE = /^swarm\/[A-Za-z0-9._/-]{1,120}$/
export const MAX_PRESERVED_DIRTY_WORKTREES = 32
const MAX_PRESERVED_DIRTY_NAME_CHARS = 120
/**
 * B03 / R13-B3:
 * - Untracked (`??`): only tool-generated `.tsbuildinfo` artifacts at safe relative paths.
 * - Ignored (`!!`, via `--ignored=matching`): only explicitly rebuildable build/tool caches
 *   (`node_modules`, `.turbo`, `.vite`, `coverage`, `.tsbuildinfo`). Ignored local files such as
 *   `.env`, `.env.*`, `.claude/`, `*.db`, etc. are strictly dirty and preserved (matching `oc-worktree.sh`).
 */
const APPROVED_UNTRACKED_TRANSIENT_REL_RE =
  /^(?:(?:packages|apps|services)\/[A-Za-z0-9._-]+\/)?(?:\.tsbuildinfo|tsconfig(?:\.[A-Za-z0-9._-]+)?\.tsbuildinfo)$/
const SAFE_REBUILDABLE_WORKTREE_CACHE_REL_RE =
  /^(?:(?:packages|apps|services)\/[A-Za-z0-9._-]+\/)?(?:node_modules|\.turbo|\.vite|coverage|\.tsbuildinfo|tsconfig(?:\.[A-Za-z0-9._-]+)?\.tsbuildinfo)\/?$/

function asTrimmedStr(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function isCoordinatorEntry(name: string, rec: Record<string, unknown>): boolean {
  return name.trim().toLowerCase() === 'coordinator' || asTrimmedStr(rec.role).toLowerCase() === 'coordinator'
}

function extractMemberConvLower(rec: Record<string, unknown>): string {
  return (asTrimmedStr(rec.conversation_id) || asTrimmedStr(rec.conversationId)).toLowerCase()
}

export function extractLocalGhostSignal(
  conversationId: string,
  roster: Record<string, unknown>,
): boolean {
  if (!CONVERSATION_ID_RE.test(conversationId)) return true
  const convLower = conversationId.trim().toLowerCase()
  const rawExplicitSwarmId = asTrimmedStr(roster.swarm_id) || asTrimmedStr(roster.swarmId)
  if (rawExplicitSwarmId) {
    const explicitLower = rawExplicitSwarmId.toLowerCase()
    if (!CONVERSATION_ID_RE.test(explicitLower) || explicitLower !== convLower) return true
  }
  const membersObj = recordOf(roster.members)
  if (!membersObj) return false
  for (const [name, rawVal] of Object.entries(membersObj)) {
    const rec = recordOf(rawVal)
    if (!rec) continue
    const memberConv = extractMemberConvLower(rec)
    if (isCoordinatorEntry(name, rec)) {
      if (memberConv && (!CONVERSATION_ID_RE.test(memberConv) || memberConv !== convLower)) return true
      continue
    }
    if (memberConv === convLower) return true
  }
  return false
}

export function hasAuthoritativeCoordinatorRoster(
  conversationId: string,
  roster: Record<string, unknown> | null | undefined,
): boolean {
  if (!roster || extractLocalGhostSignal(conversationId, roster)) return false
  const membersObj = recordOf(roster.members)
  if (!membersObj) return false
  let foundCoordinator = false
  for (const [name, rawVal] of Object.entries(membersObj)) {
    const rec = recordOf(rawVal)
    if (!rec) continue
    const keyIsCoord = name.trim().toLowerCase() === 'coordinator'
    const roleStr = asTrimmedStr(rec.role).toLowerCase()
    if (!keyIsCoord && roleStr !== 'coordinator') continue
    if (keyIsCoord && roleStr && roleStr !== 'coordinator') return false
    foundCoordinator = true
  }
  return foundCoordinator
}

export function extractOwnedChildConvIds(
  ownerConvId: string,
  roster: Record<string, unknown>,
): Set<string> {
  const children = new Set<string>()
  if (extractLocalGhostSignal(ownerConvId, roster)) return children
  const ownerLower = ownerConvId.toLowerCase()
  const membersObj = recordOf(roster.members)
  if (!membersObj) return children
  const coordConv = asTrimmedStr(recordOf(membersObj.coordinator)?.conversation_id).toLowerCase()
  if (coordConv && CONVERSATION_ID_RE.test(coordConv) && coordConv !== ownerLower) return children
  for (const [name, rawVal] of Object.entries(membersObj)) {
    const rec = recordOf(rawVal)
    if (!rec || isCoordinatorEntry(name, rec)) continue
    const childConv = asTrimmedStr(rec.conversation_id).toLowerCase()
    if (childConv && CONVERSATION_ID_RE.test(childConv) && childConv !== ownerLower) {
      children.add(childConv)
    }
  }
  return children
}

function isSafeRelSegments(rawRel: string): boolean {
  if (!rawRel || rawRel.startsWith('/') || rawRel.includes('\\')) return false
  const segments = rawRel.replace(/\/+$/, '').split('/')
  return segments.length > 0 && !segments.some((seg) => !seg || seg === '.' || seg === '..')
}

function isApprovedUntrackedTransientPath(rawRel: string): boolean {
  return isSafeRelSegments(rawRel) && APPROVED_UNTRACKED_TRANSIENT_REL_RE.test(rawRel)
}

function isApprovedIgnoredCachePath(rawRel: string): boolean {
  return isSafeRelSegments(rawRel) && SAFE_REBUILDABLE_WORKTREE_CACHE_REL_RE.test(rawRel)
}

export function isTransientNativeWorktreePorcelain(porcelainZ: string): {
  clean: boolean
  hadTransientOnly: boolean
  transientRelPaths: string[]
} {
  if (!porcelainZ) return { clean: true, hadTransientOnly: false, transientRelPaths: [] }
  const tokens = porcelainZ.split('\0').filter((t) => t.length > 0)
  if (tokens.length === 0) return { clean: true, hadTransientOnly: false, transientRelPaths: [] }
  const transientRelPaths: string[] = []
  for (const token of tokens) {
    if (token.length < 4 || token[2] !== ' ') {
      return { clean: false, hadTransientOnly: false, transientRelPaths: [] }
    }
    const xy = token.slice(0, 2)
    const relPath = token.slice(3)
    if (xy === '??') {
      if (!isApprovedUntrackedTransientPath(relPath)) {
        return { clean: false, hadTransientOnly: false, transientRelPaths: [] }
      }
      transientRelPaths.push(relPath)
    } else if (xy === '!!') {
      if (!isApprovedIgnoredCachePath(relPath)) {
        return { clean: false, hadTransientOnly: false, transientRelPaths: [] }
      }
      transientRelPaths.push(relPath.replace(/\/+$/, ''))
    } else {
      return { clean: false, hadTransientOnly: false, transientRelPaths: [] }
    }
  }
  return { clean: true, hadTransientOnly: true, transientRelPaths }
}

export function formatPreservedWorktreeName(
  memberName: string,
  resolvedWt: string,
  seen: Set<string>,
): string | null {
  const rawBase = basename(resolvedWt).trim() || memberName.trim()
  if (!rawBase) return null
  let candidate = rawBase.slice(0, MAX_PRESERVED_DIRTY_NAME_CHARS)
  if (seen.has(candidate) && memberName.trim()) {
    candidate = `${memberName.trim()}:${rawBase}`.slice(0, MAX_PRESERVED_DIRTY_NAME_CHARS)
  }
  if (seen.has(candidate)) return null
  seen.add(candidate)
  return candidate
}

function isSafeSwarmBranchName(branch: string | null): branch is string {
  return Boolean(branch && SWARM_BRANCH_RE.test(branch) && !branch.includes('..') && !branch.includes('//'))
}

function stripConversationPrefix(raw: string, convLower: string, convPrefix: string): string | null {
  if (raw.startsWith(`${convLower}/`) || raw.startsWith(`${convLower}-`)) {
    return raw.slice(convLower.length + 1)
  }
  if (raw.startsWith(`${convPrefix}/`) || raw.startsWith(`${convPrefix}-`)) {
    return raw.slice(convPrefix.length + 1)
  }
  return null
}

function matchesMemberTail(tail: string | null, memberLower: string, sepChar: string): boolean {
  if (tail === null || memberLower.length === 0) return false
  return tail === memberLower || tail.startsWith(`${memberLower}${sepChar}`)
}

function extractRelSwarmWorktreePath(
  realWt: string,
  repoTop: string,
  coordinatorTopLevel?: string,
): string | null {
  const roots =
    coordinatorTopLevel && coordinatorTopLevel !== repoTop
      ? [coordinatorTopLevel, repoTop]
      : [repoTop]
  for (const root of roots) {
    const swarmWtRoot = join(root, '.oc-swarm-worktrees')
    if (realWt.startsWith(`${swarmWtRoot}${sep}`)) {
      return realWt.slice(swarmWtRoot.length + 1).toLowerCase()
    }
  }
  return null
}

export function verifyNativeWorktreeOwnership(input: {
  realBrainDir: string | null
  conversationId: string
  memberName: string
  repoTop: string
  coordinatorTopLevel?: string
  realWt: string
  checkedOutBranch: string | null
}): { owned: boolean; hasSwarmBranch: boolean } {
  const convLower = input.conversationId.toLowerCase()
  const convPrefix = convLower.slice(0, 8)
  const memberLower = input.memberName.trim().toLowerCase()
  const convBrainDir = input.realBrainDir !== null ? join(input.realBrainDir, input.conversationId) : null
  const underBrain = convBrainDir !== null && input.realWt.startsWith(`${convBrainDir}${sep}`)
  const brainSegs = underBrain ? input.realWt.slice(convBrainDir!.length + 1).toLowerCase().split(sep) : []
  const brainOwned = underBrain && memberLower.length > 0 && brainSegs.includes(memberLower)

  const relSwarm = extractRelSwarmWorktreePath(input.realWt, input.repoTop, input.coordinatorTopLevel)
  const underConvSwarmDir = matchesMemberTail(
    relSwarm ? stripConversationPrefix(relSwarm, convLower, convPrefix) : null,
    memberLower,
    sep,
  )
  const hasSwarmBranch = isSafeSwarmBranchName(input.checkedOutBranch)
  const branchOwned = matchesMemberTail(
    hasSwarmBranch
      ? stripConversationPrefix(input.checkedOutBranch!.toLowerCase().slice('swarm/'.length), convLower, convPrefix)
      : null,
    memberLower,
    '/',
  )

  if (input.checkedOutBranch === null) return { owned: brainOwned, hasSwarmBranch: false }
  if (!hasSwarmBranch || (!brainOwned && !branchOwned)) return { owned: false, hasSwarmBranch }
  if (relSwarm !== null && !underBrain && !underConvSwarmDir) return { owned: false, hasSwarmBranch }
  return { owned: true, hasSwarmBranch }
}

export interface ExpectedNativeRepoContext {
  readonly commonGitDir: string
  readonly coordinatorTopLevel: string
}

export interface InspectedNativeWorktree {
  readonly resolvedWt: string
  readonly realWt: string
  readonly commonGitDir: string
  readonly repoTop: string
  readonly checkedOutBranch: string | null
  readonly porcelainZ: string
  readonly wtHead: string
}

export interface NativeSwarmCleanupIo {
  readRoster(
    brainDir: string,
    conversationId: string,
  ): { roster: Record<string, unknown>; membersPath: string } | null
  writeRoster(
    brainDir: string,
    conversationId: string,
    membersPath: string,
    roster: Record<string, unknown>,
  ): boolean
  isGhostRoster(brainDir: string, conversationId: string, roster: Record<string, unknown>): boolean
  resolveExpectedRepo(dir: string | null | undefined): ExpectedNativeRepoContext | null
  tryRealpath(targetPath: string): string | null
  pathExists(targetPath: string): boolean
  inspectMemberWorktree(
    rawPath: string,
    expectedRepo?: ExpectedNativeRepoContext,
  ): InspectedNativeWorktree | null
  isMergedIntoTargetHead(targetCwd: string, ref: string): boolean
  unlinkApprovedUntrackedFiles(realWt: string, relPaths: readonly string[]): boolean
  removeWorktree(targetCwd: string, realWt: string): boolean
  deleteMergedBranch(targetCwd: string, branch: string): void
}

export function resolveCandidateWorktreePath(
  memberName: string,
  rawVal: unknown,
  includeStoppedChildren: boolean,
  includeUnreapedChildren: boolean,
): string | null {
  const rec = recordOf(rawVal)
  if (!rec || isCoordinatorEntry(memberName, rec)) return null
  const isKilled = rec.killed === true
  const isStopped = asTrimmedStr(rec.phase).toUpperCase() === 'STOPPED'
  if (!isKilled && !(includeStoppedChildren && isStopped) && !includeUnreapedChildren) return null
  const wsMode = asTrimmedStr(rec.workspace_mode).toLowerCase()
  const wsRawPath = asTrimmedStr(rec.workspace)
  if ((wsMode !== 'share' && wsMode !== 'branch') || !wsRawPath.startsWith('/')) return null
  return wsRawPath
}

function sweepSingleMemberWorktree(input: {
  io: NativeSwarmCleanupIo
  realBrainDir: string | null
  conversationId: string
  memberName: string
  wsRawPath: string
  expectedRepo: ExpectedNativeRepoContext | undefined
  allowRemove: boolean
}): { cleaned?: string; preserved?: string } {
  const inspected = input.io.inspectMemberWorktree(input.wsRawPath, input.expectedRepo)
  if (!inspected) return {}
  const ownership = verifyNativeWorktreeOwnership({
    realBrainDir: input.realBrainDir,
    conversationId: input.conversationId,
    memberName: input.memberName,
    repoTop: inspected.repoTop,
    coordinatorTopLevel: input.expectedRepo?.coordinatorTopLevel,
    realWt: inspected.realWt,
    checkedOutBranch: inspected.checkedOutBranch,
  })
  if (!ownership.owned) return {}

  const mergeTargetCwd = input.expectedRepo?.coordinatorTopLevel ?? inspected.repoTop
  const statusCheck = isTransientNativeWorktreePorcelain(inspected.porcelainZ)
  if (!statusCheck.clean || !inspected.wtHead) {
    return { preserved: inspected.resolvedWt }
  }
  if (!input.io.isMergedIntoTargetHead(mergeTargetCwd, inspected.wtHead)) {
    return { preserved: inspected.resolvedWt }
  }
  if (
    ownership.hasSwarmBranch &&
    inspected.checkedOutBranch !== null &&
    !input.io.isMergedIntoTargetHead(mergeTargetCwd, `refs/heads/${inspected.checkedOutBranch}`)
  ) {
    return { preserved: inspected.resolvedWt }
  }
  if (!input.allowRemove) {
    return {}
  }
  if (
    statusCheck.transientRelPaths.length > 0 &&
    !input.io.unlinkApprovedUntrackedFiles(inspected.realWt, statusCheck.transientRelPaths)
  ) {
    return { preserved: inspected.resolvedWt }
  }
  if (!input.io.removeWorktree(mergeTargetCwd, inspected.realWt)) {
    return input.io.pathExists(inspected.resolvedWt) ? { preserved: inspected.resolvedWt } : {}
  }
  if (ownership.hasSwarmBranch && inspected.checkedOutBranch !== null) {
    input.io.deleteMergedBranch(mergeTargetCwd, inspected.checkedOutBranch)
  }
  return { cleaned: inspected.resolvedWt }
}

function sweepNativeSwarmWorktreesWithIo(opts: {
  io: NativeSwarmCleanupIo
  brainDir: string
  conversationId: string
  members: Record<string, unknown>
  expectedWorkspaceCwd?: string | null
  includeStoppedChildren: boolean
  allowRemove: boolean
}): { cleanedWorktrees: string[]; preservedDirtyWorktrees: string[] } {
  const hasExpectedCwd = opts.expectedWorkspaceCwd !== undefined && opts.expectedWorkspaceCwd !== null
  const expectedRepo = hasExpectedCwd
    ? opts.io.resolveExpectedRepo(opts.expectedWorkspaceCwd) ?? undefined
    : undefined
  if (hasExpectedCwd && !expectedRepo) {
    return { cleanedWorktrees: [], preservedDirtyWorktrees: [] }
  }
  const realBrainDir = opts.io.tryRealpath(opts.brainDir)
  const cleanedWorktrees: string[] = []
  const preservedDirtyWorktrees: string[] = []
  const seenPreserved = new Set<string>()

  for (const [memberName, rawVal] of Object.entries(opts.members)) {
    const wsRawPath = resolveCandidateWorktreePath(
      memberName,
      rawVal,
      opts.includeStoppedChildren,
      !opts.allowRemove && opts.includeStoppedChildren,
    )
    if (!wsRawPath) continue
    const outcome = sweepSingleMemberWorktree({
      io: opts.io,
      realBrainDir,
      conversationId: opts.conversationId,
      memberName,
      wsRawPath,
      expectedRepo,
      allowRemove: opts.allowRemove,
    })
    if (outcome.cleaned) cleanedWorktrees.push(outcome.cleaned)
    if (outcome.preserved && preservedDirtyWorktrees.length < MAX_PRESERVED_DIRTY_WORKTREES) {
      const label = formatPreservedWorktreeName(memberName, outcome.preserved, seenPreserved)
      if (label) preservedDirtyWorktrees.push(label)
    }
  }
  return { cleanedWorktrees, preservedDirtyWorktrees }
}

export function cleanupKilledNativeSwarmWorktreesWithIo(
  io: NativeSwarmCleanupIo,
  brainDir: string,
  conversationId: string | null | undefined,
  expectedWorkspaceCwd?: string | null,
): string[] {
  if (!conversationId) return []
  const loaded = io.readRoster(brainDir, conversationId)
  const members = recordOf(loaded?.roster.members)
  if (!loaded || !members) return []
  return sweepNativeSwarmWorktreesWithIo({
    io,
    brainDir,
    conversationId,
    members,
    expectedWorkspaceCwd,
    includeStoppedChildren: false,
    allowRemove: true,
  }).cleanedWorktrees
}

export function convergeOrphanChildMembers(members: Record<string, unknown>): string[] {
  const reconciled: string[] = []
  for (const [memberName, raw] of Object.entries(members)) {
    const rec = recordOf(raw)
    if (!rec || rec.killed === true || isCoordinatorEntry(memberName, rec)) continue
    const phaseUpper = asTrimmedStr(rec.phase).toUpperCase()
    const desiredUpper = asTrimmedStr(rec.desired_state).toUpperCase()
    const wakeLower = asTrimmedStr(rec.wake_mode).toLowerCase()
    if (
      phaseUpper !== 'RUNNING' &&
      phaseUpper !== 'WAITING' &&
      desiredUpper !== 'RUNNING' &&
      wakeLower !== 'working'
    ) {
      continue
    }
    rec.phase = 'STOPPED'
    if (desiredUpper === 'RUNNING') rec.desired_state = 'STOPPED'
    if (wakeLower === 'working') rec.wake_mode = 'mentions'
    reconciled.push(memberName)
  }
  return reconciled
}

export function reconcileAndCleanupNativeSwarmWithIo(
  io: NativeSwarmCleanupIo,
  brainDir: string,
  conversationId: string | null | undefined,
  expectedWorkspaceCwd?: string | null,
  opts?: { allowRemove?: boolean },
): {
  reconciledMembers: string[]
  cleanedWorktrees: string[]
  preservedDirtyWorktrees: string[]
} {
  const empty = { reconciledMembers: [], cleanedWorktrees: [], preservedDirtyWorktrees: [] }
  if (!conversationId) return empty
  const loaded = io.readRoster(brainDir, conversationId)
  const members = recordOf(loaded?.roster.members)
  if (!loaded || !members) return empty
  if (asTrimmedStr(loaded.roster.runtime).toLowerCase() === 'remote') return empty
  if (io.isGhostRoster(brainDir, conversationId, loaded.roster)) return empty

  let allowRemove = opts?.allowRemove !== false
  let reconciledMembers: string[] = []
  if (allowRemove) {
    const converged = convergeOrphanChildMembers(members)
    if (converged.length > 0) {
      if (io.writeRoster(brainDir, conversationId, loaded.membersPath, loaded.roster)) {
        reconciledMembers = converged
      } else {
        allowRemove = false
      }
    }
  }
  const { cleanedWorktrees, preservedDirtyWorktrees } = sweepNativeSwarmWorktreesWithIo({
    io,
    brainDir,
    conversationId,
    members,
    expectedWorkspaceCwd,
    includeStoppedChildren: true,
    allowRemove,
  })
  return { reconciledMembers, cleanedWorktrees, preservedDirtyWorktrees }
}

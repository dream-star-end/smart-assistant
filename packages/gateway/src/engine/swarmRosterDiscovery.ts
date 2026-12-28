/**
 * Async symlink-safe Swarm directory discovery & `fork:"coordinator"` ghost filtering (OCV5-945).
 *
 * When a local Antigravity coordinator spawns a worker with `fork:"coordinator"`,
 * AGY CLI clones `<coordConvId>/.system_generated/swarm/` into the child worker's
 * `<workerConvId>/.system_generated/swarm/` and rewrites `"swarm_id"` to `<workerConvId>`.
 * Because the fork happens AFTER the parent swarm was initialized, the child's ghost
 * `members.json` has a newer `mtime` than the parent coordinator's directory.
 *
 * Uses `node:fs/promises` exclusively (zero synchronous I/O, zero empty catches) while
 * enforcing strict `O_NOFOLLOW` + `lstat` + `fh.stat()` dev/ino verification.
 */
import { createLimitRegistry } from '@openclaude/kernel'
import { constants as fsConstants } from 'node:fs'
import { type FileHandle, lstat, open, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import {
  extractLocalGhostSignal,
  extractOwnedChildConvIds,
  hasAuthoritativeCoordinatorRoster,
} from './antigravitySwarmCleanup.js'

const CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const limits = createLimitRegistry()
limits.register({
  id: 'gateway.swarm.roster_json_bytes', domain: 'gateway.swarm', tier: 'L2_budget',
  unit: 'bytes', value: 512 * 1024, owner: 'gateway',
  rationale: 'Reject an oversize roster before reading untrusted JSON during coordinator discovery.',
  onHit: 'fail_loud', tunable: false,
})
const MAX_ROSTER_JSON_BYTES = limits.resolve('gateway.swarm.roster_json_bytes')

export interface DiscoveredSwarmDirectory {
  readonly brainDir: string
  readonly conversationId: string
  readonly swarmDir: string
  readonly updatedAtMs: number
  readonly title: string
}

interface CandidateRosterEntry {
  readonly conversationId: string
  readonly lowerId: string
  readonly swarmDir: string
  readonly updatedAtMs: number
  readonly roster: Record<string, unknown>
}

async function lstatOrNull(targetPath: string) {
  try {
    return await lstat(targetPath)
  } catch {
    return null
  }
}

async function resolveCandidateSwarmDir(
  brainDir: string,
  realBrainPrefix: string,
  conversationId: string,
): Promise<string | null> {
  if (!CONVERSATION_ID_RE.test(conversationId)) return null
  let cur = brainDir
  for (const seg of [conversationId, '.system_generated', 'swarm']) {
    cur = path.join(cur, seg)
    const st = await lstatOrNull(cur)
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return null
  }
  try {
    const realSwarmDir = await realpath(cur)
    return realSwarmDir.startsWith(realBrainPrefix) ? realSwarmDir : null
  } catch {
    return null
  }
}

async function readMembersJsonObjectSafe(
  realSwarmDir: string,
): Promise<{ roster: Record<string, unknown>; mtimeMs: number } | null> {
  const membersPath = path.join(realSwarmDir, 'members.json')
  const lst = await lstatOrNull(membersPath)
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return null
  let fh: FileHandle | null = null
  try {
    const flags =
      fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
    fh = await open(membersPath, flags)
    const fst = await fh.stat()
    if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino) return null
    if (fst.size <= 0 || fst.size > MAX_ROSTER_JSON_BYTES) return null
    const raw = await fh.readFile({ encoding: 'utf8' })
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return { roster: parsed as Record<string, unknown>, mtimeMs: fst.mtimeMs }
  } catch {
    return null
  } finally {
    if (fh !== null) {
      await fh.close().catch(() => undefined)
    }
  }
}

async function readCandidateRosterSafe(
  brainDir: string,
  realBrainPrefix: string,
  conversationId: string,
): Promise<CandidateRosterEntry | null> {
  const realSwarmDir = await resolveCandidateSwarmDir(brainDir, realBrainPrefix, conversationId)
  if (!realSwarmDir) return null
  const loaded = await readMembersJsonObjectSafe(realSwarmDir)
  if (!loaded) return null

  let updatedAtMs = loaded.mtimeMs
  const boardStat = await lstatOrNull(path.join(realSwarmDir, 'board.jsonl'))
  if (boardStat && !boardStat.isSymbolicLink() && boardStat.isFile()) {
    updatedAtMs = Math.max(updatedAtMs, boardStat.mtimeMs)
  }
  return {
    conversationId,
    lowerId: conversationId.toLowerCase(),
    swarmDir: realSwarmDir,
    updatedAtMs,
    roster: loaded.roster,
  }
}

function extractCoordinatorParentConvId(roster: Record<string, unknown>): string | null {
  const membersRaw = roster.members
  if (!membersRaw || typeof membersRaw !== 'object' || Array.isArray(membersRaw)) return null
  const coord = (membersRaw as Record<string, unknown>).coordinator
  if (!coord || typeof coord !== 'object' || Array.isArray(coord)) return null
  const rec = coord as Record<string, unknown>
  const raw =
    typeof rec.conversation_id === 'string'
      ? rec.conversation_id.trim()
      : typeof rec.conversationId === 'string'
        ? rec.conversationId.trim()
        : ''
  return raw && CONVERSATION_ID_RE.test(raw) ? raw.toLowerCase() : null
}

export function isClonedCoordinatorMismatch(
  conversationId: string,
  roster: Record<string, unknown> | null | undefined,
): boolean {
  if (!roster || !CONVERSATION_ID_RE.test(conversationId)) return false
  return extractLocalGhostSignal(conversationId, roster)
}

export function hasValidCoordinatorMemberStructure(
  conversationId: string,
  roster: Record<string, unknown>,
): boolean {
  return hasAuthoritativeCoordinatorRoster(conversationId, roster)
}

function collectChildWorkerConversationIds(
  roster: Record<string, unknown>,
  ownerLowerId: string,
): string[] {
  return [...extractOwnedChildConvIds(ownerLowerId, roster)]
}

async function scanAllBrainCandidates(brainDir: string): Promise<CandidateRosterEntry[]> {
  const rootStat = await lstatOrNull(brainDir)
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return []
  let realBrain: string
  try {
    realBrain = await realpath(brainDir)
  } catch {
    return []
  }
  const prefix = realBrain.endsWith(path.sep) ? realBrain : `${realBrain}${path.sep}`
  let entries: string[]
  try {
    entries = await readdir(brainDir)
  } catch {
    return []
  }
  const candidates: CandidateRosterEntry[] = []
  for (const name of entries) {
    if (!CONVERSATION_ID_RE.test(name)) continue
    const candidate = await readCandidateRosterSafe(brainDir, prefix, name)
    if (candidate) candidates.push(candidate)
  }
  return candidates
}

function computeGhostChildMap(candidates: readonly CandidateRosterEntry[]): Map<string, string> {
  const validByLower = new Map<string, CandidateRosterEntry>()
  const childrenByOwner = new Map<string, Set<string>>()
  for (const c of candidates) {
    if (!hasValidCoordinatorMemberStructure(c.conversationId, c.roster)) continue
    validByLower.set(c.lowerId, c)
    childrenByOwner.set(c.lowerId, new Set(collectChildWorkerConversationIds(c.roster, c.lowerId)))
  }

  const childToParent = new Map<string, string>()
  for (const [ownerLower, children] of childrenByOwner.entries()) {
    const owner = validByLower.get(ownerLower)!
    for (const childLower of children) {
      const childOwnChildren = childrenByOwner.get(childLower)
      if (childOwnChildren?.has(ownerLower)) {
        const childEntry = validByLower.get(childLower)
        if (childEntry && childEntry.updatedAtMs < owner.updatedAtMs) continue
      }
      if (!childToParent.has(childLower)) {
        childToParent.set(childLower, owner.conversationId)
      }
    }
  }
  return childToParent
}

/**
 * Return `true` when `<brainDir>/<conversationId>/.system_generated/swarm` is a
 * `fork:"coordinator"` ghost swarm directory.
 */
export async function isForkedWorkerGhostSwarm(
  brainDir: string,
  conversationId: string,
): Promise<boolean> {
  if (!CONVERSATION_ID_RE.test(conversationId)) return false
  const candidates = await scanAllBrainCandidates(brainDir)
  if (candidates.length === 0) return false
  const lowerTarget = conversationId.toLowerCase()
  const self = candidates.find((c) => c.lowerId === lowerTarget)
  if (self && isClonedCoordinatorMismatch(conversationId, self.roster)) return true

  const childToParent = computeGhostChildMap(candidates)
  if (childToParent.has(lowerTarget)) return true
  for (const other of candidates) {
    if (other.lowerId === lowerTarget) continue
    if (!hasValidCoordinatorMemberStructure(other.conversationId, other.roster)) continue
    if (collectChildWorkerConversationIds(other.roster, other.lowerId).includes(lowerTarget)) {
      return true
    }
  }
  return false
}

/**
 * If `conversationId` is a `fork:"coordinator"` child worker ghost inside `brainDir`,
 * return its authoritative parent coordinator `conversationId`; otherwise return `conversationId`.
 */
export async function resolveCoordinatorSwarmIdInBrain(
  brainDir: string,
  conversationId: string,
): Promise<string | null> {
  if (!CONVERSATION_ID_RE.test(conversationId)) return null
  const candidates = await scanAllBrainCandidates(brainDir)
  const lowerTarget = conversationId.toLowerCase()
  const childToParent = computeGhostChildMap(candidates)
  const mappedParent = childToParent.get(lowerTarget)
  if (mappedParent) {
    let cur = mappedParent
    for (let depth = 0; depth < 4; depth += 1) {
      const next = childToParent.get(cur.toLowerCase())
      if (!next || next.toLowerCase() === cur.toLowerCase()) break
      cur = next
    }
    return cur
  }
  const self = candidates.find((c) => c.lowerId === lowerTarget)
  if (self && !hasValidCoordinatorMemberStructure(self.conversationId, self.roster)) {
    const coordConv = extractCoordinatorParentConvId(self.roster)
    const parentEntry = coordConv ? candidates.find((c) => c.lowerId === coordConv) : undefined
    if (parentEntry && hasValidCoordinatorMemberStructure(parentEntry.conversationId, parentEntry.roster)) {
      return parentEntry.conversationId
    }
    return null
  }
  return conversationId
}

/**
 * List all valid non-ghost coordinator swarm directories in `brainDir`, newest first.
 */
export async function listValidSwarmDirectories(
  brainDir: string,
): Promise<DiscoveredSwarmDirectory[]> {
  const candidates = await scanAllBrainCandidates(brainDir)
  if (candidates.length === 0) return []
  const childToParent = computeGhostChildMap(candidates)
  const valid: DiscoveredSwarmDirectory[] = []
  for (const c of candidates) {
    if (childToParent.has(c.lowerId)) continue
    if (!hasValidCoordinatorMemberStructure(c.conversationId, c.roster)) continue
    valid.push({
      brainDir,
      conversationId: c.conversationId,
      swarmDir: c.swarmDir,
      updatedAtMs: c.updatedAtMs,
      title: typeof c.roster.title === 'string' ? c.roster.title : '',
    })
  }
  valid.sort((a, b) =>
    b.updatedAtMs !== a.updatedAtMs
      ? b.updatedAtMs - a.updatedAtMs
      : a.conversationId.localeCompare(b.conversationId),
  )
  return valid
}

/**
 * Discover the newest authoritative coordinator swarm directory under `brainDir`,
 * automatically skipping `fork:"coordinator"` worker ghost directories and malformed stubs.
 */
export async function discoverLatestSwarmDirectory(
  brainDir: string,
): Promise<DiscoveredSwarmDirectory | null> {
  const valid = await listValidSwarmDirectories(brainDir)
  return valid[0] ?? null
}

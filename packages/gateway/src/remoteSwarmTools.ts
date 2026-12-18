/**
 * Extracted MCP tool handlers (`post_message`, `read_board`, `swarm` status/channel/add)
 * for `RemoteSwarmRuntime` to keep `remoteSwarmRuntime.ts` modular and below file-size limits.
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import { SWARM_MAX_CHANNELS, SWARM_MAX_MEMBERS } from '@openclaude/protocol'
import type { TrustedSwarmPlaybookPolicy } from './engine/swarmPlaybookExpand.js'
import { isSwarmMonitorAgentName } from './engine/swarmStallMonitor.js'
import { offloadPayloadIfOversized } from './payloadOffloadGate.js'
import {
  type BoardPostRecord,
  type RemoteSwarmLocation,
  type RosterFile,
  type RosterMemberRecord,
  type RosterPlaybookPolicyRecord,
  readBoardPostsFromDisk,
  readBoardPostsSinceSeq,
} from './remoteSwarmLocks.js'
import {
  formatRemoteSwarmModelsResponse,
  readMemberEffort,
  resolveRemoteSwarmMemberModel,
  writeMemberEffort,
} from './remoteSwarmModelPolicy.js'
import {
  createWorkerGitWorktree,
  isGitWorktreeUnsafeToDelete,
  probeGitWorkspaceState,
  removeWorkerGitWorktree,
  worktreePathForWorker,
} from './remoteSwarmReconcile.js'
import {
  DEFAULT_READ_BOARD_MAX_BYTES,
  MAX_READ_BOARD_MAX_BYTES,
  MAX_READ_BOARD_SEQS,
  executeReadBoardBySeqs,
  fitPostsToSerializedEnvelopeBudget,
} from './remoteSwarmSeqIndex.js'
import { isReadOnlySwarmRole, isSwarmMemberEffectiveReadOnly } from './remoteSwarm/types.js'

export { DEFAULT_READ_BOARD_MAX_BYTES, MAX_READ_BOARD_MAX_BYTES, MAX_READ_BOARD_SEQS }

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L1_protocol', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'gateway.remote_swarm_tools', tier, unit, rationale, onHit, owner: 'gateway', value }); return _lim.resolve(id) }
export const MEMBER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
export const CHANNEL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
export const RESERVED_MEMBER_NAMES = new Set(['all', 'coordinator'])
export const DEFAULT_READ_BOARD_LIMIT = reg('gateway.remote_swarm_tools.default_read_board_limit', 50, 'posts', 'Default post count returned by swarm read_board tool', 'L2_budget', 'paginate')
export const MAX_READ_BOARD_LIMIT = reg('gateway.remote_swarm_tools.max_read_board_limit', 200, 'posts', 'Maximum post count accepted by swarm read_board tool', 'L1_protocol', 'paginate')
export const MAX_SWARM_POST_CHARS = reg('gateway.remote_swarm_tools.max_swarm_post_chars', 24_000, 'chars', 'Maximum character length of a single swarm board post before offload', 'L1_protocol', 'truncate_with_ref')
const MAX_SHARD_ADD = reg('gateway.remote_swarm_tools.max_shard_add', 8, 'workers', 'Maximum sharded workers spawned by a single swarm add call', 'L2_budget')

export interface RemoteSwarmToolHost {
  readonly location: RemoteSwarmLocation
  readonly model: string
  readonly effort?: string
  readonly allowedModels?: readonly string[]
  readonly workspaceCwd: string
  readonly playbookPolicy?: TrustedSwarmPlaybookPolicy
  isWorkerRunning(name: string): boolean
  getInterruptGeneration(): number
  isSessionStopped(expectedGeneration: number): boolean
  readRoster(): Promise<RosterFile>
  mutateRoster<T>(fn: (roster: RosterFile) => T): Promise<T>
  appendBoardPost(input: {
    agent: string
    text: string
    channel?: string
    kind?: string
    control?: Record<string, unknown>
    requestId?: string
    expectedGeneration?: number
    onRecordedOffset?: (byteOffset: number) => void
  }): Promise<BoardPostRecord | null>
}

export function inferMemberRole(name: string): RosterMemberRecord['role'] {
  const lower = name.toLowerCase()
  if (lower === 'coordinator') return 'coordinator'
  if (/^narrator(?:-\d+)?$/.test(lower)) return 'narrator'
  if (/^monitor(?:-\d+)?$/.test(lower)) return 'monitor'
  if (/verif|review|audit|qa|test/.test(lower)) return 'verifier'
  return 'worker'
}

export async function executePostMessageTool(
  host: RemoteSwarmToolHost,
  caller: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const rawText = typeof args.text === 'string' ? args.text.trim() : ''
  if (!rawText) throw new Error('SWARM_POST_EMPTY')
  const gatedPost =
    rawText.length > MAX_SWARM_POST_CHARS
      ? offloadPayloadIfOversized({
          workspaceDir: host.location.swarmDir,
          sessionId: host.location.swarmId,
          category: `swarm-post-${caller}`,
          label: `swarm:${caller}`,
          content: rawText,
          inlineMaxChars: MAX_SWARM_POST_CHARS,
        })
      : null
  const text = gatedPost ? gatedPost.text : rawText
  const roster = await host.readRoster()
  const requestedCh = typeof args.channel === 'string' ? args.channel.trim().toLowerCase() : ''
  let channel: string
  if (requestedCh) {
    if (requestedCh !== 'main') {
      if (!roster.channels[requestedCh]) {
        throw new Error(`SWARM_CHANNEL_NOT_FOUND:${requestedCh}`)
      }
      if (roster.channels[requestedCh]?.archived) {
        throw new Error(`SWARM_CHANNEL_ARCHIVED:${requestedCh}`)
      }
    }
    channel = requestedCh
  } else {
    const workerChannel =
      caller === 'coordinator'
        ? undefined
        : (roster.members[caller]?.channels ?? ['main']).find(
            (c) => c !== 'main' && roster.channels[c] && !roster.channels[c]?.archived,
          )
    channel = workerChannel ?? 'main'
  }
  const post = await host.appendBoardPost({ agent: caller, channel, text })
  if (!post) throw new Error('SWARM_POST_INTERRUPTED')
  return {
    ok: true,
    seq: post.seq,
    channel: post.channel,
    time: post.time,
    ...(gatedPost?.offloaded
      ? {
          truncated: true,
          warning: `Post exceeded ${MAX_SWARM_POST_CHARS} chars and was offloaded to disk.`,
          ...(gatedPost.artifactPath ? { artifact_path: gatedPost.artifactPath } : {}),
        }
      : {}),
  }
}

function parseReadBoardMaxBytes(args: Record<string, unknown>): number {
  const raw =
    typeof args.maxBytes === 'number' && Number.isFinite(args.maxBytes)
      ? Math.floor(args.maxBytes)
      : typeof args.max_bytes === 'number' && Number.isFinite(args.max_bytes)
        ? Math.floor(args.max_bytes)
        : DEFAULT_READ_BOARD_MAX_BYTES
  return Math.max(1_024, Math.min(MAX_READ_BOARD_MAX_BYTES, raw))
}

async function advanceMemberCursorIfContiguous(
  host: RemoteSwarmToolHost,
  roster: RosterFile,
  caller: string,
  channelFilter: string,
  since: number,
  nextSince: number,
): Promise<void> {
  if (channelFilter || !roster.members[caller]) return
  await host.mutateRoster((r) => {
    const m = r.members[caller]
    if (!m) return
    const curAck = m.last_read_seq ?? 0
    if (m.last_completed_seq === undefined) m.last_completed_seq = curAck
    if (since <= curAck && nextSince > curAck) m.last_read_seq = nextSince
  })
}

export async function executeReadBoardTool(
  host: RemoteSwarmToolHost,
  caller: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const maxBytes = parseReadBoardMaxBytes(args)
  const channelFilter = typeof args.channel === 'string' ? args.channel.trim() : ''
  const roster = await host.readRoster()
  const memberChannels = roster.members[caller]?.channels ?? ['main']
  const postFilter = (p: BoardPostRecord): boolean => {
    if (channelFilter === '*') return true
    if (channelFilter) return p.channel === channelFilter
    if (caller === 'coordinator') return true
    return p.channel === 'main' || memberChannels.includes(p.channel)
  }
  // B10: Dispatch strictly on `seqs` parameter presence so `seqs: []` NEVER falls through
  // to `since = 0` or mutates `last_read_seq` on disk. Explicit `#seq` citations may pull up
  // posts across non-archived channels unless `channel` filter was explicitly specified.
  if (args.seqs !== undefined) {
    const seqsChannelFilter = (p: BoardPostRecord): boolean => {
      if (roster.channels[p.channel]?.archived) return false
      if (!channelFilter || channelFilter === '*') return true
      return p.channel === channelFilter
    }
    return executeReadBoardBySeqs({
      swarmDir: host.location.swarmDir,
      rawSeqs: args.seqs,
      rawMaxBytes: maxBytes,
      postFilter: seqsChannelFilter,
    })
  }
  const since =
    typeof args.since === 'number' && Number.isFinite(args.since) && args.since >= 0
      ? Math.floor(args.since)
      : 0
  const rawLimit =
    typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.floor(args.limit)
      : DEFAULT_READ_BOARD_LIMIT
  const limit = Math.max(1, Math.min(MAX_READ_BOARD_LIMIT, rawLimit))
  const batch = readBoardPostsSinceSeq(host.location.swarmDir, since, {
    maxPosts: limit,
    maxBytes: 2 * 1024 * 1024,
    filter: postFilter,
  })
  const computeNextSince = (posts: BoardPostRecord[]): number =>
    posts.length > 0 ? posts[posts.length - 1]!.seq : batch.lastScannedSeq
  const buildSinceEnvelope = (posts: BoardPostRecord[], byteBudgetHit: boolean): Record<string, unknown> => ({
    ok: true,
    head_seq: batch.headSeq,
    next_since: computeNextSince(posts),
    truncated: batch.hasMore || byteBudgetHit,
    byte_budget_hit: byteBudgetHit,
    max_bytes: maxBytes,
    total_matching: posts.length,
    posts,
  })
  const fitted = fitPostsToSerializedEnvelopeBudget(
    batch.posts,
    maxBytes,
    `… [truncated to fit read_board maxBytes=${maxBytes}]`,
    buildSinceEnvelope,
  )
  const nextSince = computeNextSince(fitted.posts)
  await advanceMemberCursorIfContiguous(host, roster, caller, channelFilter, since, nextSince)
  return buildSinceEnvelope(fitted.posts, fitted.byteBudgetHit)
}

export async function executeSwarmStatusAction(
  host: RemoteSwarmToolHost,
): Promise<Record<string, unknown>> {
  const roster = await host.readRoster()
  const allPosts = readBoardPostsFromDisk(host.location.swarmDir)
  const headSeq = allPosts.reduce((m, p) => Math.max(m, p.seq), 0)
  const members = Object.entries(roster.members).map(([name, m]) => {
    const memberEffort = readMemberEffort(m)
    const effectiveRo = isSwarmMemberEffectiveReadOnly(
      name,
      m,
      host.playbookPolicy ?? roster.playbook_policy,
    )
    return {
      name,
      role: m.role,
      model: m.model,
      ...(memberEffort ? { effort: memberEffort } : {}),
      ...(effectiveRo ? { read_only: true } : {}),
      status: m.killed
        ? 'killed'
        : host.isWorkerRunning(name) || (name === 'coordinator' && m.phase === 'RUNNING')
          ? 'working'
          : m.phase === 'STOPPED'
            ? 'stopped'
            : 'waiting',
      channels: m.channels,
      workspace: effectiveRo ? host.workspaceCwd : (m.workspace?.path ?? host.workspaceCwd),
      workspace_mode: effectiveRo ? 'inherit' : (m.workspace?.mode ?? 'inherit'),
    }
  })
  return {
    ok: true,
    swarm_id: host.location.swarmId,
    title: roster.title,
    head_seq: headSeq,
    members,
    channels: Object.entries(roster.channels).map(([name, ch]) => ({
      name,
      ...(ch.topic ? { topic: ch.topic } : {}),
      ...(ch.archived ? { archived: true } : {}),
    })),
  }
}

export async function executeSwarmChannelAction(
  host: RemoteSwarmToolHost,
  caller: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const op = typeof args.op === 'string' ? args.op.trim().toLowerCase() : 'list'
  if (op === 'list') {
    const roster = await host.readRoster()
    return {
      ok: true,
      channels: Object.entries(roster.channels).map(([name, ch]) => ({
        name,
        ...(ch.topic ? { topic: ch.topic } : {}),
        ...(ch.archived ? { archived: true } : {}),
        subscribers: Object.values(roster.members).filter(
          (m) => !m.killed && (m.channels ?? []).includes(name),
        ).length,
      })),
    }
  }
  const chName = typeof args.channel === 'string' ? args.channel.trim().toLowerCase() : ''
  if (!CHANNEL_NAME_RE.test(chName) || chName === 'main') {
    throw new Error('SWARM_CHANNEL_NAME_INVALID')
  }
  if (op === 'create') {
    const topic = typeof args.topic === 'string' ? args.topic.trim().slice(0, 160) : undefined
    await host.mutateRoster((roster) => {
      if (Object.keys(roster.channels).length >= SWARM_MAX_CHANNELS && !roster.channels[chName]) {
        throw new Error('SWARM_CHANNEL_LIMIT_REACHED')
      }
      roster.channels[chName] = { ...(topic ? { topic } : {}), creator: caller, archived: false }
    })
    return { ok: true, channel: chName, topic }
  }
  if (op === 'archive') {
    await host.mutateRoster((roster) => {
      if (!roster.channels[chName]) throw new Error('SWARM_CHANNEL_NOT_FOUND')
      roster.channels[chName]!.archived = true
    })
    return { ok: true, channel: chName, archived: true }
  }
  if (op === 'subscribe' || op === 'unsubscribe' || op === 'join' || op === 'leave') {
    const target =
      typeof args.name === 'string' && args.name.trim() ? args.name.trim().toLowerCase() : caller
    const channels = await host.mutateRoster((roster) => {
      const member = roster.members[target]
      if (!member) throw new Error('SWARM_MEMBER_NOT_FOUND')
      if (!roster.channels[chName]) throw new Error('SWARM_CHANNEL_NOT_FOUND')
      const set = new Set(member.channels ?? ['main'])
      if (op === 'subscribe' || op === 'join') set.add(chName)
      else set.delete(chName)
      set.add('main')
      member.channels = [...set]
      return member.channels
    })
    return { ok: true, name: target, channels }
  }
  throw new Error(`SWARM_CHANNEL_OP_UNSUPPORTED:${op}`)
}

function matchesPlaybookReadOnlyRole(
  specName: string,
  baseName: string,
  readOnlyRoles: readonly string[] | undefined,
): boolean {
  if (!readOnlyRoles || readOnlyRoles.length === 0) return false
  for (const roleName of readOnlyRoles) {
    const r = roleName.trim().toLowerCase()
    if (!r) continue
    if (specName === r || baseName === r) return true
    if (specName.startsWith(`${r}-`) && /^\d+$/.test(specName.slice(r.length + 1))) return true
  }
  return false
}

function resolveEffectivePlaybookPolicy(
  hostPolicy: TrustedSwarmPlaybookPolicy | undefined,
  rosterPolicy: RosterPlaybookPolicyRecord | undefined,
): RosterPlaybookPolicyRecord | undefined {
  if (hostPolicy) {
    return {
      id: hostPolicy.playbookId,
      ...(hostPolicy.coordinatorReadOnly ? { coordinator_read_only: true } : {}),
      ...(hostPolicy.allWorkersReadOnly ? { all_workers_read_only: true } : {}),
      ...(hostPolicy.readOnlyRoles.length > 0 ? { read_only_roles: [...hostPolicy.readOnlyRoles] } : {}),
    }
  }
  return rosterPolicy
}

function isMemberForcedReadOnly(input: {
  specName: string
  baseName: string
  args: Record<string, unknown>
  callerRec: RosterMemberRecord | undefined
  policy: RosterPlaybookPolicyRecord | undefined
}): boolean {
  if (input.args.read_only === true || input.args.readOnly === true) return true
  if (isReadOnlySwarmRole(typeof input.args.role === 'string' ? input.args.role : undefined)) return true
  if (isReadOnlySwarmRole(inferMemberRole(input.specName))) return true
  if (input.callerRec?.read_only === true || isReadOnlySwarmRole(input.callerRec?.role)) return true
  if (input.policy?.coordinator_read_only === true || input.policy?.all_workers_read_only === true) return true
  return matchesPlaybookReadOnlyRole(input.specName, input.baseName, input.policy?.read_only_roles)
}

function validateWritableSpecsGitPrecheck(
  host: RemoteSwarmToolHost,
  requestedWorkspace: 'inherit' | 'share' | 'branch',
  writableSpecs: ReadonlyArray<{ name: string }>,
): void {
  if (requestedWorkspace === 'inherit' || writableSpecs.length === 0) return
  const probe = probeGitWorkspaceState(host.workspaceCwd)
  if (probe.state === 'git_error') {
    throw new Error(`SWARM_GIT_PROBE_FAILED: cannot verify git repository (${host.workspaceCwd}): ${probe.reason}`)
  }
  if (probe.state === 'non_git') {
    throw new Error(`SWARM_WORKTREE_CREATE_FAILED: workspace is not a git repository (${host.workspaceCwd})`)
  }
  for (const spec of writableSpecs) {
    const wtPath = worktreePathForWorker(probe.repoTop, host.location.swarmId, spec.name)
    if (existsSync(wtPath) && isGitWorktreeUnsafeToDelete(probe.repoTop, wtPath)) {
      throw new Error(`SWARM_WORKTREE_CREATE_FAILED: existing worktree has uncommitted or unmerged changes (${wtPath})`)
    }
  }
}

function pruneExpiredPendingAdds(roster: RosterFile, now: number, ttlMs: number): void {
  if (!roster.pending_adds) return
  for (const [k, rec] of Object.entries(roster.pending_adds)) {
    if (!rec || now - rec.created_at > ttlMs) delete roster.pending_adds[k]
  }
  if (Object.keys(roster.pending_adds).length === 0) delete roster.pending_adds
}

function validateChannelCapacityForAdd(roster: RosterFile, requestedChannels: readonly string[]): string[] {
  for (const ch of requestedChannels) {
    if (ch !== 'main' && roster.channels[ch]?.archived) throw new Error(`SWARM_CHANNEL_ARCHIVED:${ch}`)
  }
  const newChannelsNeeded = requestedChannels.filter((ch) => ch !== 'main' && !roster.channels[ch])
  if (Object.keys(roster.channels).length + newChannelsNeeded.length > SWARM_MAX_CHANNELS) {
    throw new Error('SWARM_CHANNEL_LIMIT_REACHED')
  }
  return newChannelsNeeded
}

interface SwarmAddSpec {
  name: string
  fullBrief: string
  readOnly: boolean
}

type CreatedMemberWorkspace =
  | { mode: 'inherit' }
  | { mode: 'share' | 'branch'; path: string; branch?: string }

// A killed member is a historical record, still needed for worktree cleanup.
function occupiedSeats(roster: RosterFile): number {
  return Object.values(roster.members).filter((m) => !m.killed).length
}

function reserveSwarmMembersUnderLock(input: {
  roster: RosterFile
  host: RemoteSwarmToolHost
  caller: string
  baseName: string
  args: Record<string, unknown>
  specs: SwarmAddSpec[]
  requestedWorkspace: 'inherit' | 'share' | 'branch'
  requestedChannels: readonly string[]
  opId: string
  reservedNames: string[]
}): void {
  const { roster, host, caller, baseName, args, specs, requestedWorkspace, requestedChannels, opId, reservedNames } = input
  const now = Date.now()
  const effectivePolicy = resolveEffectivePlaybookPolicy(host.playbookPolicy, roster.playbook_policy)
  if (effectivePolicy) roster.playbook_policy = effectivePolicy
  const callerRec = roster.members[caller]
  for (const spec of specs) {
    spec.readOnly = isMemberForcedReadOnly({ specName: spec.name, baseName, args, callerRec, policy: effectivePolicy })
  }
  pruneExpiredPendingAdds(roster, now, 60_000)
  const activePendingCount = Object.keys(roster.pending_adds ?? {}).length
  if (occupiedSeats(roster) + activePendingCount + specs.length > SWARM_MAX_MEMBERS) {
    throw new Error('SWARM_MEMBER_LIMIT_REACHED')
  }
  validateChannelCapacityForAdd(roster, requestedChannels)
  for (const spec of specs) {
    if (roster.members[spec.name] || roster.pending_adds?.[spec.name]) {
      throw new Error(`SWARM_MEMBER_EXISTS:${spec.name}`)
    }
  }
  validateWritableSpecsGitPrecheck(host, requestedWorkspace, specs.filter((s) => !s.readOnly))
  roster.pending_adds ??= {}
  for (const spec of specs) {
    roster.pending_adds[spec.name] = { op_id: opId, created_at: now }
    reservedNames.push(spec.name)
  }
}

function commitSwarmMembersUnderLock(input: {
  roster: RosterFile
  host: RemoteSwarmToolHost
  caller: string
  addGeneration: number
  opId: string
  specs: readonly SwarmAddSpec[]
  requestedChannels: readonly string[]
  memberChannels: string[]
  workerModel: string
  workerEffort: string | undefined
  existingHead: number
  wsByMember: ReadonlyMap<string, CreatedMemberWorkspace>
}): void {
  const { roster, host, caller, addGeneration, opId, specs, requestedChannels, memberChannels, workerModel, workerEffort, existingHead, wsByMember } = input
  if (host.isSessionStopped(addGeneration)) throw new Error('SWARM_ADD_INTERRUPTED')
  const effectivePolicy = resolveEffectivePlaybookPolicy(host.playbookPolicy, roster.playbook_policy)
  if (effectivePolicy) roster.playbook_policy = effectivePolicy
  for (const spec of specs) {
    if (roster.members[spec.name]) throw new Error(`SWARM_MEMBER_EXISTS:${spec.name}`)
    if (roster.pending_adds?.[spec.name]?.op_id !== opId) throw new Error(`SWARM_ADD_RESERVATION_LOST:${spec.name}`)
  }
  if (occupiedSeats(roster) + specs.length > SWARM_MAX_MEMBERS) throw new Error('SWARM_MEMBER_LIMIT_REACHED')
  const toCreateChannels = validateChannelCapacityForAdd(roster, requestedChannels)
  for (const ch of toCreateChannels) roster.channels[ch] = { creator: caller, archived: false }
  for (const spec of specs) {
    const nextRec: RosterMemberRecord = {
      conversation_id: randomUUID(), role: inferMemberRole(spec.name), model: workerModel, phase: 'RUNNING',
      wake_mode: 'mentions', wait_since: existingHead, last_read_seq: existingHead, last_completed_seq: existingHead, killed: false,
      channels: memberChannels,
      ...(spec.readOnly ? { read_only: true } : {}),
      workspace: spec.readOnly ? { mode: 'inherit' } : (wsByMember.get(spec.name) ?? { mode: 'inherit' }),
      added_by: caller,
    }
    writeMemberEffort(nextRec, workerEffort)
    roster.members[spec.name] = nextRec
    if (roster.pending_adds) delete roster.pending_adds[spec.name]
  }
  if (roster.pending_adds && Object.keys(roster.pending_adds).length === 0) delete roster.pending_adds
}

async function rollbackFailedSwarmAdd(
  host: RemoteSwarmToolHost,
  opId: string,
  reservedNames: readonly string[],
  createdWorktrees: Array<{ name: string; ws: { mode: 'share' | 'branch'; path: string; branch?: string } }>,
): Promise<void> {
  const ownedToRollback = new Set<string>()
  try {
    await host.mutateRoster((roster) => {
      for (const name of reservedNames) {
        if (roster.pending_adds?.[name]?.op_id === opId && !roster.members[name]) {
          ownedToRollback.add(name)
          delete roster.pending_adds[name]
        }
      }
      if (roster.pending_adds && Object.keys(roster.pending_adds).length === 0) delete roster.pending_adds
    })
  } catch (rollbackErr) {
    // Fail closed: if ownership cannot be verified, do not delete any worktree.
    void rollbackErr
  }
  for (const created of createdWorktrees.reverse()) {
    if (!ownedToRollback.has(created.name)) continue
    removeWorkerGitWorktree(host.workspaceCwd, created.ws.path, { forceDirty: true, branchName: created.ws.branch })
  }
}

async function postAddedMemberBriefs(input: {
  host: RemoteSwarmToolHost
  caller: string
  primaryChannel: string
  addGeneration: number
  specs: readonly SwarmAddSpec[]
  workerModel: string
  workerEffort: string | undefined
  wsByMember: ReadonlyMap<string, CreatedMemberWorkspace>
}): Promise<Record<string, unknown>> {
  const { host, caller, primaryChannel, addGeneration, specs, workerModel, workerEffort, wsByMember } = input
  const added: Array<{ name: string; model: string; effort?: string; read_only?: boolean; workspace_mode: string; workspace: string; seq: number }> = []
  const recordedBriefLocations: Array<{ name: string; seq: number; byteOffset?: number }> = []
  let interrupted = false
  for (const spec of specs) {
    if (host.isSessionStopped(addGeneration)) { interrupted = true; break }
    const ws = spec.readOnly ? { mode: 'inherit' as const } : (wsByMember.get(spec.name) ?? { mode: 'inherit' as const })
    let briefByteOffset: number | undefined
    const post = await host.appendBoardPost({
      agent: caller, channel: primaryChannel, text: `@${spec.name} ${spec.fullBrief}`,
      kind: 'brief', expectedGeneration: addGeneration,
      onRecordedOffset: (offset) => { briefByteOffset = offset },
    })
    if (!post) { interrupted = true; break }
    recordedBriefLocations.push({ name: spec.name, seq: post.seq, ...(briefByteOffset !== undefined ? { byteOffset: briefByteOffset } : {}) })
    added.push({
      name: spec.name, model: workerModel, ...(workerEffort ? { effort: workerEffort } : {}),
      ...(spec.readOnly ? { read_only: true } : {}),
      workspace_mode: ws.mode, workspace: 'path' in ws ? ws.path : host.workspaceCwd, seq: post.seq,
    })
  }
  if (recordedBriefLocations.length > 0) {
    try {
      await host.mutateRoster((roster) => {
        for (const loc of recordedBriefLocations) {
          const rec = roster.members[loc.name]
          if (!rec) continue
          rec.brief_seq = loc.seq
          if (loc.byteOffset !== undefined) rec.brief_byte_offset = loc.byteOffset
        }
      })
    } catch (persistErr) {
      void persistErr
    }
  }
  if (!interrupted) return { ok: true, added }
  const addedNames = new Set(added.map((a) => a.name))
  const unstartedNames = specs.filter((s) => !addedNames.has(s.name)).map((s) => s.name)
  try {
    await host.mutateRoster((roster) => {
      for (const spec of specs) {
        const rec = roster.members[spec.name]
        if (rec && !rec.killed && rec.phase === 'RUNNING') rec.phase = 'STOPPED'
      }
    })
  } catch (settleErr) {
    void settleErr
  }
  return { ok: false, interrupted: true, cancelled: true, error: 'SWARM_ADD_INTERRUPTED', stopped: unstartedNames, added }
}

export async function executeSwarmAddAction(
  host: RemoteSwarmToolHost,
  caller: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  // B4: Capture cancelable generation at `add` admission so a Stop occurring while
  // creating worktrees or waiting on `.board.lock` can never post a brief or start workers.
  const addGeneration = host.getInterruptGeneration()
  const baseName = typeof args.name === 'string' ? args.name.trim().toLowerCase() : ''
  const brief = typeof args.brief === 'string' ? args.brief.trim() : ''
  if (!MEMBER_NAME_RE.test(baseName) || RESERVED_MEMBER_NAMES.has(baseName)) {
    throw new Error('SWARM_MEMBER_NAME_INVALID')
  }
  if (isSwarmMonitorAgentName(baseName)) {
    return {
      ok: true,
      skipped: true,
      managed_by_gateway: true,
      added: [],
      note: 'Clarvy (从简) gateway already runs deterministic zero-token stall monitoring for this swarm; do not spawn an LLM monitor worker.',
    }
  }
  if (!brief) throw new Error('SWARM_BRIEF_REQUIRED')

  const tasksArr = Array.isArray(args.tasks)
    ? args.tasks.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : null
  const nRaw = typeof args.n === 'number' && Number.isInteger(args.n) ? args.n : 1
  const count = tasksArr
    ? Math.min(tasksArr.length, MAX_SHARD_ADD)
    : Math.max(1, Math.min(nRaw, MAX_SHARD_ADD))
  const requestedWorkspace =
    args.workspace === 'share' || args.workspace === 'branch' ? args.workspace : 'inherit'
  const requestedChannels = Array.isArray(args.channels)
    ? [...new Set(args.channels.filter((c): c is string => typeof c === 'string' && CHANNEL_NAME_RE.test(c.trim().toLowerCase())).map((c) => c.trim().toLowerCase()))]
    : []
  const resolvedModel = resolveRemoteSwarmMemberModel(args.model, {
    defaultModel: host.model, defaultEffort: host.effort, allowedModels: host.allowedModels,
  })
  const specs: SwarmAddSpec[] =
    count === 1 && !tasksArr
      ? [{ name: baseName, fullBrief: brief, readOnly: false }]
      : Array.from({ length: count }, (_, idx) => ({
          name: `${baseName}-${idx + 1}`,
          fullBrief: tasksArr ? `${brief}\n\n[Shard Target]: ${tasksArr[idx]}` : brief,
          readOnly: false,
        }))

  const primaryChannel = requestedChannels[0] || 'main'
  const memberChannels = [...new Set(['main', ...requestedChannels])]
  const opId = randomUUID()
  const reservedNames: string[] = []
  await host.mutateRoster((roster) =>
    reserveSwarmMembersUnderLock({
      roster, host, caller, baseName, args, specs, requestedWorkspace, requestedChannels, opId, reservedNames,
    }),
  )

  const createdWorktrees: Array<{ name: string; ws: { mode: 'share' | 'branch'; path: string; branch?: string } }> = []
  const wsByMember = new Map<string, CreatedMemberWorkspace>()
  try {
    for (const spec of specs) {
      if (spec.readOnly || requestedWorkspace === 'inherit') {
        wsByMember.set(spec.name, { mode: 'inherit' })
      } else {
        const ws = createWorkerGitWorktree(host.workspaceCwd, host.location.swarmId, spec.name, requestedWorkspace)
        createdWorktrees.push({ name: spec.name, ws })
        wsByMember.set(spec.name, ws)
      }
    }
    const existingHead = readBoardPostsFromDisk(host.location.swarmDir).reduce((m, p) => Math.max(m, p.seq), 0)
    await host.mutateRoster((roster) =>
      commitSwarmMembersUnderLock({
        roster, host, caller, addGeneration, opId, specs, requestedChannels, memberChannels,
        workerModel: resolvedModel.canonicalModel, workerEffort: resolvedModel.effort, existingHead, wsByMember,
      }),
    )
  } catch (err) {
    await rollbackFailedSwarmAdd(host, opId, reservedNames, createdWorktrees)
    throw err
  }
  return postAddedMemberBriefs({
    host, caller, primaryChannel, addGeneration, specs,
    workerModel: resolvedModel.canonicalModel, workerEffort: resolvedModel.effort, wsByMember,
  })
}

export function executeSwarmModelsAction(host: RemoteSwarmToolHost): Record<string, unknown> {
  return formatRemoteSwarmModelsResponse({
    defaultModel: host.model, defaultEffort: host.effort, allowedModels: host.allowedModels,
  })
}

export async function executeSwarmModelAction(
  host: RemoteSwarmToolHost, caller: string, args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const target = typeof args.name === 'string' && args.name.trim() ? args.name.trim().toLowerCase() : caller
  const rawModel = typeof args.model === 'string' ? args.model.trim() : ''
  if (!rawModel) throw new Error('SWARM_MODEL_REQUIRED')
  const resolved = resolveRemoteSwarmMemberModel(rawModel, {
    defaultModel: host.model, defaultEffort: host.effort, allowedModels: host.allowedModels,
  })
  await host.mutateRoster((roster) => {
    if (host.isWorkerRunning(target)) throw new Error(`SWARM_MEMBER_BUSY:${target}`)
    const rec = roster.members[target]
    if (!rec) throw new Error(`SWARM_MEMBER_NOT_FOUND:${target}`)
    rec.model = resolved.canonicalModel
    writeMemberEffort(rec, resolved.effort)
  })
  return { ok: true, name: target, model: resolved.canonicalModel, ...(resolved.effort ? { effort: resolved.effort } : {}) }
}

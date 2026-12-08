/**
 * Control-plane member operations (`addMember`, `terminateMember`, `steer`)
 * extracted from `RoundtableSession` to keep runtime modules cohesive and <= 800 lines.
 */
import type { RoundtableWhiteboard } from '@openclaude/protocol'
import type { AgentDef } from '@openclaude/storage'
import { buildCrossExamPrompt, buildSteerResponsePrompt } from './prompts.js'
import { prepareNewRoundtableMember } from './rosterBuilder.js'
import { toMemberSnapshot } from './snapshotBuilder.js'
import type {
  AddRoundtableMemberInput,
  AddRoundtableMemberResult,
  RoundtableMember,
  RoundtablePost,
  RoundtableStage,
  SteerRoundtableInput,
  SteerRoundtableResult,
  TerminateRoundtableMemberInput,
  TerminateRoundtableMemberResult,
} from './types.js'

export interface RoundtableControlOpsContext {
  roundtableId: string
  topic: string
  parentAgentId: string
  stage: RoundtableStage
  round: number
  cycle: number
  whiteboard: RoundtableWhiteboard
  planningBriefing?: string
  members: RoundtableMember[]
  memberAbortControllers: Map<string, AbortController>
  steerIdempotencySeqs: Map<string, number>
  resolveAgentDef?: (agentId: string) => Promise<AgentDef | undefined>
  activeMembers: () => RoundtableMember[]
  memberNameMap: () => Map<string, string>
  getRecentRoundPosts: (targetRound: number) => RoundtablePost[]
  getChairPostsSince: (seqExclusive: number) => RoundtablePost[]
  appendPost: (post: Omit<RoundtablePost, 'seq' | 'time'>) => RoundtablePost
  emitSnapshot: () => void
  touchWhiteboardIfPaused: () => void
  runSingleMemberTurn: (
    member: RoundtableMember,
    prompt: string,
    signal: AbortSignal,
    opts: {
      blindRound1?: boolean
      roundForPost: number
      cycleForPost: number
      buildFreshSessionPrompt?: () => string
    },
  ) => Promise<{ ok: boolean; consensusSignaled: boolean }>
}

export async function executeAddRoundtableMember(
  ctx: RoundtableControlOpsContext,
  input: AddRoundtableMemberInput,
): Promise<AddRoundtableMemberResult> {
  const prepared = await prepareNewRoundtableMember({
    model: input.model,
    name: input.name,
    displayName: input.displayName,
    agentId: input.agentId,
    stance: input.stance,
    parentAgentId: ctx.parentAgentId,
    joinedAtRound: Math.max(1, ctx.round),
    existingNames: new Set(ctx.members.map((m) => m.name)),
    resolveAgentDef: ctx.resolveAgentDef,
  })
  if (!prepared.ok) return prepared
  const { member } = prepared
  ctx.members.push(member)
  ctx.emitSnapshot()

  let triggeredTurn = false
  if (ctx.stage === 'paused_for_user' && input.triggerTurn !== false) {
    triggeredTurn = true
    const ctrl = new AbortController()
    const prevRound = Math.max(1, ctx.round)
    const prompt = buildCrossExamPrompt({
      topic: ctx.topic,
      round: prevRound,
      cycle: ctx.cycle,
      member,
      whiteboard: ctx.whiteboard,
      recentRoundPosts: ctx.getRecentRoundPosts(prevRound),
      chairPostsSinceLastTurn: ctx.getChairPostsSince(0).slice(-2),
      memberNameMap: ctx.memberNameMap(),
      isNewlyJoined: true,
      planningBriefing: ctx.planningBriefing,
    })
    void ctx.runSingleMemberTurn(member, prompt, ctrl.signal, {
      roundForPost: prevRound,
      cycleForPost: ctx.cycle,
    })
  }

  return {
    ok: true,
    action: 'add_member',
    roundtableId: ctx.roundtableId,
    member: toMemberSnapshot(member),
    triggeredTurn,
  }
}

export function executeTerminateRoundtableMember(
  ctx: RoundtableControlOpsContext,
  input: TerminateRoundtableMemberInput,
): TerminateRoundtableMemberResult {
  const memberName = typeof input.memberName === 'string' ? input.memberName.trim() : ''
  if (!memberName) {
    return { ok: false, status: 400, code: 'INVALID_MEMBER', error: 'memberName is required' }
  }
  const member = ctx.members.find((m) => m.name === memberName)
  if (!member) {
    return { ok: false, status: 404, code: 'MEMBER_NOT_FOUND', error: `member not found: ${memberName}` }
  }
  if (member.status === 'killed') {
    return { ok: true, action: 'terminate', status: 'already_killed', memberName, alreadyKilled: true }
  }
  member.status = 'killed'
  ctx.memberAbortControllers.get(memberName)?.abort(input.reason || 'terminated')
  ctx.emitSnapshot()
  return { ok: true, action: 'terminate', status: 'confirmed', memberName, alreadyKilled: false }
}

export function executeSteerRoundtable(
  ctx: RoundtableControlOpsContext,
  input: SteerRoundtableInput,
): SteerRoundtableResult {
  const target = typeof input.target === 'string' ? input.target.trim() : ''
  const message = typeof input.message === 'string' ? input.message.trim() : ''
  if (!target) return { ok: false, status: 400, code: 'INVALID_TARGET', error: 'target is required' }
  if (!message) return { ok: false, status: 400, code: 'INVALID_MESSAGE', error: 'message is required' }
  if (target !== 'all' && !ctx.members.some((item) => item.name === target && item.status !== 'killed')) {
    return { ok: false, status: 404, code: 'MEMBER_NOT_FOUND', error: `active member not found: ${target}` }
  }
  if (input.idempotencyKey && ctx.steerIdempotencySeqs.has(input.idempotencyKey)) {
    return {
      ok: true,
      action: 'steer',
      target,
      seq: ctx.steerIdempotencySeqs.get(input.idempotencyKey)!,
      wakeDelivery: ctx.stage === 'concluded' ? 'board_only_unwoken' : 'woken',
    }
  }

  const post = ctx.appendPost({
    agent: 'user',
    text: message,
    mentions: target === 'all' ? ['all'] : [target],
    round: Math.max(1, ctx.round),
    cycle: ctx.cycle,
    tag: 'user',
  })
  if (input.idempotencyKey) ctx.steerIdempotencySeqs.set(input.idempotencyKey, post.seq)
  ctx.emitSnapshot()

  if (ctx.stage === 'concluded') {
    return { ok: true, action: 'steer', target, seq: post.seq, wakeDelivery: 'board_only_unwoken' }
  }
  if (ctx.stage === 'paused_for_user') {
    const targets =
      target === 'all' ? ctx.activeMembers() : ctx.activeMembers().filter((m) => m.name === target)
    const ctrl = new AbortController()
    const recentRoundPosts = ctx.getRecentRoundPosts(Math.max(1, ctx.round))
    const nameMap = ctx.memberNameMap()
    void Promise.all(
      targets.map((member) => {
        const steerPromptArgs = {
          topic: ctx.topic,
          round: Math.max(1, ctx.round),
          member,
          whiteboard: ctx.whiteboard,
          recentRoundPosts,
          steerPost: post,
          memberNameMap: nameMap,
          isNewlyJoined: member.turnsCompleted === 0,
          planningBriefing: ctx.planningBriefing,
        }
        return ctx.runSingleMemberTurn(
          member,
          buildSteerResponsePrompt({
            ...steerPromptArgs,
            freshSessionContext: !member.resumeSessionKey,
          }),
          ctrl.signal,
          {
            roundForPost: Math.max(1, ctx.round),
            cycleForPost: ctx.cycle,
            buildFreshSessionPrompt: () =>
              buildSteerResponsePrompt({
                ...steerPromptArgs,
                freshSessionContext: true,
              }),
          },
        )
      }),
    ).then(() => {
      ctx.touchWhiteboardIfPaused()
    })
  }
  return { ok: true, action: 'steer', target, seq: post.seq, wakeDelivery: 'woken' }
}

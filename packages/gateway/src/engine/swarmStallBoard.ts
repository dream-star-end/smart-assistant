import type { SwarmBoardPost, SwarmMemberSnapshot, SwarmSnapshot } from '@openclaude/protocol'
import {
  effectivePostMentions,
  formatIdleMinutes,
  isMemberEffectivelyWaiting,
  isProgressUpdatePost,
  mentionMatchesWorker,
  postHasLiveCoreRecipient,
  sanitizeQuotedText,
  type SwarmStallAlert,
} from './swarmStallTypes.js'

export { isMemberEffectivelyWaiting, mentionMatchesWorker }

interface PeerRequest {
  readonly post: SwarmBoardPost
  readonly sender: SwarmMemberSnapshot
  readonly recipient: SwarmMemberSnapshot
}

function answersPeerRequest(reply: SwarmBoardPost, request: PeerRequest): boolean {
  if (reply.seq <= request.post.seq || (reply.channel ?? 'main') !== (request.post.channel ?? 'main')) return false
  if (reply.agent.trim().toLowerCase() !== request.recipient.name.toLowerCase()) return false
  const replyMentions = effectivePostMentions(reply)
  if (replyMentions.length === 0) return true
  // A new worker → verifier request is not an acknowledgement of an older verifier reply.
  if (request.sender.role === 'verifier' && request.recipient.role === 'worker') return false
  return replyMentions.length === 1 && replyMentions[0] === request.sender.name.toLowerCase()
}

/**
 * Infer narrow peer receipts from the current sequence-ordered board tail.
 * A mention or read cursor alone is not acceptance. A receipt is not also
 * a new request, which would otherwise absorb later unrelated posts.
 */
export function findPeerHandoffs(
  posts: readonly SwarmBoardPost[],
  liveWorkers: readonly SwarmMemberSnapshot[],
): { coveredSeqs: ReadonlySet<number>; receiptSeq: number | undefined } {
  const coveredSeqs = new Set<number>()
  const pending: PeerRequest[] = []
  const workers = new Map(liveWorkers.map((member) => [member.name.toLowerCase(), member]))
  let receiptSeq: number | undefined
  for (const post of posts) {
    const repliesTo = pending.filter((request) => !coveredSeqs.has(request.post.seq) && answersPeerRequest(post, request))
    const latest = repliesTo.at(-1)
    if (latest) {
      for (const request of repliesTo) {
        if (request.sender === latest.sender) coveredSeqs.add(request.post.seq)
      }
      coveredSeqs.add(post.seq)
      receiptSeq = post.seq
      continue
    }

    const sender = workers.get(post.agent.trim().toLowerCase())
    const mentions = effectivePostMentions(post)
    const mention = mentions[0]
    if (!sender || mentions.length !== 1 || !mention) continue
    const recipients = liveWorkers.filter((member) => mentionMatchesWorker(mention, member.name))
    const recipient = recipients[0]
    if (recipients.length === 1 && recipient && recipient !== sender) pending.push({ post, sender, recipient })
  }
  return { coveredSeqs, receiptSeq }
}

export function classifyWork(liveCoreMembers: readonly SwarmMemberSnapshot[]) {
  const workingMembers: string[] = []
  const waitingMembers: string[] = []
  for (const m of liveCoreMembers) {
    if (isMemberEffectivelyWaiting(m)) waitingMembers.push(m.name)
    else workingMembers.push(m.name)
  }
  return { workingMembers, waitingMembers }
}

export function diagnoseUnansweredBoardMention(input: {
  stagePosts: readonly SwarmBoardPost[]
  liveWorkers: readonly SwarmMemberSnapshot[]
  repingedMentions: Map<string, number>
  effectiveHeadSeq: number
  idleMs: number
  attempt: number
}): Omit<SwarmStallAlert, 'generation'> | null {
  const { stagePosts, liveWorkers, repingedMentions, effectiveHeadSeq, idleMs, attempt } = input
  const idleMins = formatIdleMinutes(idleMs)
  for (let i = stagePosts.length - 1; i >= 0; i -= 1) {
    const post = stagePosts[i]!
    const mentions = effectivePostMentions(post)
    if (mentions.length === 0) continue
    const senderLower = post.agent.trim().toLowerCase()
    for (const worker of liveWorkers) {
      const workerLower = worker.name.toLowerCase()
      if (workerLower === senderLower) continue
      if (!mentions.some((m) => mentionMatchesWorker(m, worker.name))) continue
      if (worker.lastPostSeq !== undefined && worker.lastPostSeq >= post.seq) continue

      if (repingedMentions.get(workerLower) === post.seq) {
        const safeName = sanitizeQuotedText(worker.name, 64, 'worker')
        return {
          target: 'coordinator',
          channel: 'main',
          reason: 'unanswered_mention_escalated',
          message: `@coordinator [stall] 成员 \`${safeName}\` 对 #${post.seq}（此前已催促）仍无响应，全员已静默 ${idleMins} 分钟，可能受限或异常，请排查、切换模型或改派。`,
          attempt,
          idleMs,
          headSeq: effectiveHeadSeq,
          citedSeqs: [post.seq],
        }
      }
      repingedMentions.set(workerLower, post.seq)
      const targetChannel =
        post.channel && post.channel !== 'main' && (worker.channels ?? ['main']).includes(post.channel)
          ? post.channel
          : 'main'
      return {
        target: worker.name,
        channel: targetChannel,
        reason: 'unanswered_mention',
        message: `@${worker.name} [stall] #${post.seq} 提到了你但尚未见回复，全员已静默 ${idleMins} 分钟，请处理或汇报进展。`,
        attempt,
        idleMs,
        headSeq: effectiveHeadSeq,
        citedSeqs: [post.seq],
      }
    }
  }
  return null
}

function diagnoseWorkingOrFailedMemberStall(input: {
  liveCoreMembers: readonly SwarmMemberSnapshot[]
  liveWorkers: readonly SwarmMemberSnapshot[]
  workingMembers: readonly string[]
  effectiveHeadSeq: number
  idleMs: number
  idleMins: number
  attempt: number
}): Omit<SwarmStallAlert, 'generation'> | null {
  const { liveCoreMembers, liveWorkers, workingMembers, effectiveHeadSeq, idleMs, idleMins, attempt } = input
  if (workingMembers.length > 0) {
    const workingSet = new Set(workingMembers.map((n) => n.toLowerCase()))
    const stuckWorker =
      liveWorkers.find((w) => workingSet.has(w.name.toLowerCase())) ??
      liveCoreMembers.find((m) => workingSet.has(m.name.toLowerCase()))
    if (stuckWorker) {
      const safeName = sanitizeQuotedText(stuckWorker.name, 64, 'worker')
      const actSummary = sanitizeQuotedText(stuckWorker.activity, 80, '处理中')
      return {
        target: 'coordinator',
        channel: 'main',
        reason: 'working_member_stalled',
        message: `@coordinator [stall] 成员 \`${safeName}\` 在步骤 #${stuckWorker.stepCount}（${actSummary}）已连续 ${idleMins} 分钟无新步骤或讨论板进展，其余成员均在等待，请检查其状态、催促汇报或视情况改派。`,
        attempt,
        idleMs,
        headSeq: effectiveHeadSeq,
        citedSeqs: stuckWorker.lastPostSeq ? [stuckWorker.lastPostSeq] : [],
      }
    }
  }
  const failedWorker = liveWorkers.find((w) => w.failed === true)
  if (!failedWorker) return null
  const safeName = sanitizeQuotedText(failedWorker.name, 64, 'worker')
  const errSummary = sanitizeQuotedText(failedWorker.lastError, 120, '执行出错')
  return {
    target: 'coordinator',
    channel: 'main',
    reason: 'member_failed',
    message: `@coordinator [stall] 成员 \`${safeName}\` 执行异常（${errSummary}），全员已静默 ${idleMins} 分钟，请检查是否需要重试、切换模型或回收。`,
    attempt,
    idleMs,
    headSeq: effectiveHeadSeq,
    citedSeqs: failedWorker.lastPostSeq ? [failedWorker.lastPostSeq] : [],
  }
}

function diagnoseUnclaimedPostsStall(input: {
  snap: SwarmSnapshot
  coordinator: SwarmMemberSnapshot | undefined
  liveCoreMembers: readonly SwarmMemberSnapshot[]
  outstanding: readonly SwarmBoardPost[]
  coordinatorRequests: readonly SwarmBoardPost[]
  coveredSeqs: ReadonlySet<number> | undefined
  effectiveHeadSeq: number
  idleMs: number
  idleMins: number
  attempt: number
}): Omit<SwarmStallAlert, 'generation'> | null {
  const {
    snap, coordinator, liveCoreMembers, outstanding, coordinatorRequests,
    coveredSeqs, effectiveHeadSeq, idleMs, idleMins, attempt,
  } = input
  const boardHeadSeq = snap.posts.reduce((head, post) => Math.max(head, post.seq), 0)
  const coordLastReadSeq = Math.max(0, boardHeadSeq - (coordinator?.unreadCount ?? boardHeadSeq))
  const unclaimedPosts =
    coordinatorRequests.length > 0
      ? coordinatorRequests
      : outstanding.filter(
          (post) =>
            !coveredSeqs?.has(post.seq) &&
            !(effectivePostMentions(post).length === 0 && isProgressUpdatePost(post)) &&
            (post.seq > coordLastReadSeq || !postHasLiveCoreRecipient(post, liveCoreMembers)),
        )
  if (unclaimedPosts.length === 0) return null
  const recent = unclaimedPosts.slice(-3)
  const seqLabel = recent.map((p) => `#${p.seq}`).join('、')
  const ownership = coordinatorRequests.length > 0 ? '已点名协调者但尚无回复' : '无人认领或未读'
  const authors = [...new Set(recent.map((p) => `\`${sanitizeQuotedText(p.agent, 64, 'worker')}\``))].join('、')
  return {
    target: 'coordinator',
    channel: 'main',
    reason: 'unclaimed_result',
    message: `@coordinator [stall] ${seqLabel}（来自 ${authors}）${ownership}，全员已静默 ${idleMins} 分钟，请审阅并分派下一步（如已完成请发 [done]）。`,
    attempt,
    idleMs,
    headSeq: effectiveHeadSeq,
    citedSeqs: recent.map((p) => p.seq),
  }
}

export function diagnoseBoardStall(input: {
  snap: SwarmSnapshot
  liveCoreMembers: readonly SwarmMemberSnapshot[]
  liveWorkers: readonly SwarmMemberSnapshot[]
  workingMembers: readonly string[]
  stagePosts: readonly SwarmBoardPost[]
  repingedMentions: Map<string, number>
  workingStallThresholdMs: number
  effectiveHeadSeq: number
  idleMs: number
  attempt: number
}): Omit<SwarmStallAlert, 'generation'> | null {
  const {
    snap, liveCoreMembers, liveWorkers, workingMembers, stagePosts,
    repingedMentions, workingStallThresholdMs, effectiveHeadSeq, idleMs, attempt,
  } = input
  const idleMins = formatIdleMinutes(idleMs)
  const memberAlert = diagnoseWorkingOrFailedMemberStall({
    liveCoreMembers, liveWorkers, workingMembers, effectiveHeadSeq, idleMs, idleMins, attempt,
  })
  if (memberAlert) return memberAlert

  const coordinator = liveCoreMembers.find((m) => m.role === 'coordinator')
  const mentionsOnly = coordinator?.wakeMode?.toLowerCase() === 'mentions'
  const coordLastPostSeq = coordinator?.lastPostSeq ?? 0
  const outstanding = stagePosts.filter(
    (post) => post.seq > coordLastPostSeq && post.agent.trim().toLowerCase() !== 'coordinator',
  )
  const coordinatorRequests = mentionsOnly
    ? outstanding.filter((post) => effectivePostMentions(post).includes('coordinator'))
    : []
  const peerHandoffs = mentionsOnly ? findPeerHandoffs(outstanding, liveWorkers) : undefined

  if (coordinatorRequests.length === 0) {
    const unanswered = diagnoseUnansweredBoardMention({
      stagePosts: stagePosts.filter((post) => !peerHandoffs?.coveredSeqs.has(post.seq)),
      liveWorkers, repingedMentions, idleMs, attempt, effectiveHeadSeq,
    })
    if (unanswered) return unanswered
  }

  const unclaimed = diagnoseUnclaimedPostsStall({
    snap, coordinator, liveCoreMembers, outstanding, coordinatorRequests,
    coveredSeqs: peerHandoffs?.coveredSeqs, effectiveHeadSeq, idleMs, idleMins, attempt,
  })
  if (unclaimed) return unclaimed

  const handoffAtHead = peerHandoffs?.receiptSeq === effectiveHeadSeq
  if (handoffAtHead && idleMs < workingStallThresholdMs) return null

  const latestStagePost = handoffAtHead ? undefined : stagePosts.at(-1)
  if (
    latestStagePost?.channel &&
    latestStagePost.channel !== 'main' &&
    !effectivePostMentions(latestStagePost).includes('coordinator') &&
    !snap.channels.find((c) => c.name === latestStagePost.channel)?.archived
  ) {
    const safeCh = sanitizeQuotedText(latestStagePost.channel, 64, 'channel')
    return {
      target: 'coordinator',
      channel: 'main',
      reason: 'channel_stalled',
      message: `@coordinator [stall] 频道 #${safeCh} 自 #${latestStagePost.seq} 后已静默 ${idleMins} 分钟且未通知协调者，请核查是否需要推进或收口。`,
      attempt,
      idleMs,
      headSeq: effectiveHeadSeq,
      citedSeqs: [latestStagePost.seq],
    }
  }

  const headHint = effectiveHeadSeq > 0 ? `（最新讨论 #${effectiveHeadSeq}）` : ''
  return {
    target: 'coordinator',
    channel: 'main',
    reason: 'idle_waiting',
    message: handoffAtHead
      ? `@coordinator [stall] 交接回执 #${effectiveHeadSeq} 后已连续 ${idleMins} 分钟无新步骤、工具或讨论板进展，请核查任务是否停滞。`
      : `@coordinator [stall] 全员已静默等待 ${idleMins} 分钟${headHint}，请推进下一步任务或发送 [done] 结束本阶段。`,
    attempt,
    idleMs,
    headSeq: effectiveHeadSeq,
    citedSeqs: effectiveHeadSeq > 0 ? [effectiveHeadSeq] : [],
  }
}

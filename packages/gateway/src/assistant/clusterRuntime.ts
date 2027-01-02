import type { ClusterBoardLookup } from './clusterBoard.js'
import type { PendingHandoff } from './clusterHandoffStore.js'
import { experienceInstructions, experienceSummary } from './clusterExperience.js'
import { classifyReport } from './clusterJournal.js'
import { postDutyIssue, recordReport } from './clusterReporting.js'
import { advanceSlot } from './clusterDuty.js'
import { randomUUID } from 'node:crypto'
import {
  CLUSTER_HUB_NODE_ID,
  type AssistantClusterMutateResponse, type AssistantClusterSnapshot, type AssistantComplexityTier,
  type ClusterCommandRequest, type ClusterNode, type ClusterNodeApproval,
  type ClusterNodeRunDetailResponse, type ClusterNodeRunsListResponse, type ClusterNodeWebhookResponse,
  type ClusterRunStatus, type ClusterRunTriggerKind, type ConfigureClusterNodeWebhookRequest,
  type PatchClusterEdgeRequest, type SteerClusterNodeRequest,
} from '@openclaude/protocol'
import { AssistantError } from '../contracts/assistantErrors.js'
import type { AssistantCallbackInbox } from './callbackInbox.js'
import {
  TERMINAL_JOB_STATES, buildResidentPrompt, cascadeClusterHub, classifyJobOutcome,
  drainClusterHandoffs, recordHandoff, stageClusterHandoffs,
  executeClusterCommand, formatSteerErrorHint, formatTerminalEventLabel, mapModelTierToComplexity,
  resolveApprovalTargetNodeId, type ClusterOutcomeInput, type ClusterPromptWakeOptions,
} from './clusterCommand.js'
import { dispatchClusterHttp, type ClusterHttpHelpers, type ClusterHttpResult } from './clusterHttp.js'
import type { AssistantClusterStore } from './clusterStore.js'
import { ClusterTraceManager, generateClusterRunId } from './clusterTrace.js'
import {
  ClusterWebhookDedupeCache, runClusterWebhookIngress, runClusterWebhookTest,
  type ClusterWebhookFlowDeps, type ClusterWebhookIngressInput, type ClusterWebhookIngressResult,
} from './clusterWebhook.js'

export type { ClusterHttpHelpers, ClusterHttpResult, ClusterWebhookIngressInput, ClusterWebhookIngressResult }
export type ClusterJobTerminalOutcome = ClusterOutcomeInput
export type ClusterWakeOptions = ClusterPromptWakeOptions

const DEFAULT_TICK_INTERVAL_MS = 60_000
const HOUR_MS = 3_600_000
const STALE_RUNNING_TIMEOUT_MS = 120_000 // limit-registered: assistant.cluster-stale-running-timeout-ms
const DUE_WAKE_BACKOFF_MS = 15 * 60_000
const MILESTONE_PUSH_THROTTLE_MS = 800

export interface ClusterJobLookupResult {
  readonly state: string
  readonly summary?: string
  readonly error?: string
}

export interface ClusterSteerActiveJobResult {
  readonly replacedJobId?: string
  readonly newJobId?: string
}

export type ClusterSteerActiveJobFn = (
  jobId: string,
  message: string,
) => Promise<ClusterSteerActiveJobResult | undefined>

export interface ClusterWakeRiskResult {
  readonly confirmationId: string
  readonly title: string
  readonly reason: string
  readonly kind: 'risk' | 'budget'
  readonly expiresAt: number
}

export interface ClusterWakeResult {
  readonly ok: true
  readonly jobId?: string
  readonly runId?: string
  readonly approvalPending?: boolean
  readonly confirmationId?: string
  readonly reply?: string
  readonly snapshot: AssistantClusterSnapshot
}

export interface AssistantClusterPorts {
  readonly lookupTickets?: ClusterBoardLookup
  readonly store: AssistantClusterStore
  readonly inbox: AssistantCallbackInbox
  readonly resolveModelForTier?: (tier: AssistantComplexityTier) => string | undefined
  readonly dispatchDelegate: (input: {
    userId: string
    parentSessionKey?: string
    goal: string
    context?: string
    targetAgentId?: string
    model?: string
    modelExplicit?: boolean
    operationId: string
  }) => Promise<{ jobId: string; sessionKey?: string }>
  readonly lookupJob?: (jobId: string) => ClusterJobLookupResult | undefined
  readonly steerActiveJob?: ClusterSteerActiveJobFn
  readonly checkWakeRisk?: (input: {
    userId: string
    node: ClusterNode
    prompt: string
    conversation?: boolean
    trial?: boolean
  }) => Promise<ClusterWakeRiskResult | undefined> | ClusterWakeRiskResult | undefined
  readonly notifyMainChat?: (input: {
    userId: string
    nodeId: string
    nodeName: string
    summary: string
    isError?: boolean
    internalOnly?: boolean
  }) => unknown
  readonly emitPush?: (userId: string, jobId?: string) => void
  readonly warn?: (error: unknown) => void
  readonly now?: () => number
  readonly intervalMs?: number
}

interface JobMeta {
  readonly trial?: boolean
  readonly userId: string
  readonly nodeId: string
  readonly hopDepth: number
  readonly rootChainId: string
  readonly runId: string
}

export class AssistantClusterRuntime {
  private readonly now: () => number
  private readonly intervalMs: number
  private readonly jobMeta = new Map<string, JobMeta>()
  private readonly trace: ClusterTraceManager
  private readonly webhookDedupe = new ClusterWebhookDedupeCache()
  private readonly wakingNodes = new Set<string>()
  private readonly milestonePushAt = new Map<string, number>()
  private timer?: ReturnType<typeof setInterval>
  private stopped = false
  private ticking = false

  constructor(private readonly ports: AssistantClusterPorts) {
    this.now = ports.now ?? Date.now
    this.intervalMs = Math.max(1000, ports.intervalMs ?? DEFAULT_TICK_INTERVAL_MS)
    this.trace = new ClusterTraceManager(ports.store, this.now, ports.emitPush)
  }

  start(): void {
    if (this.timer || this.stopped) return
    void this.reconcileRunningNodes(true).catch((err) => this.ports.warn?.(err))
    this.timer = setInterval(() => {
      void this.tick()
    }, this.intervalMs)
    this.timer.unref()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    this.trace.stop()
    this.webhookDedupe.clear()
  }

  isClusterJob(jobId: string): boolean {
    if (!jobId) return false
    return this.jobMeta.has(jobId) || Boolean(this.ports.store.findNodeByJobId(jobId))
  }

  async reconcileRunningNodes(isStartup = false): Promise<void> {
    const nowMs = this.now()
    for (const { userId, node } of this.ports.store.listRunningNodes(nowMs)) {
      if (this.stopped) break
      await this.reconcileSingleRunningNode(userId, node, isStartup, nowMs)
    }
  }

  private async reconcileSingleRunningNode(
    userId: string,
    node: ClusterNode,
    isStartup: boolean,
    nowMs: number,
  ): Promise<void> {
    if (!node.activeJobId) {
      this.ports.store.resetOrphanRunningNode(userId, node.id, nowMs)
      this.ports.emitPush?.(userId)
      return
    }
    if (!this.ports.lookupJob) return
    const looked = this.ports.lookupJob(node.activeJobId)
    if (looked) {
      if (TERMINAL_JOB_STATES.has(looked.state.toLowerCase())) {
        await this.onJobTerminal(node.activeJobId, looked)
      }
      return
    }
    if (isStartup || nowMs - node.updatedAt >= STALE_RUNNING_TIMEOUT_MS) {
      const staleMsg = '服务重启或后台任务失联，已自动复位'
      if (node.reportMode !== 'handoff' || this.ports.store.journal.isConversation(userId,node.id,node.activeRunId)) {
        await this.onJobTerminal(node.activeJobId,{state:'failed',error:staleMsg})
        return
      }
      this.jobMeta.delete(node.activeJobId)
      this.trace.completeJob({
        userId, jobId: node.activeJobId, fallbackRunId: node.activeRunId,
        status: 'error', summary: staleMsg, succeeded: false, nowMs,
      })
      this.trace.releaseJob(node.activeJobId)
      this.ports.store.recordNodeTerminal(userId, node.id, {
        jobId: node.activeJobId,
        status: 'error',
        summary: staleMsg,
        nowMs,
      })
      this.ports.store.appendLiveEvent(userId, {
        kind: 'node_error',
        nodeId: node.id,
        label: `${node.name} 失联复位：服务重启或后台任务失联`,
        tone: 'red',
        at: nowMs,
      })
      this.ports.emitPush?.(userId, node.activeJobId)
    }
  }

  async tick(): Promise<void> {
    if (this.ticking || this.stopped) return
    this.ticking = true
    try {
      await this.reconcileRunningNodes(false)
      const nowMs = this.now()
      for (const { userId, node } of this.ports.store.listDueIntervalNodes(nowMs)) {
        if (this.stopped) break
        try {
          await this.processDueNode(userId, node.id)
        } catch (err) {
          this.ports.warn?.(err)
        }
      }
      await this.drainHandoffs()
      if (!this.stopped && this.ports.lookupTickets) {
        this.ports.store.outcomes.refreshLinks(this.ports.lookupTickets, this.now(), uid=>this.ports.emitPush?.(uid))
      }
    } catch (err) {
      this.ports.warn?.(err)
    } finally {
      this.ticking = false
    }
  }

  private async drainHandoffs(userId?: string): Promise<void> {
    if (this.stopped) return
    await drainClusterHandoffs({
      store: this.ports.store, warn: this.ports.warn, emitPush: this.ports.emitPush,
      waking: (uid, nid) => this.wakingNodes.has(`${uid}:${nid}`),
      wakeNode: (uid, nid, opts, item) => this.executeWakeNode(uid, nid, opts, false, item),
    }, this.now, () => this.stopped, userId)
  }

  private async processDueNode(userId: string, nodeId: string): Promise<void> {
    // The due scan can predate another node's async dispatch or a day change.
    const { store } = this.ports
    const node = store.getNode(userId, nodeId)
    const nowMs = this.now()
    if (!node || node.status === 'paused' || node.scheduleMode !== 'interval') return
    const due = node.nextRunAt
    if (due === null || due > nowMs || this.wakingNodes.has(`${userId}:${nodeId}`)) return
    // An in-flight relay crossing the due time must yield the next free slot
    // to this inspection. Keep the persisted due time, even across restarts.
    if (node.activeJobId && store.getNodeActiveHopDepth(userId, nodeId) > 0) return
    const next = advanceSlot(node.scheduleAnchor ?? due, node.intervalHours, nowMs)
    // Claim this occurrence before awaiting dispatch. Approval is a result, not a retry.
    if (!store.deferNodeNextRun(userId, node.id, next, nowMs, due)) return
    const skipped = (why: string) => {
      const label = `${node.name}：${why}，跳过定时巡检`
      store.appendNodeLog(userId, node.id, 'system', label, nowMs)
      store.appendLiveEvent(userId, { kind: 'guardrail_block', nodeId: node.id, label, tone: 'amber', at: nowMs })
      this.ports.emitPush?.(userId)
    }
    const missed = Math.floor((nowMs - due) / (node.intervalHours * HOUR_MS))
    if (missed > 0) skipped(`此前 ${missed} 轮错过计划时间`)
    if (node.activeJobId || node.status === 'running') return skipped('前一轮仍在执行')
    if (this.ports.inbox.listPendingConfirmations(userId, nowMs)
      .some(item => item.operationId.startsWith(`cluster:${node.id}:`))) return skipped('上一轮仍在等待审批')
    if (node.wakesToday >= node.maxWakesPerDay) {
      skipped(`今日唤醒已达上限 (${node.wakesToday}/${node.maxWakesPerDay})`)
      if (!node.logs.some(log => log.kind === 'system' && log.text.includes('今日唤醒已达上限') &&
          nowMs - log.at < node.intervalHours * HOUR_MS * 1.5)) {
        this.reportIssue(userId, node, '今日唤醒次数已用尽，未能继续巡检，请核对频率与上限。')
      }
      return
    }
    try {
      await this.wakeNode(userId, node.id, {
        reason: `定时常驻巡检（每 ${node.intervalHours}h）`, triggerKind: 'interval',
      })
    } catch (err) {
      const retry = Math.min(next, nowMs + DUE_WAKE_BACKOFF_MS)
      if (store.deferNodeNextRun(userId, node.id, retry, nowMs, next)) {
        const label = `${node.name}：巡检未能启动，将在 ${Math.ceil((retry - nowMs) / 60_000)} 分钟后重试`
        store.appendNodeLog(userId, node.id, 'error', label, nowMs)
        store.appendLiveEvent(userId, { kind: 'node_error', nodeId: node.id, label, tone: 'red', at: nowMs })
        if (node.logs[0]?.kind !== 'error') this.reportIssue(userId, node, label)
        this.ports.emitPush?.(userId)
      }
      this.ports.warn?.(err)
    }
  }

  private reportIssue(userId: string, node: ClusterNode, summary: string): void {
    if (node.status === 'paused') return
    if (!node.isHub && (this.ports.store.experienceOnly(userId) || (node.reportMode && node.reportMode !== 'handoff'))) {
      postDutyIssue(this.ports,userId,node,summary,this.now())
      return
    }
    if (!this.ports.notifyMainChat || this.ports.store.experienceOnly(userId)) return
    // Do not run another agent or forward raw upstream data to external channels.
    try {
      const queued = this.ports.notifyMainChat({
        userId, nodeId: node.id, nodeName: node.name, summary, isError: true, internalOnly: true,
      })
      if (queued === false) throw new Error('CLUSTER_NO_PRIMARY')
      this.ports.store.appendNodeLog(userId, node.id, 'system', '异常提醒已加入主会话队列')
    } catch (err) {
      this.ports.store.appendNodeLog(userId, node.id, 'error', '主会话提醒未入队，请检查通知设置')
      this.ports.warn?.(err)
    }
  }

  getSnapshot(userId: string): AssistantClusterSnapshot {
    this.ports.store.ensureHub(userId)
    const nodes = this.ports.store.listNodes(userId)
    const pending = this.ports.inbox.listPendingConfirmations(userId, this.now())
    const approvals = new Map<string, ClusterNodeApproval>()
    const approvalCounts = new Map<string, number>()
    for (const c of pending) {
      const targetNodeId = resolveApprovalTargetNodeId(c, nodes)
      approvalCounts.set(targetNodeId, (approvalCounts.get(targetNodeId) ?? 0) + 1)
      if (!approvals.has(targetNodeId)) {
        approvals.set(targetNodeId, {
          confirmationId: c.confirmationId,
          title: c.request.goal.trim().slice(0, 4000) || '待你拍板的高风险操作',
          reason: c.reason,
          kind: c.confirmationKind,
          expiresAt: c.expiresAt,
        })
      }
    }
    const snapshot = this.ports.store.getSnapshot(userId, {
      ...(approvals.size > 0 ? { approvals } : {}),
      ...(approvalCounts.size > 0 ? { approvalCounts } : {}),
      totalApprovalCount: pending.length,
      lookupTickets: this.ports.lookupTickets,
    })
    return { ...snapshot, receipts: this.ports.inbox.clusterReceipts(userId) }
  }

  private resolveParentSessionKey(userId: string): string | undefined {
    const primary = this.ports.inbox.getPrimarySession(userId)
    return primary ? `agent:${primary.agentId}:webchat:dm:${primary.sessionId}` : undefined
  }

  private assertWakeable(userId: string, node: ClusterNode): void {
    if (node.status === 'paused') {
      this.ports.store.appendLiveEvent(userId, {
        kind: 'guardrail_block',
        nodeId: node.id,
        label: `${node.name} 已暂停，拒绝唤醒`,
        tone: 'amber',
      })
      this.ports.emitPush?.(userId)
      throw new AssistantError(409, 'CLUSTER_NODE_PAUSED')
    }
    if (node.status === 'running' && node.activeJobId) {
      throw new AssistantError(409, 'CLUSTER_NODE_BUSY')
    }
    if (node.wakesToday >= node.maxWakesPerDay) {
      this.ports.store.appendLiveEvent(userId, {
        kind: 'guardrail_block',
        nodeId: node.id,
        label: `${node.name} 今日唤醒已达上限 (${node.wakesToday}/${node.maxWakesPerDay})`,
        tone: 'amber',
      })
      this.ports.emitPush?.(userId)
      throw new AssistantError(429, 'CLUSTER_DAILY_WAKE_LIMIT')
    }
  }

  private recordApprovalPending(
    userId: string,
    node: ClusterNode,
    risk: ClusterWakeRiskResult,
  ): ClusterWakeResult {
    const nowMs = this.now()
    this.ports.store.appendNodeLog(
      userId,
      node.id,
      'approval',
      `触发待拍板审批：${risk.title}（${risk.reason}）`,
      nowMs,
    )
    this.ports.store.appendLiveEvent(userId, {
      kind: 'approval_pending',
      nodeId: node.id,
      label: `${node.name} 待拍板：${risk.reason.slice(0, 60)}`,
      tone: 'amber',
      at: nowMs,
    })
    this.ports.emitPush?.(userId)
    return {
      ok: true,
      approvalPending: true,
      confirmationId: risk.confirmationId,
      reply: `「${node.name}」触发待拍板审批：${risk.reason}`,
      snapshot: this.getSnapshot(userId),
    }
  }

  private async executeWakeNode(
    userId: string,
    nodeId: string,
    input: ClusterWakeOptions | undefined,
    skipRiskCheck: boolean,
    handoff?: PendingHandoff,
  ): Promise<ClusterWakeResult> {
    const lockKey = `${userId}:${nodeId}`
    if (this.wakingNodes.has(lockKey)) throw new AssistantError(409, 'CLUSTER_NODE_BUSY')
    this.wakingNodes.add(lockKey)
    try {
      this.ports.store.ensureHub(userId)
      const node = this.ports.store.getNode(userId, nodeId)
      if (!node) throw new AssistantError(404, 'CLUSTER_NODE_NOT_FOUND')
      this.assertWakeable(userId, node)
      if (input?.conversation && (node.isHub || !input.prompt?.trim() || input.trial)) {
        throw new AssistantError(400, 'INVALID_CLUSTER_CONVERSATION')
      }
      if (!skipRiskCheck && this.ports.inbox.listPendingConfirmations(userId, this.now())
        .some(item => item.operationId.startsWith(`cluster:${nodeId}:`))) {
        throw new AssistantError(409, 'CLUSTER_APPROVAL_PENDING')
      }

      const reason = input?.reason?.trim() || (input?.prompt?.trim() ? '手动指令唤醒' : '手动立即唤醒')
      const { goal, context: base } = buildResidentPrompt(node, reason, input)
      const assigned = input?.triggerKind === 'interval' && !input.trial && !input.conversation
        ? this.ports.store.outcomes.dutyContext(userId,node,this.ports.store.listNodes(userId),this.ports.lookupTickets)
        : ''
      const experience = this.ports.store.experienceOnly(userId) && !input?.trial && !input?.conversation &&
        !node.isHub && input?.triggerKind !== 'webhook' ? `\n[本人审阅范围]\n${experienceInstructions}` : ''
      const context = base + (input?.trial ? '' : this.ports.store.journal.context(userId,node,!!input?.conversation,!!experience)) + assigned + experience

      if (!skipRiskCheck && this.ports.checkWakeRisk) {
        const risk = await this.ports.checkWakeRisk({ userId, node, prompt: input?.prompt?.trim() || goal, trial: input?.trial, conversation: input?.conversation })
        if (risk) return this.recordApprovalPending(userId, node, risk)
      }

      // A pause, disconnect or ownership change during asynchronous risk evaluation
      // invalidates the queued operation. Never dispatch against an obsolete route.
      if (handoff) {
        const current = this.ports.store.getNode(userId, nodeId)
        const edge = this.ports.store.getEdge(userId, handoff.edgeId)
        const now = this.now()
        if (this.stopped || !current || !edge || !this.ports.store.handoffs.pending(handoff) ||
            handoff.expiresAt <= now || handoff.hopDepth + 1 > edge.maxHops ||
            this.ports.store.handoffs.waitReason(userId, edge, current, now)) {
          throw new AssistantError(409, 'CLUSTER_HANDOFF_CANCELLED')
        }
        this.assertWakeable(userId, current)
      }
      const explicitModel = node.model?.trim() || undefined
      const model = explicitModel ?? this.ports.resolveModelForTier?.(mapModelTierToComplexity(node.modelTier))
      const modelExplicit = Boolean(explicitModel)
      const parentSessionKey = this.resolveParentSessionKey(userId)
      const { jobId, sessionKey } = await this.ports.dispatchDelegate({
        userId,
        ...(parentSessionKey ? { parentSessionKey } : {}),
        goal,
        context,
        targetAgentId: node.targetAgentId,
        ...(model ? { model } : {}),
        modelExplicit,
        operationId: `cluster:${node.id}:${handoff?.operation ?? randomUUID()}`,
      })

      const nowMs = this.now()
      const hopDepth = input?.hopDepth ?? 0
      const triggerKind: ClusterRunTriggerKind = input?.triggerKind ?? (input?.fromNodeName ? 'edge' : 'manual')
      // If the receipt fails, roll back the run, wake counter, edge history and
      // dequeue together. Re-dispatch with the same operation key, never a new job.
      let runId: string
      try {
        runId = this.ports.store.journal.atomic(() => {
          const runId = this.trace.startRun({
            userId, nodeId: node.id, jobId, sessionKey: sessionKey ?? null,
            triggerKind, triggerReason: input?.trial ? `【试跑】${reason}` : reason, promptPreview: input?.prompt?.trim() || goal,
            model: model ?? null, nowMs,
          })
          if (input?.conversation) this.ports.store.journal.add(userId, {
            nodeId:node.id, runId, kind:'question', text:input.prompt!.trim(), route:'thread', at:nowMs,
          })
          this.ports.store.recordNodeWake(userId, node.id, {
            jobId, runId, model: model ?? null, reason,
            bubble: input?.fromNodeName ? `接收「${input.fromNodeName}」交接…` : '巡检执行中…',
            hopDepth, nowMs,
          })
          this.ports.store.appendLiveEvent(userId, {
            kind: 'node_wake',
            nodeId: node.id,
            label: `唤醒 ${node.name}：${reason.slice(0, 48)}`,
            tone: 'accent',
            at: nowMs,
          })
          if (handoff) {
            const edge = this.ports.store.getEdge(userId, handoff.edgeId)
            if (edge && this.ports.store.handoffs.pending(handoff)) {
              recordHandoff(this.ports.store, edge, node, { ...handoff, nowMs })
              this.ports.store.handoffs.remove(handoff)
            }
          }
          return runId
        })
      } catch (err) {
        this.trace.releaseJob(jobId)
        throw err
      }
      this.jobMeta.set(jobId, { userId, nodeId: node.id, hopDepth, rootChainId: input?.rootChainId ?? jobId, runId, trial: Boolean(input?.trial) })
      this.ports.emitPush?.(userId, jobId)
      return { ok: true, jobId, runId, snapshot: this.getSnapshot(userId) }
    } finally {
      this.wakingNodes.delete(lockKey)
    }
  }

  async wakeNode(userId: string, nodeId: string, input?: ClusterWakeOptions): Promise<ClusterWakeResult> {
    return this.executeWakeNode(userId, nodeId, input, false)
  }

  async wakeConfirmedNode(
    userId: string,
    nodeId: string,
    input?: { prompt?: string; reason?: string; trial?: boolean; conversation?: boolean },
  ): Promise<{ jobId: string; runId?: string; snapshot: AssistantClusterSnapshot }> {
    const res = await this.executeWakeNode(
      userId,
      nodeId,
      {
        ...(input?.prompt !== undefined ? { prompt: input.prompt } : {}),
        reason: input?.reason?.trim() || '待拍板审批已放行',
        triggerKind: 'approval', trial: input?.trial, conversation: input?.conversation,
      },
      true,
    )
    return { jobId: res.jobId!, ...(res.runId ? { runId: res.runId } : {}), snapshot: res.snapshot }
  }

  onConfirmationRejected(userId: string, nodeId: string, reason?: string): void {
    const msg = reason?.trim() ? `已驳回待拍板操作：${reason.trim()}` : '用户已驳回待拍板操作'
    this.ports.store.appendNodeLog(userId, nodeId, 'approval', msg, this.now())
    this.ports.emitPush?.(userId)
  }

  onMilestone(jobId: string, hint: string): void {
    const cleaned = hint.trim()
    if (!jobId || !cleaned) return
    const meta = this.jobMeta.get(jobId)
    const found = meta ? undefined : this.ports.store.findNodeByJobId(jobId)
    const userId = meta?.userId ?? found?.userId
    const nodeId = meta?.nodeId ?? found?.node.id
    if (!userId || !nodeId) return
    const nowMs = this.now()
    this.trace.onMilestone(userId, jobId, found?.node.activeRunId, cleaned, nowMs)
    this.ports.store.updateNodeLiveBubble(userId, nodeId, cleaned.slice(0, 100), nowMs)
    const throttleKey = `${userId}:${nodeId}`
    if (nowMs - (this.milestonePushAt.get(throttleKey) ?? 0) >= MILESTONE_PUSH_THROTTLE_MS) {
      this.milestonePushAt.set(throttleKey, nowMs)
      this.ports.emitPush?.(userId, jobId)
    }
  }

  private maybeNotifyMainChat(
    userId: string,
    nodeId: string,
    node: ClusterNode | undefined,
    nodeName: string,
    succeeded: boolean,
    silent: boolean,
    summary: string,
  ): void {
    if (!this.ports.notifyMainChat) return
    const isHub = node?.isHub || nodeId === CLUSTER_HUB_NODE_ID
    if (!isHub || (succeeded && silent)) return
    try {
      const queued = this.ports.notifyMainChat({ userId, nodeId, nodeName, summary, ...(succeeded ? {} : { isError: true }) })
      if (queued === false) throw new Error('CLUSTER_NO_PRIMARY')
    } catch (err) {
      this.ports.store.appendNodeLog(userId, nodeId, 'error', '主会话提醒未入队，请检查通知设置')
      this.ports.warn?.(err)
    }
  }

  async onJobTerminal(jobId: string, outcome: ClusterJobTerminalOutcome): Promise<boolean> {
    if (!jobId) return false
    const meta = this.jobMeta.get(jobId)
    const found = meta ? undefined : this.ports.store.findNodeByJobId(jobId)
    const userId = meta?.userId ?? found?.userId
    const nodeId = meta?.nodeId ?? found?.node.id
    if (!userId || !nodeId) return false
    const hopDepth = meta?.hopDepth ?? found?.activeHopDepth ?? 0
    const rootChainId = meta?.rootChainId ?? jobId
    this.jobMeta.delete(jobId)
    this.milestonePushAt.delete(`${userId}:${nodeId}`)

    const nowMs = this.now()
    const previous = found?.node ?? this.ports.store.getNode(userId, nodeId)
    const trial = meta?.trial ?? (previous?.activeRunId
      ? this.ports.store.listNodeRuns(userId, nodeId, 1)[0]?.triggerReason.startsWith('【试跑】') : false)
    if (!previous || previous.activeJobId !== jobId) return true
    const mode = previous.reportMode ?? 'handoff'
    const fallbackRunId = meta?.runId ?? previous.activeRunId
    const journal = this.ports.store.journal
    const talk = journal.isConversation(userId,nodeId,fallbackRunId)
    const result = classifyJobOutcome(outcome)
    // Delegate completion is not proof of a successful check. Only reclassify
    // the cluster run, never the worker's terminal state or a substantive report.
    const failedCheck = result.silent && this.trace.allToolsFailed(userId, nodeId, jobId, fallbackRunId)
    const { succeeded, silent, summary: raw } = failedCheck
      ? { succeeded: false, silent: false, summary: '本轮工具调用全部失败，巡检结果未知。请查看岗位执行记录。' }
      : result
    const personal = this.ports.store.experienceOnly(userId)
    const classification = classifyReport(raw, personal && mode==='handoff' ? 'copy' : mode, talk || !!trial || !succeeded)
    const summary = personal && classification.topic ? experienceSummary(classification.text) : classification.text
    const finalStatus: Exclude<ClusterRunStatus, 'running'> = !succeeded ? 'error' : silent ? 'silent' : 'completed'
    // Terminal state, journal and direct inbox share the same SQLite connection in production.
    const {node,runId,report} = journal.atomic(() => {
      const { runId, finalModel } = this.trace.completeJob({
        userId, jobId, fallbackRunId, status: finalStatus, summary, succeeded, nowMs,
      })
      const node = this.ports.store.recordNodeTerminal(userId, nodeId, {
        jobId, model: finalModel, status: succeeded ? 'sleep' : 'error', silent, summary, nowMs,
      })
      const firstFailure = failedCheck && !journal.alreadyReportedFailure(userId, previous, summary, personal)
      const publish = node && !node.isHub && !trial && !node.activeJobId &&
        (talk || (node.status !== 'paused' && (firstFailure || (succeeded && !silent))))
      const report = publish && node ? recordReport(this.ports,userId,node,{
        kind: talk ? 'reply' : failedCheck ? 'failure' : classification.kind, topic: classification.topic,
        text: talk && silent ? '本轮无新变化' : classification.text, at: nowMs, runId: runId ?? fallbackRunId ?? jobId,
      }) : undefined
      if (succeeded && node && !talk && !trial && !report?.merged && !node.activeJobId && node.status !== 'paused') {
        stageClusterHandoffs(this.ports.store, {
          userId, nodeId, nodeName: node.name, silent, summary, hopDepth, rootChainId, nowMs,
          runId: runId ?? fallbackRunId ?? jobId,
        }, id => this.wakingNodes.has(`${userId}:${id}`))
      }
      return {node,runId,report}
    })
    this.trace.releaseJob(jobId)
    const nodeName = node?.name ?? nodeId
    this.ports.store.appendLiveEvent(userId, {
      kind: succeeded ? 'node_done' : 'node_error',
      nodeId,
      label: trial ? `${nodeName} 试跑${succeeded ? '完成' : '失败'}` : formatTerminalEventLabel(nodeName, succeeded, silent, summary),
      tone: succeeded ? 'green' : 'red',
      at: nowMs,
    })
    this.ports.emitPush?.(userId, report?.sent ?? jobId)
    await this.drainHandoffs(userId)
    if (talk || report?.merged || trial || !node || node.status === 'paused' || node.activeJobId) return true
    if (!succeeded && !failedCheck && !node.isHub && node.scheduleMode === 'interval' && previous?.status !== 'paused' &&
        node.logs.filter(l => l.kind === 'done' || l.kind === 'error' || l.kind === 'silent')[1]?.kind !== 'error') {
      this.reportIssue(userId, node, '巡检失败，本轮结果未知。请查看岗位执行记录。')
    }
    // Autonomous hub handoffs must not re-broadcast an internal report via
    // the main chat. Explicit manual requests still get their answer.
    if (!this.ports.store.experienceOnly(userId) ||
        (node.isHub && this.ports.store.listNodeRuns(userId,nodeId,1)[0]?.triggerKind === 'manual')) {
      this.maybeNotifyMainChat(userId, nodeId, node, nodeName, succeeded, silent, summary)
    }

    if (!succeeded) return true
    const allowHub = mode === 'handoff' || (mode === 'escalate' && classification.kind === 'escalate')
    if (mode === 'escalate' && allowHub && !this.ports.store.listOutgoingEdges(userId,nodeId).some(e => e.toNodeId === CLUSTER_HUB_NODE_ID)) {
      this.ports.store.appendNodeLog(userId,nodeId,'system','未配置个人助理协作连线，未唤醒总控。',nowMs)
    }
    await cascadeClusterHub(
      {
        store: this.ports.store,
        wakeNode: (uid, nid, opts) => this.wakeNode(uid, nid, opts),
        hubBlocked: report?.sent ? undefined : reason => this.reportIssue(userId, node, `交接受阻（${reason}），未送至总控。原始报告：\n${summary.slice(0, 1800)}`),
        emitPush: this.ports.emitPush,
        warn: this.ports.warn,
      },
      { userId, nodeId, nodeName, silent, summary, hopDepth, rootChainId, nowMs, runId, allowHub },
    )
    return true
  }

  async steerNode(
    userId: string,
    nodeId: string,
    input: SteerClusterNodeRequest,
    steerActiveJob?: ClusterSteerActiveJobFn,
  ): Promise<{ snapshot: AssistantClusterSnapshot; reply?: string }> {
    const message = input.message?.trim()
    if (!message || message.length > 2000 || message.includes('\0')) {
      throw new AssistantError(400, 'INVALID_STEER_MESSAGE')
    }
    const nowMs = this.now()
    const updated = this.ports.store.recordNodeSteer(userId, nodeId, message, nowMs)
    this.trace.onSteer(userId, updated.activeRunId, message, nowMs)
    const steerFn = steerActiveJob ?? this.ports.steerActiveJob
    let activeJobId = updated.activeJobId ?? undefined
    let reply: string | undefined

    if (updated.activeJobId && steerFn) {
      const oldJobId = updated.activeJobId
      try {
        const res = await steerFn(oldJobId, message)
        if (res?.newJobId && res.newJobId !== oldJobId) {
          const prevMeta = this.jobMeta.get(oldJobId)
          const hopDepth = prevMeta?.hopDepth ?? this.ports.store.getNodeActiveHopDepth(userId, nodeId)
          const runId = prevMeta?.runId ?? updated.activeRunId ?? generateClusterRunId()
          this.jobMeta.delete(oldJobId)
          this.jobMeta.set(res.newJobId, { userId, nodeId, hopDepth, rootChainId: prevMeta?.rootChainId ?? oldJobId, runId, trial: prevMeta?.trial })
          this.trace.rebindJob(oldJobId, res.newJobId)
          this.ports.store.rebindNodeActiveJob(userId, nodeId, res.newJobId, this.now())
          activeJobId = res.newJobId
        }
      } catch (err) {
        this.ports.warn?.(err)
        if (err instanceof AssistantError) {
          reply = formatSteerErrorHint(err)
          this.ports.store.appendNodeLog(userId, nodeId, 'steer', reply, this.now())
        } else {
          throw err
        }
      }
    }
    this.ports.emitPush?.(userId, activeJobId)
    return { snapshot: this.getSnapshot(userId), ...(reply ? { reply } : {}) }
  }

  patchEdge(
    userId: string,
    edgeId: string,
    patch: PatchClusterEdgeRequest,
  ): AssistantClusterMutateResponse {
    const res = this.ports.store.patchEdge(userId, edgeId, patch)
    this.ports.emitPush?.(userId)
    return {
      ok: true,
      cycleDetected: res.cycleDetected,
      ...(res.clampedMaxHops !== undefined ? { clampedMaxHops: res.clampedMaxHops } : {}),
      snapshot: this.getSnapshot(userId),
    }
  }

  relayout(userId: string): AssistantClusterMutateResponse {
    this.ports.store.relayoutNodes(userId)
    this.ports.emitPush?.(userId)
    return { ok: true, reply: '已重新整理画布节点排版。', snapshot: this.getSnapshot(userId) }
  }

  async testEdge(userId: string, edgeId: string): Promise<ClusterWakeResult> {
    const edge = this.ports.store.getEdge(userId, edgeId)
    if (!edge) throw new AssistantError(404, 'CLUSTER_EDGE_NOT_FOUND')
    const fromNode = this.ports.store.getNode(userId, edge.fromNodeId)
    const toNode = this.ports.store.getNode(userId, edge.toNodeId)
    if (!fromNode || !toNode) throw new AssistantError(404, 'CLUSTER_NODE_NOT_FOUND')
    this.assertWakeable(userId, toNode)

    const nowMs = this.now()
    const wakeResult = await this.wakeNode(userId, toNode.id, {
      trial: true,
      reason: `测试连线交接（${fromNode.name} → ${toNode.name}：${edge.label}）`,
      fromNodeName: fromNode.name,
      edgeLabel: edge.label,
      upstreamSummary: `[测试交接信号] 来自「${fromNode.name}」的链路测试，请确认已接收并简短返回当前状态。`,
      hopDepth: 1,
      triggerKind: 'edge',
    })
    if (wakeResult.approvalPending) return wakeResult
    this.ports.store.recordEdgeFired(userId, edge.id, {
      trial: true,
      text: `测试交接：${fromNode.name} → ${toNode.name}（${edge.label}）`,
      nowMs,
    })
    this.ports.store.appendLiveEvent(userId, {
      kind: 'edge_fire',
      fromNodeId: edge.fromNodeId,
      toNodeId: edge.toNodeId,
      edgeId: edge.id,
      label: `测试交接：${edge.label}`,
      tone: 'accent',
      at: nowMs,
    })
    this.ports.emitPush?.(userId, wakeResult.jobId)
    return {
      ok: true,
      jobId: wakeResult.jobId,
      ...(wakeResult.runId ? { runId: wakeResult.runId } : {}),
      snapshot: this.getSnapshot(userId),
    }
  }

  private webhookFlowDeps(): ClusterWebhookFlowDeps {
    return {
      findNodeByWebhookId: (hookId) => this.ports.store.findNodeByWebhookId(hookId),
      getNodeWithSecret: (uid, nid) => this.ports.store.getNodeWithWebhookSecret(uid, nid),
      recordNodeWebhookOutcome: (uid, nid, inp) => this.ports.store.recordNodeWebhookOutcome(uid, nid, inp),
      appendNodeLog: (uid, nid, kind, text, at) => { this.ports.store.appendNodeLog(uid, nid, kind, text, at) },
      appendGuardrailEvent: (uid, nid, label, at) => {
        this.ports.store.appendLiveEvent(uid, { kind: 'guardrail_block', nodeId: nid, label, tone: 'amber', at })
      },
      wakeNode: (uid, nid, inp) => this.wakeNode(uid, nid, inp),
      getSnapshot: (uid) => this.getSnapshot(uid),
      emitPush: this.ports.emitPush,
      dedupeCache: this.webhookDedupe,
      now: this.now,
    }
  }

  configureNodeWebhook(
    userId: string,
    nodeId: string,
    input: ConfigureClusterNodeWebhookRequest,
  ): ClusterNodeWebhookResponse {
    const res = this.ports.store.configureNodeWebhook(userId, nodeId, input)
    this.ports.emitPush?.(userId)
    return {
      ok: true,
      webhook: res.webhook,
      ...(res.secret ? { secret: res.secret } : {}),
      snapshot: this.getSnapshot(userId),
    }
  }

  deleteNodeWebhook(userId: string, nodeId: string): AssistantClusterMutateResponse {
    this.ports.store.deleteNodeWebhook(userId, nodeId)
    this.ports.emitPush?.(userId)
    return { ok: true, snapshot: this.getSnapshot(userId) }
  }

  testNodeWebhook(userId: string, nodeId: string, payload?: unknown): Promise<AssistantClusterMutateResponse> {
    return runClusterWebhookTest(this.webhookFlowDeps(), userId, nodeId, payload)
  }

  handleWebhookIngress(input: ClusterWebhookIngressInput): Promise<ClusterWebhookIngressResult> {
    return runClusterWebhookIngress(this.webhookFlowDeps(), input)
  }

  listNodeRuns(userId: string, nodeId: string, limit = 10): ClusterNodeRunsListResponse {
    const runs = this.ports.store.listNodeRuns(userId, nodeId, limit).map((run) => this.trace.overlaySummary(run))
    return { ok: true, nodeId, runs, journal: this.ports.store.journal.list(userId,nodeId) }
  }

  getNodeRunDetail(userId: string, nodeId: string, runId: string): ClusterNodeRunDetailResponse {
    const detail = this.ports.store.getNodeRunDetail(userId, nodeId, runId)
    return { ok: true, nodeId, run: this.trace.overlayDetail(detail) }
  }

  private routingLocked(userId: string, id: string): boolean {
    return this.wakingNodes.has(`${userId}:${id}`) || this.getSnapshot(userId).nodes.some(n => n.id === id && n.approval)
  }

  async handleCommand(
    userId: string,
    input: ClusterCommandRequest,
  ): Promise<AssistantClusterMutateResponse> {
    return executeClusterCommand(
      {
        store: this.ports.store,
        routingLocked: (uid, nid) => this.routingLocked(uid, nid),
        getSnapshot: (uid) => this.getSnapshot(uid),
        wakeNode: (uid, nid, opts) => this.wakeNode(uid, nid, opts),
        relayout: (uid) => this.relayout(uid),
        emitPush: this.ports.emitPush,
      },
      userId,
      input,
    )
  }

  async handleHttp(
    action: string,
    userId: string,
    id: string,
    body: Record<string, unknown>,
    helpers?: ClusterHttpHelpers,
  ): Promise<ClusterHttpResult> {
    if (action === 'clusterCommand' && Object.hasOwn(body, 'outcome')) {
      if (Object.keys(body).length !== 1) throw new AssistantError(400, 'CLUSTER_OUTCOME_INVALID_REQUEST')
      this.ports.store.outcomes.mutate(userId, body.outcome, this.now(), this.ports.lookupTickets)
      this.ports.emitPush?.(userId)
      return { ok: true, snapshot: this.getSnapshot(userId) }
    }
    if (action === 'clusterDeleteNode' || (action === 'clusterPatchNode' && (body.archived === true || body.reportMode !== undefined))) {
      if (this.routingLocked(userId, id)) {
        throw new AssistantError(409, 'CLUSTER_NODE_BUSY')
      }
    }
    return dispatchClusterHttp(
      {
        store: this.ports.store,
        getSnapshot: (uid) => this.getSnapshot(uid),
        wakeNode: (uid, nid, opts) => this.wakeNode(uid, nid, opts),
        steerNode: (uid, nid, inp, fn) => this.steerNode(uid, nid, inp, fn),
        patchEdge: (uid, eid, patch) => this.patchEdge(uid, eid, patch),
        relayout: (uid) => this.relayout(uid),
        testEdge: (uid, eid) => this.testEdge(uid, eid),
        handleCommand: (uid, inp) => this.handleCommand(uid, inp),
        configureNodeWebhook: (uid, nid, inp) => this.configureNodeWebhook(uid, nid, inp),
        deleteNodeWebhook: (uid, nid) => this.deleteNodeWebhook(uid, nid),
        testNodeWebhook: (uid, nid, payload) => this.testNodeWebhook(uid, nid, payload),
        listNodeRuns: (uid, nid, limit) => this.listNodeRuns(uid, nid, limit),
        getNodeRunDetail: (uid, nid, runId) => this.getNodeRunDetail(uid, nid, runId),
        emitPush: this.ports.emitPush,
      },
      action,
      userId,
      id,
      body,
      helpers,
    )
  }
}

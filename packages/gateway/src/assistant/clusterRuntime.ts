import { randomUUID } from 'node:crypto'
import {
  CLUSTER_HUB_NODE_ID,
  type AssistantClusterMutateResponse,
  type AssistantClusterSnapshot,
  type AssistantComplexityTier,
  type ClusterCommandRequest,
  type ClusterEdge,
  type ClusterNode,
  type ClusterNodeApproval,
  type PatchClusterEdgeRequest,
  type SteerClusterNodeRequest,
} from '@openclaude/protocol'
import { AssistantError } from '../contracts/assistantErrors.js'
import type { AssistantCallbackInbox } from './callbackInbox.js'
import {
  TERMINAL_JOB_STATES,
  buildResidentPrompt,
  checkDownstreamBlock,
  classifyJobOutcome,
  executeClusterCommand,
  formatSteerErrorHint,
  formatTerminalEventLabel,
  mapModelTierToComplexity,
  resolveApprovalTargetNodeId,
  type ClusterOutcomeInput,
  type ClusterPromptWakeOptions,
} from './clusterCommand.js'
import { dispatchClusterHttp, type ClusterHttpHelpers } from './clusterHttp.js'
import type { AssistantClusterStore } from './clusterStore.js'

export type { ClusterHttpHelpers }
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
  readonly approvalPending?: boolean
  readonly confirmationId?: string
  readonly reply?: string
  readonly snapshot: AssistantClusterSnapshot
}

export interface AssistantClusterPorts {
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
    operationId: string
  }) => Promise<{ jobId: string }>
  readonly lookupJob?: (jobId: string) => ClusterJobLookupResult | undefined
  readonly steerActiveJob?: ClusterSteerActiveJobFn
  readonly checkWakeRisk?: (input: {
    userId: string
    node: ClusterNode
    prompt: string
  }) => Promise<ClusterWakeRiskResult | undefined> | ClusterWakeRiskResult | undefined
  readonly notifyMainChat?: (input: {
    userId: string
    nodeId: string
    nodeName: string
    summary: string
    isError?: boolean
  }) => void
  readonly emitPush?: (userId: string, jobId?: string) => void
  readonly warn?: (error: unknown) => void
  readonly now?: () => number
  readonly intervalMs?: number
}

interface JobMeta {
  readonly userId: string
  readonly nodeId: string
  readonly hopDepth: number
  readonly rootChainId: string
}

export class AssistantClusterRuntime {
  private readonly now: () => number
  private readonly intervalMs: number
  private readonly jobMeta = new Map<string, JobMeta>()
  private readonly wakingNodes = new Set<string>()
  private readonly milestonePushAt = new Map<string, number>()
  private timer?: ReturnType<typeof setInterval>
  private stopped = false
  private ticking = false

  constructor(private readonly ports: AssistantClusterPorts) {
    this.now = ports.now ?? Date.now
    this.intervalMs = Math.max(1000, ports.intervalMs ?? DEFAULT_TICK_INTERVAL_MS)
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
      this.jobMeta.delete(node.activeJobId)
      this.ports.store.recordNodeTerminal(userId, node.id, {
        jobId: node.activeJobId,
        status: 'error',
        summary: '服务重启或后台任务失联，已自动复位',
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
        await this.processDueNode(userId, node, nowMs)
      }
    } catch (err) {
      this.ports.warn?.(err)
    } finally {
      this.ticking = false
    }
  }

  private async processDueNode(userId: string, node: ClusterNode, nowMs: number): Promise<void> {
    if (node.scheduleMode !== 'interval' || (node.status !== 'sleep' && node.status !== 'error')) {
      return
    }
    if (node.wakesToday >= node.maxWakesPerDay) {
      this.ports.store.deferNodeNextRun(userId, node.id, nowMs + node.intervalHours * HOUR_MS, nowMs)
      this.ports.store.appendLiveEvent(userId, {
        kind: 'guardrail_block',
        nodeId: node.id,
        label: `${node.name} 今日唤醒已达上限 (${node.wakesToday}/${node.maxWakesPerDay})，跳过定时巡检`,
        tone: 'amber',
        at: nowMs,
      })
      this.ports.emitPush?.(userId)
      return
    }
    try {
      await this.wakeNode(userId, node.id, { reason: `定时常驻巡检（每 ${node.intervalHours}h）` })
    } catch (err) {
      this.ports.store.deferNodeNextRun(userId, node.id, nowMs + DUE_WAKE_BACKOFF_MS, nowMs)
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
          title: c.request.goal.trim().slice(0, 60) || '待你拍板的高风险操作',
          reason: c.reason,
          kind: c.confirmationKind,
          expiresAt: c.expiresAt,
        })
      }
    }
    return this.ports.store.getSnapshot(userId, {
      ...(approvals.size > 0 ? { approvals } : {}),
      ...(approvalCounts.size > 0 ? { approvalCounts } : {}),
      totalApprovalCount: pending.length,
    })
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
  ): Promise<ClusterWakeResult> {
    const lockKey = `${userId}:${nodeId}`
    if (this.wakingNodes.has(lockKey)) throw new AssistantError(409, 'CLUSTER_NODE_BUSY')
    this.wakingNodes.add(lockKey)
    try {
      this.ports.store.ensureHub(userId)
      const node = this.ports.store.getNode(userId, nodeId)
      if (!node) throw new AssistantError(404, 'CLUSTER_NODE_NOT_FOUND')
      this.assertWakeable(userId, node)

      const reason = input?.reason?.trim() || (input?.prompt?.trim() ? '手动指令唤醒' : '手动立即唤醒')
      const { goal, context } = buildResidentPrompt(node, reason, input)

      if (!skipRiskCheck && this.ports.checkWakeRisk) {
        const risk = await this.ports.checkWakeRisk({ userId, node, prompt: input?.prompt?.trim() || goal })
        if (risk) return this.recordApprovalPending(userId, node, risk)
      }

      const model = this.ports.resolveModelForTier?.(mapModelTierToComplexity(node.modelTier))
      const parentSessionKey = this.resolveParentSessionKey(userId)
      const { jobId } = await this.ports.dispatchDelegate({
        userId,
        ...(parentSessionKey ? { parentSessionKey } : {}),
        goal,
        context,
        targetAgentId: node.targetAgentId,
        ...(model ? { model } : {}),
        operationId: `cluster:${node.id}:${randomUUID()}`,
      })

      const hopDepth = input?.hopDepth ?? 0
      this.jobMeta.set(jobId, { userId, nodeId: node.id, hopDepth, rootChainId: input?.rootChainId ?? jobId })

      const nowMs = this.now()
      this.ports.store.recordNodeWake(userId, node.id, {
        jobId,
        reason,
        bubble: input?.fromNodeName ? `接收「${input.fromNodeName}」交接…` : '巡检执行中…',
        hopDepth,
        nowMs,
      })
      this.ports.store.appendLiveEvent(userId, {
        kind: 'node_wake',
        nodeId: node.id,
        label: `唤醒 ${node.name}：${reason.slice(0, 48)}`,
        tone: 'accent',
        at: nowMs,
      })
      this.ports.emitPush?.(userId, jobId)
      return { ok: true, jobId, snapshot: this.getSnapshot(userId) }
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
    input?: { prompt?: string; reason?: string },
  ): Promise<{ jobId: string; snapshot: AssistantClusterSnapshot }> {
    const res = await this.executeWakeNode(
      userId,
      nodeId,
      {
        ...(input?.prompt !== undefined ? { prompt: input.prompt } : {}),
        reason: input?.reason?.trim() || '待拍板审批已放行',
      },
      true,
    )
    return { jobId: res.jobId!, snapshot: res.snapshot }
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
    this.ports.notifyMainChat({
      userId,
      nodeId,
      nodeName,
      summary,
      ...(succeeded ? {} : { isError: true }),
    })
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
    const { succeeded, silent, summary } = classifyJobOutcome(outcome)
    const node = this.ports.store.recordNodeTerminal(userId, nodeId, {
      jobId,
      status: succeeded ? 'sleep' : 'error',
      silent,
      summary,
      nowMs,
    })
    const nodeName = node?.name ?? nodeId
    this.ports.store.appendLiveEvent(userId, {
      kind: succeeded ? 'node_done' : 'node_error',
      nodeId,
      label: formatTerminalEventLabel(nodeName, succeeded, silent, summary),
      tone: succeeded ? 'green' : 'red',
      at: nowMs,
    })
    this.ports.emitPush?.(userId, jobId)
    this.maybeNotifyMainChat(userId, nodeId, node, nodeName, succeeded, silent, summary)

    if (!succeeded || node?.status === 'paused') return true
    await this.cascadeOutgoingEdges(userId, nodeId, nodeName, silent, summary, hopDepth, rootChainId, nowMs)
    return true
  }

  private async cascadeOutgoingEdges(
    userId: string,
    nodeId: string,
    nodeName: string,
    silent: boolean,
    summary: string,
    hopDepth: number,
    rootChainId: string,
    nowMs: number,
  ): Promise<void> {
    for (const edge of this.ports.store.listOutgoingEdges(userId, nodeId)) {
      if (edge.trigger === 'non_silent' && silent) continue
      const target = this.checkEdgeGuardrails(userId, edge, nodeName, hopDepth, nowMs)
      if (!target) continue
      await this.fireOutgoingEdge(userId, edge, nodeName, target, summary, hopDepth, rootChainId, nowMs)
    }
  }

  private recordEdgeBlock(
    userId: string,
    edge: ClusterEdge,
    historyText: string,
    blockedReason: string,
    eventLabel: string,
    nowMs: number,
    nodeId?: string,
  ): void {
    this.ports.store.recordEdgeFired(userId, edge.id, { text: historyText, blockedReason, nowMs })
    this.ports.store.appendLiveEvent(userId, {
      kind: 'guardrail_block',
      fromNodeId: edge.fromNodeId,
      toNodeId: edge.toNodeId,
      edgeId: edge.id,
      ...(nodeId ? { nodeId } : {}),
      label: eventLabel,
      tone: 'amber',
      at: nowMs,
    })
    this.ports.emitPush?.(userId)
  }

  private checkEdgeGuardrails(
    userId: string,
    edge: ClusterEdge,
    nodeName: string,
    hopDepth: number,
    nowMs: number,
  ): ClusterNode | undefined {
    if (
      edge.lastFiredAt !== null &&
      edge.cooldownMinutes > 0 &&
      nowMs - edge.lastFiredAt < edge.cooldownMinutes * 60_000
    ) {
      const remainMin = Math.max(1, Math.ceil((edge.cooldownMinutes * 60_000 - (nowMs - edge.lastFiredAt)) / 60_000))
      const reason = `冷却期未满（剩余约 ${remainMin} 分钟）`
      this.recordEdgeBlock(userId, edge, `${nodeName} 触发「${edge.label}」被冷却护栏拦截`, reason, `冷却护栏拦截：${edge.label}（${reason}）`, nowMs)
      return undefined
    }
    if (hopDepth + 1 > edge.maxHops) {
      const reason = `接力跳数超限（${hopDepth + 1} > ${edge.maxHops}）`
      this.recordEdgeBlock(userId, edge, `${nodeName} 触发「${edge.label}」被最大跳数护栏阻断`, reason, `防死循环熔断：${edge.label}（${reason}）`, nowMs)
      return undefined
    }
    const target = this.ports.store.getNode(userId, edge.toNodeId)
    if (!target) return undefined
    const blockReason = checkDownstreamBlock(target)
    if (blockReason) {
      this.recordEdgeBlock(userId, edge, `${nodeName} → ${target.name} 被拦截`, blockReason, blockReason, nowMs, target.id)
      return undefined
    }
    return target
  }

  private async fireOutgoingEdge(
    userId: string,
    edge: ClusterEdge,
    nodeName: string,
    target: ClusterNode,
    summary: string,
    hopDepth: number,
    rootChainId: string,
    nowMs: number,
  ): Promise<void> {
    try {
      await this.wakeNode(userId, edge.toNodeId, {
        reason: `来自「${nodeName}」的「${edge.label}」接力（第 ${hopDepth + 1} 跳）`,
        hopDepth: hopDepth + 1,
        rootChainId,
        upstreamSummary: summary.slice(0, 4000),
        fromNodeName: nodeName,
        edgeLabel: edge.label,
      })
    } catch (err) {
      this.ports.warn?.(err)
      return
    }
    this.ports.store.recordEdgeFired(userId, edge.id, {
      text: `${nodeName} → ${target.name}：${summary.slice(0, 120)}`,
      nowMs,
    })
    this.ports.store.appendLiveEvent(userId, {
      kind: 'edge_fire',
      fromNodeId: edge.fromNodeId,
      toNodeId: edge.toNodeId,
      edgeId: edge.id,
      label: `${edge.label}：${nodeName} → ${target.name}`,
      tone: 'accent',
      at: nowMs,
    })
    this.ports.emitPush?.(userId)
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
    const updated = this.ports.store.recordNodeSteer(userId, nodeId, message, this.now())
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
          this.jobMeta.delete(oldJobId)
          this.jobMeta.set(res.newJobId, { userId, nodeId, hopDepth, rootChainId: prevMeta?.rootChainId ?? oldJobId })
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
      reason: `测试连线交接（${fromNode.name} → ${toNode.name}：${edge.label}）`,
      fromNodeName: fromNode.name,
      edgeLabel: edge.label,
      upstreamSummary: `[测试交接信号] 来自「${fromNode.name}」的链路测试，请确认已接收并简短返回当前状态。`,
      hopDepth: 1,
    })
    if (wakeResult.approvalPending) return wakeResult
    this.ports.store.recordEdgeFired(userId, edge.id, {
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
    return { ok: true, jobId: wakeResult.jobId, snapshot: this.getSnapshot(userId) }
  }

  async handleCommand(
    userId: string,
    input: ClusterCommandRequest,
  ): Promise<AssistantClusterMutateResponse> {
    return executeClusterCommand(
      {
        store: this.ports.store,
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
  ): Promise<AssistantClusterSnapshot | AssistantClusterMutateResponse> {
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

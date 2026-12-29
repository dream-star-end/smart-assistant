import { randomUUID } from 'node:crypto'
import {
  CLUSTER_HUB_NODE_ID,
  type AssistantClusterMutateResponse,
  type AssistantClusterSnapshot,
  type AssistantComplexityTier,
  type ClusterCommandRequest,
  type ClusterEdge,
  type ClusterModelTier,
  type ClusterNode,
  type ClusterNodeApproval,
  type SteerClusterNodeRequest,
  type WakeClusterNodeRequest,
} from '@openclaude/protocol'
import { AssistantError } from '../contracts/assistantErrors.js'
import type { AssistantCallbackInbox, ConfirmationRecord } from './callbackInbox.js'
import { executeClusterCommand } from './clusterCommand.js'
import { dispatchClusterHttp, type ClusterHttpHelpers } from './clusterHttp.js'
import type { AssistantClusterStore } from './clusterStore.js'

export type { ClusterHttpHelpers }

const DEFAULT_TICK_INTERVAL_MS = 60_000
const HOUR_MS = 3_600_000

export interface AssistantClusterPorts {
  readonly store: AssistantClusterStore
  readonly inbox: AssistantCallbackInbox
  readonly resolveModelForTier?: (tier: AssistantComplexityTier) => string | undefined
  readonly dispatchDelegate: (input: {
    userId: string
    parentSessionKey: string
    goal: string
    context?: string
    targetAgentId?: string
    model?: string
    operationId: string
  }) => Promise<{ jobId: string }>
  readonly emitPush?: (userId: string, jobId?: string) => void
  readonly warn?: (error: unknown) => void
  readonly now?: () => number
  readonly intervalMs?: number
}

export interface ClusterJobTerminalOutcome {
  readonly state: string
  readonly summary?: string
  readonly error?: string
}

export interface ClusterWakeOptions extends WakeClusterNodeRequest {
  readonly hopDepth?: number
  readonly rootChainId?: string
  readonly upstreamSummary?: string
  readonly fromNodeName?: string
  readonly edgeLabel?: string
}

interface JobMeta {
  readonly userId: string
  readonly nodeId: string
  readonly hopDepth: number
  readonly rootChainId: string
}

function mapModelTierToComplexity(tier: ClusterModelTier): AssistantComplexityTier {
  if (tier === 'fast') return 'light'
  if (tier === 'heavy') return 'heavy'
  return 'standard'
}

function buildResidentPrompt(
  node: ClusterNode,
  reason: string,
  opts?: ClusterWakeOptions,
): { goal: string; context: string } {
  const customPrompt = opts?.prompt?.trim()
  const goal = customPrompt
    ? `【常驻岗位·${node.name}】${customPrompt}`
    : opts?.fromNodeName
      ? `【常驻岗位·${node.name}】处理来自「${opts.fromNodeName}」的「${opts.edgeLabel ?? '信号交接'}」交接任务`
      : `【常驻岗位·${node.name}】执行岗位巡检：${node.role}`

  const sections: string[] = [
    `[常驻岗位] ${node.name}（${node.role}）`,
    `[岗位职责]\n${node.duty}`,
  ]
  if (node.memory.trim()) {
    sections.push(`[岗位长期记忆与人工纠偏]\n${node.memory.trim()}`)
  }
  if (opts?.fromNodeName || opts?.upstreamSummary) {
    const header = opts.fromNodeName
      ? `来自「${opts.fromNodeName}」${opts.edgeLabel ? `（${opts.edgeLabel}）` : ''}`
      : '来自上游节点'
    sections.push(`[上游交接] ${header}\n${(opts.upstreamSummary ?? '').trim()}`)
  }
  if (customPrompt) {
    sections.push(`[本次触发指令]\n${customPrompt}`)
  }
  sections.push(`[触发原因] ${reason}`)
  sections.push(
    [
      '[安全与静默协议]',
      '1. 若本次巡检无实质变化或无需打扰下游与用户，请仅回复 HEARTBEAT_OK，勿编造汇报。',
      '2. 严禁未经用户明确拍板擅自执行外发消息/邮件、不可逆删除、生产发布或资金扣费；如遇高风险动作仅给建议并等待审批。',
      '3. 请结论先行、精炼输出，便于下游常驻节点或个人助理直接消费。',
    ].join('\n'),
  )
  return { goal, context: sections.join('\n\n') }
}

function resolveApprovalTargetNodeId(
  confirmation: ConfirmationRecord,
  nodes: readonly ClusterNode[],
): string {
  const op = confirmation.operationId
  if (op.startsWith('cluster:')) {
    const candidateId = op.split(':')[1]
    if (candidateId && nodes.some((n) => n.id === candidateId)) {
      return candidateId
    }
  }
  const activeMatches = nodes.filter(
    (n) => !n.isHub && n.status === 'running' && n.targetAgentId === confirmation.routeDecision.targetAgentId,
  )
  return activeMatches.length === 1 ? activeMatches[0]!.id : CLUSTER_HUB_NODE_ID
}

function classifyJobOutcome(outcome: ClusterJobTerminalOutcome): {
  succeeded: boolean
  silent: boolean
  summary: string
} {
  const succeeded =
    outcome.state === 'completed' || outcome.state === 'done' || outcome.state === 'succeeded'
  const rawSummary = (outcome.summary ?? '').trim()
  const silent = succeeded && (rawSummary.length === 0 || /\bHEARTBEAT_OK\b/i.test(rawSummary))
  if (succeeded) {
    return {
      succeeded: true,
      silent,
      summary: silent ? 'HEARTBEAT_OK（无实质变化）' : rawSummary,
    }
  }
  const errorText = (outcome.error ?? '').trim() || rawSummary || `任务终止（${outcome.state}）`
  return { succeeded: false, silent: false, summary: errorText }
}

function formatTerminalEventLabel(
  nodeName: string,
  succeeded: boolean,
  silent: boolean,
  summary: string,
): string {
  if (!succeeded) return `${nodeName} 执行异常：${summary.slice(0, 48)}`
  return silent ? `${nodeName} 无新变化，静默休眠` : `${nodeName} 完成汇报`
}

function checkDownstreamBlock(target: ClusterNode): string | undefined {
  if (target.status === 'paused') return `下游节点「${target.name}」已暂停`
  if (target.status === 'running' && target.activeJobId) return `下游节点「${target.name}」正在运行中`
  if (target.wakesToday >= target.maxWakesPerDay) {
    return `下游节点「${target.name}」今日唤醒已达上限 (${target.wakesToday}/${target.maxWakesPerDay})`
  }
  return undefined
}

export class AssistantClusterRuntime {
  private readonly now: () => number
  private readonly intervalMs: number
  private readonly jobMeta = new Map<string, JobMeta>()
  private timer?: ReturnType<typeof setInterval>
  private stopped = false
  private ticking = false

  constructor(private readonly ports: AssistantClusterPorts) {
    this.now = ports.now ?? Date.now
    this.intervalMs = Math.max(1000, ports.intervalMs ?? DEFAULT_TICK_INTERVAL_MS)
  }

  start(): void {
    if (this.timer || this.stopped) return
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

  async tick(): Promise<void> {
    if (this.ticking || this.stopped) return
    this.ticking = true
    try {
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
    if (node.scheduleMode !== 'interval' || node.status !== 'sleep') return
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
      this.ports.warn?.(err)
    }
  }

  getSnapshot(userId: string): AssistantClusterSnapshot {
    this.ports.store.ensureHub(userId)
    const nodes = this.ports.store.listNodes(userId)
    const pending = this.ports.inbox.listPendingConfirmations(userId, this.now())
    const approvals = new Map<string, ClusterNodeApproval>()
    for (const c of pending) {
      const targetNodeId = resolveApprovalTargetNodeId(c, nodes)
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
    return this.ports.store.getSnapshot(userId, approvals.size > 0 ? { approvals } : undefined)
  }

  private resolveParentSessionKey(userId: string): string {
    const primary = this.ports.inbox.getPrimarySession(userId)
    if (primary) return `agent:${primary.agentId}:webchat:dm:${primary.sessionId}`
    return `agent:main:webchat:dm:assistant-cluster-${userId}`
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

  async wakeNode(
    userId: string,
    nodeId: string,
    input?: ClusterWakeOptions,
  ): Promise<{ jobId: string; snapshot: AssistantClusterSnapshot }> {
    this.ports.store.ensureHub(userId)
    const node = this.ports.store.getNode(userId, nodeId)
    if (!node) throw new AssistantError(404, 'CLUSTER_NODE_NOT_FOUND')
    this.assertWakeable(userId, node)

    const reason = input?.reason?.trim() || (input?.prompt?.trim() ? '手动指令唤醒' : '手动立即唤醒')
    const model = this.ports.resolveModelForTier?.(mapModelTierToComplexity(node.modelTier))
    const { goal, context } = buildResidentPrompt(node, reason, input)
    const operationId = `cluster:${node.id}:${randomUUID()}`

    const { jobId } = await this.ports.dispatchDelegate({
      userId,
      parentSessionKey: this.resolveParentSessionKey(userId),
      goal,
      context,
      targetAgentId: node.targetAgentId,
      ...(model ? { model } : {}),
      operationId,
    })

    const hopDepth = input?.hopDepth ?? 0
    const rootChainId = input?.rootChainId ?? jobId
    this.jobMeta.set(jobId, { userId, nodeId: node.id, hopDepth, rootChainId })

    const nowMs = this.now()
    this.ports.store.recordNodeWake(userId, node.id, {
      jobId,
      reason,
      bubble: input?.fromNodeName ? `接收「${input.fromNodeName}」交接…` : '巡检执行中…',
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
    return { jobId, snapshot: this.getSnapshot(userId) }
  }

  onMilestone(jobId: string, hint: string): void {
    const cleaned = hint.trim()
    if (!jobId || !cleaned) return
    const meta = this.jobMeta.get(jobId)
    const found = meta ? undefined : this.ports.store.findNodeByJobId(jobId)
    const userId = meta?.userId ?? found?.userId
    const nodeId = meta?.nodeId ?? found?.node.id
    if (!userId || !nodeId) return
    this.ports.store.updateNodeLiveBubble(userId, nodeId, cleaned.slice(0, 100), this.now())
    this.ports.emitPush?.(userId, jobId)
  }

  async onJobTerminal(jobId: string, outcome: ClusterJobTerminalOutcome): Promise<boolean> {
    if (!jobId) return false
    const meta = this.jobMeta.get(jobId)
    const found = meta ? undefined : this.ports.store.findNodeByJobId(jobId)
    const userId = meta?.userId ?? found?.userId
    const nodeId = meta?.nodeId ?? found?.node.id
    if (!userId || !nodeId) return false
    this.jobMeta.delete(jobId)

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

    if (!succeeded) return true
    await this.cascadeOutgoingEdges(
      userId,
      nodeId,
      nodeName,
      silent,
      summary,
      meta?.hopDepth ?? 0,
      meta?.rootChainId ?? jobId,
      nowMs,
    )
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
      const remainMin = Math.max(
        1,
        Math.ceil((edge.cooldownMinutes * 60_000 - (nowMs - edge.lastFiredAt)) / 60_000),
      )
      const reason = `冷却期未满（剩余约 ${remainMin} 分钟）`
      this.recordEdgeBlock(
        userId,
        edge,
        `${nodeName} 触发「${edge.label}」被冷却护栏拦截`,
        reason,
        `冷却护栏拦截：${edge.label}（${reason}）`,
        nowMs,
      )
      return undefined
    }
    if (hopDepth + 1 > edge.maxHops) {
      const reason = `接力跳数超限（${hopDepth + 1} > ${edge.maxHops}）`
      this.recordEdgeBlock(
        userId,
        edge,
        `${nodeName} 触发「${edge.label}」被最大跳数护栏阻断`,
        reason,
        `防死循环熔断：${edge.label}（${reason}）`,
        nowMs,
      )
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
    }
  }

  async steerNode(
    userId: string,
    nodeId: string,
    input: SteerClusterNodeRequest,
    steerActiveJob?: (jobId: string, message: string) => Promise<void>,
  ): Promise<{ snapshot: AssistantClusterSnapshot }> {
    const message = input.message?.trim()
    if (!message || message.length > 2000 || message.includes('\0')) {
      throw new AssistantError(400, 'INVALID_STEER_MESSAGE')
    }
    const updated = this.ports.store.recordNodeSteer(userId, nodeId, message, this.now())
    if (updated.activeJobId && steerActiveJob) {
      try {
        await steerActiveJob(updated.activeJobId, message)
      } catch (err) {
        this.ports.warn?.(err)
      }
    }
    this.ports.emitPush?.(userId, updated.activeJobId ?? undefined)
    return { snapshot: this.getSnapshot(userId) }
  }

  async testEdge(
    userId: string,
    edgeId: string,
  ): Promise<{ jobId: string; snapshot: AssistantClusterSnapshot }> {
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
    return { jobId: wakeResult.jobId, snapshot: this.getSnapshot(userId) }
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

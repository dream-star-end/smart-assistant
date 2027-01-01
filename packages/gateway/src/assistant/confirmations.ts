import {
  ASSISTANT_DEFAULT_MODEL_MAP,
  type AssistantConfirmationKind,
  type AssistantConfirmationResolveResponse,
  type AssistantDispatchRequest,
  type AssistantDispatchResponse,
  type AssistantInflightPushReason,
  type AssistantRouteDecision,
} from '@openclaude/protocol'
import { parseOriginWebchatSessionKey } from '../contracts/originWebchatSession.js'
import type { AssistantRoutesIo } from '../routes/assistant.js'
import { formatAssistantConfirmationChatAppsText } from './masterSessionsBridge.js'
import { completeSteerHandoff } from './workerSteer.js'
import { AssistantError, type Body } from './operations.js'

export function buildConfirmationReason(decision: AssistantRouteDecision): string {
  if (decision.injectionRisk && decision.riskAlert) {
    return '检测到潜在高风险外部操作或越权指令，为保护数据与账号安全，需要您明确确认后再执行。'
  }
  if (decision.injectionRisk) {
    return '检测到请求包含潜在越权或异常指令特征，为确保安全，需要您确认是否按原意继续执行。'
  }
  return '该任务涉及不可逆或高风险外部操作（如删除、计费、公开外发或密钥变更），需要您确认后再派发执行。'
}

export function buildBudgetConfirmationReason(decision: AssistantRouteDecision): string {
  if (decision.execMode === 'swarm_parallel') {
    return '该任务预计需要多专家并行协作，耗时较长且额度消耗较高。您可以确认继续执行，或改用轻量快速执行。'
  }
  if (decision.execMode === 'roundtable_debate') {
    return '该任务预计需要多视角交叉评审，耗时较长且额度消耗较高。您可以确认继续执行，或改用轻量快速执行。'
  }
  return '该任务复杂度较高，预计耗时较长且额度消耗较高。您可以确认继续执行，或改用轻量快速执行。'
}

export function createPendingConfirmationOutcome(
  io: Pick<AssistantRoutesIo, 'inbox' | 'emitInflightPush' | 'pushChatAppsNotification' | 'warn'>,
  userId: string,
  operationId: string,
  parentKey: string,
  persisted: AssistantDispatchRequest,
  decision: AssistantRouteDecision,
  confirmationKind: AssistantConfirmationKind,
  policyReason?: string,
) {
  const confirmationReason =
    confirmationKind === 'budget'
      ? buildBudgetConfirmationReason(decision)
      : policyReason ?? buildConfirmationReason(decision)
  const pending = io.inbox.listPendingConfirmations(userId).find(c =>
    c.parentSessionKey === parentKey && c.confirmationKind === confirmationKind &&
    JSON.stringify(c.request) === JSON.stringify(persisted))
  const confirmation = pending ?? io.inbox.createConfirmation({
    operationId,
    userId,
    parentSessionKey: parentKey,
    request: persisted,
    routeDecision: decision,
    confirmationKind,
    reason: confirmationReason,
  })
  if (!pending) io.inbox.recordMetric({
    userId,
    event: 'confirmations_requested',
    jobId: confirmation.confirmationId,
  })
  io.emitInflightPush?.(userId, 'confirmation', confirmation.confirmationId)
  if (!pending && io.pushChatAppsNotification && io.inbox.getPreferences(userId).chatAppsSyncEnabled) {
    try {
      io.pushChatAppsNotification(userId, {
        outboundId: `cfm-${confirmation.confirmationId}`,
        kind: 'confirmation',
        text: formatAssistantConfirmationChatAppsText({
          userId,
          confirmationId: confirmation.confirmationId,
          confirmationKind,
          goal: persisted.goal,
          reason: confirmationReason,
        }),
      })
    } catch (err) {
      io.warn(err)
    }
  }
  return {
    shortCircuit: {
      ok: true as const,
      operationId: confirmation.operationId,
      reused: Boolean(pending),
      jobId: '',
      agentId: decision.targetAgentId,
      status: 'needs_user' as const,
      execMode: decision.execMode,
      confirmationId: confirmation.confirmationId,
      confirmationKind,
      requiresConfirmation: true,
      confirmationReason,
      routeDecision: decision,
      message:
        confirmationKind === 'budget'
          ? '该任务预计耗时较长且额度消耗较高，请确认继续或改用轻量快速执行。'
          : policyReason ?? '该操作存在潜在风险，需您确认后再继续执行。',
    },
  }
}

export type ConfirmationDispatchFn = (
  parentKey: string,
  input: AssistantDispatchRequest,
  opts?: {
    precomputedDecision?: AssistantRouteDecision
    pushReason?: AssistantInflightPushReason
  },
) => Promise<AssistantDispatchResponse>

function parseClusterConfirmationNodeId(operationId: string): string | undefined {
  if (!operationId.startsWith('cluster:')) return undefined
  const nodeId = operationId.split(':')[1]
  return nodeId || undefined
}

async function resolveClusterConfirmationApprove(
  io: AssistantRoutesIo,
  userId: string,
  confirmationId: string,
  action: 'confirm' | 'confirm_light',
  record: {
    readonly operationId: string
    readonly request: AssistantDispatchRequest
    readonly routeDecision: AssistantRouteDecision
  },
  nodeId: string,
  verbalApproval?: { quote: string; sessionKey: string },
): Promise<AssistantConfirmationResolveResponse> {
  if (!io.cluster) {
    io.inbox.revertConfirmationToPending(confirmationId, userId)
    throw new AssistantError(503, 'CLUSTER_UNAVAILABLE')
  }
  try {
    const woke = await io.cluster.wakeConfirmedNode(userId, nodeId, {
      prompt: record.request.goal,
      ...(record.operationId.startsWith(`cluster:${nodeId}:talk:`) ? { conversation: true } : {}),
      ...(record.operationId.startsWith(`cluster:${nodeId}:trial:`) ? { trial: true } : {}),
      reason: verbalApproval ? `口头确认放行：${verbalApproval.quote.slice(0, 80)}` : '已拍板放行高风险唤醒',
    })
    io.inbox.recordMetric({ userId, event: 'confirmations_approved', jobId: woke.jobId || confirmationId })
    if (verbalApproval) {
      try {
        io.inbox.autonomy.record(
          userId,
          `落实口头确认 · ${confirmationId.slice(0, 16)} · ${verbalApproval.quote.slice(0, 80)}`,
          Date.now(),
        )
      } catch (error) {
        io.warn(error)
      }
    }
    io.emitInflightPush?.(userId, 'confirmation', confirmationId)
    return {
      ok: true,
      confirmationId,
      action,
      ...(verbalApproval ? { resolvedVia: 'verbal_approval' as const } : {}),
      dispatch: {
        ok: true,
        operationId: record.operationId,
        reused: false,
        jobId: woke.jobId,
        agentId: record.routeDecision.targetAgentId,
        status: 'running',
        execMode: record.routeDecision.execMode,
        routeDecision: record.routeDecision,
        message: '已批准并唤醒常驻节点执行。',
      },
    }
  } catch (error) {
    io.inbox.revertConfirmationToPending(confirmationId, userId)
    throw error
  }
}

export async function resolvePendingConfirmation(
  io: AssistantRoutesIo,
  userId: string,
  confirmationId: string,
  body: Body,
  verifyOwnedSession: (userId: string, sessionId: string) => Promise<unknown>,
  executeDispatch: ConfirmationDispatchFn,
  verbalApproval?: { quote: string; sessionKey: string },
): Promise<AssistantConfirmationResolveResponse> {
  const action = body.action
  if (action !== 'confirm' && action !== 'confirm_light' && action !== 'cancel') {
    throw new AssistantError(400, 'INVALID_action')
  }
  if (verbalApproval && action === 'confirm_light') {
    throw new AssistantError(400, 'INVALID_action')
  }
  if (verbalApproval) {
    const existing = io.inbox.getConfirmation(confirmationId)
    if (!existing || existing.userId !== userId) {
      throw new AssistantError(404, 'CONFIRMATION_NOT_FOUND')
    }
    if (existing.parentSessionKey !== verbalApproval.sessionKey) {
      throw new AssistantError(403, 'PARENT_MISMATCH')
    }
    // Keep prompt-injection boundary: suspected external injection must still be clicked in UI.
    if (action === 'confirm' && existing.injectionRisk) {
      throw new AssistantError(403, 'INJECTION_CONFIRMATION_REQUIRES_UI')
    }
  }
  if (action === 'cancel') {
    const existing = io.inbox.getConfirmation(confirmationId)
    const cancelled = io.inbox.cancelConfirmation(confirmationId, userId)
    if (!cancelled.ok) throw new AssistantError(cancelled.status, cancelled.code)
    io.inbox.recordMetric({ userId, event: 'confirmations_cancelled', jobId: confirmationId })
    const clusterNodeId = existing ? parseClusterConfirmationNodeId(existing.operationId) : undefined
    if (clusterNodeId && io.cluster) {
      try {
        io.cluster.onConfirmationRejected(userId, clusterNodeId, verbalApproval?.quote ?? existing?.reason)
      } catch (error) {
        io.warn(error)
      }
    }
    if (verbalApproval) {
      try {
        io.inbox.autonomy.record(
          userId,
          `落实口头取消 · ${confirmationId.slice(0, 16)} · ${verbalApproval.quote.slice(0, 80)}`,
          Date.now(),
        )
      } catch (error) {
        io.warn(error)
      }
    }
    io.emitInflightPush?.(userId, 'confirmation', confirmationId)
    return {
      ok: true,
      confirmationId,
      action: 'cancel',
      ...(verbalApproval ? { resolvedVia: 'verbal_approval' as const } : {}),
    }
  }
  if (action === 'confirm_light') {
    const existing = io.inbox.getConfirmation(confirmationId)
    if (!existing || existing.userId !== userId) {
      throw new AssistantError(404, 'CONFIRMATION_NOT_FOUND')
    }
    if (existing.confirmationKind !== 'budget') {
      throw new AssistantError(400, 'INVALID_action')
    }
  }
  const claimed = io.inbox.claimConfirmationForApprove(confirmationId, userId)
  if (!claimed.ok) throw new AssistantError(claimed.status, claimed.code)
  const record = claimed.confirmation
  if (action === 'confirm_light' && record.confirmationKind !== 'budget') {
    io.inbox.revertConfirmationToPending(confirmationId, userId)
    throw new AssistantError(400, 'INVALID_action')
  }
  const clusterNodeId = parseClusterConfirmationNodeId(record.operationId)
  if (clusterNodeId) {
    return resolveClusterConfirmationApprove(io, userId, confirmationId, action, record, clusterNodeId, verbalApproval)
  }
  const origin = parseOriginWebchatSessionKey(record.parentSessionKey)
  if (!origin) {
    io.inbox.revertConfirmationToPending(confirmationId, userId)
    throw new AssistantError(400, 'INVALID_PARENT_SESSION')
  }
  try {
    await verifyOwnedSession(userId, origin.peerId)
    const originalId = record.request.replacesJobId
    if (originalId) {
      const original = io.inbox.byJob(originalId)
      if (!original || original.userId !== userId || original.request?.parentSessionKey !== record.parentSessionKey ||
          !['running', 'queued'].includes(original.status) || io.inbox.hasCallbackForJob(userId, originalId)) {
        throw new AssistantError(409, 'STEER_SOURCE_CHANGED')
      }
    }
    const dispatchOpId = record.operationId
    const lightModel = io.router.resolveModelForTier?.('light') ?? ASSISTANT_DEFAULT_MODEL_MAP.light
    const dispatchReq: AssistantDispatchRequest =
      action === 'confirm_light'
        ? {
            ...record.request,
            operationId: dispatchOpId,
            parentSessionKey: record.parentSessionKey,
            model: lightModel,
            effort: 'low',
            execMode: 'single_worker',
            confirmed: true,
          }
        : {
            ...record.request,
            operationId: dispatchOpId,
            parentSessionKey: record.parentSessionKey,
            confirmed: true,
          }
    const precomputedDecision: AssistantRouteDecision =
      action === 'confirm_light'
        ? {
            ...record.routeDecision,
            complexityTier: 'light',
            execMode: 'single_worker',
            recommendedModel: lightModel,
            recommendedEffort: 'low',
          }
        : record.routeDecision
    const dispatch = await executeDispatch(record.parentSessionKey, dispatchReq, {
      precomputedDecision,
    })
    if (originalId) await completeSteerHandoff(io, userId, originalId, record.parentSessionKey, dispatch)
    const metricJobId = dispatch.jobId || confirmationId
    io.inbox.recordMetric({ userId, event: 'confirmations_approved', jobId: metricJobId })
    if (action === 'confirm_light') {
      io.inbox.recordMetric({ userId, event: 'confirm_light', jobId: metricJobId })
    }
    if (verbalApproval) {
      try {
        io.inbox.autonomy.record(
          userId,
          `落实口头确认 · ${confirmationId.slice(0, 16)} · ${verbalApproval.quote.slice(0, 80)}`,
          Date.now(),
        )
      } catch (error) {
        io.warn(error)
      }
    }
    io.emitInflightPush?.(userId, 'confirmation', confirmationId)
    return {
      ok: true,
      confirmationId,
      action,
      ...(verbalApproval ? { resolvedVia: 'verbal_approval' as const } : {}),
      dispatch,
    }
  } catch (error) {
    // Never create a fresh id for an unknown receipt. An accepted turn may still be running.
    if (!io.inbox.getOperation(record.operationId)) io.inbox.revertConfirmationToPending(confirmationId, userId)
    throw error
  }
}

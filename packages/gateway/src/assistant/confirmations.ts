import type {
  AssistantConfirmationKind,
  AssistantDispatchRequest,
  AssistantRouteDecision,
} from '@openclaude/protocol'
import type { AssistantRoutesIo } from '../routes/assistant.js'
import { formatAssistantConfirmationChatAppsText } from './masterSessionsBridge.js'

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
  io: AssistantRoutesIo,
  userId: string,
  operationId: string,
  parentKey: string,
  persisted: AssistantDispatchRequest,
  decision: AssistantRouteDecision,
  confirmationKind: AssistantConfirmationKind,
) {
  const confirmationReason =
    confirmationKind === 'budget'
      ? buildBudgetConfirmationReason(decision)
      : buildConfirmationReason(decision)
  const confirmation = io.inbox.createConfirmation({
    operationId,
    userId,
    parentSessionKey: parentKey,
    request: persisted,
    routeDecision: decision,
    confirmationKind,
    reason: confirmationReason,
  })
  io.inbox.recordMetric({
    userId,
    event: 'confirmations_requested',
    jobId: confirmation.confirmationId,
  })
  io.emitInflightPush?.(userId, 'confirmation', confirmation.confirmationId)
  if (io.pushChatAppsNotification && io.inbox.getPreferences(userId).chatAppsSyncEnabled) {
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
      operationId,
      reused: false,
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
          : '该操作存在潜在风险，需您确认后再继续执行。',
    },
  }
}

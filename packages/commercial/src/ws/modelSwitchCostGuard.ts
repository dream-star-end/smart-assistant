import {
  collabModeToTeamMode,
  isCollaborationMode,
  isCursorContextTier,
  isServiceTier,
} from '@openclaude/protocol'
import { ModelSwitchCostError, type ModelSwitchCostService } from '../billing/modelSwitchCost.js'

/** The trusted image feature is a separate fixed-price request, not a chat switch. */
export async function checkModelSwitchFrame(
  service: ModelSwitchCostService | undefined,
  uid: string,
  frame: Record<string, unknown>,
  input: {
    sessionId: string
    requestId: string | null
    targetModel: string | null
    text: string
    temporaryImageFeature: boolean
    /** Headless system callbacks (cron_origin / lease-callback) have no interactive UI for
     *  modelSwitchConsent; waive MODEL_SWITCH_CONFIRMATION_REQUIRED while preserving balance,
     *  target authorization, and fail-closed availability checks. */
    waiveInteractiveConfirmation?: boolean
  },
): Promise<{ code: string; message: string } | null> {
  if (!service || input.temporaryImageFeature) return null
  if (!input.targetModel)
    return { code: 'UNRESOLVED_AGENT_MODEL', message: '模型尚未确定，请刷新后重试' }
  if (!input.requestId)
    return { code: 'MODEL_SWITCH_REQUEST_ID_REQUIRED', message: '请刷新页面后重试，以确认本轮费用' }
  try {
    const content =
      frame.content && typeof frame.content === 'object'
        ? (frame.content as Record<string, unknown>)
        : {}
    const explicitCollabMode = isCollaborationMode(frame.collabMode) ? frame.collabMode : undefined
    const collabMode = explicitCollabMode ?? (frame.swarmMode === true ? 'swarm' : undefined)
    const teamMode = explicitCollabMode
      ? collabModeToTeamMode(explicitCollabMode)
      : frame.swarmMode === true
        ? false
        : frame.teamMode === true
    await service.assertAuthorized(
      uid,
      {
        sessionId: input.sessionId,
        requestId: input.requestId,
        targetModel: input.targetModel,
        agentId: typeof frame.agentId === 'string' ? frame.agentId : 'main',
        teamMode,
        ...(collabMode !== undefined ? { collabMode } : {}),
        ...(typeof frame.advisorModel === 'string' ? { advisorModel: frame.advisorModel } : {}),
        text: input.text,
        ...(isCursorContextTier(frame.contextTier) ? { contextTier: frame.contextTier } : {}),
        ...(isServiceTier(frame.serviceTier) ? { serviceTier: frame.serviceTier } : {}),
        mediaCount: Array.isArray(content.media) ? content.media.length : 0,
      },
      typeof frame.modelSwitchConsent === 'string' ? frame.modelSwitchConsent : undefined,
    )
    return null
  } catch (error) {
    if (
      input.waiveInteractiveConfirmation === true &&
      error instanceof ModelSwitchCostError &&
      error.code === 'MODEL_SWITCH_CONFIRMATION_REQUIRED'
    ) {
      return null
    }
    return {
      code: error instanceof ModelSwitchCostError ? error.code : 'MODEL_SWITCH_UNAVAILABLE',
      message: error instanceof ModelSwitchCostError ? error.message : '费用确认暂不可用，请重试',
    }
  }
}

const userActionRequiredCodes = new Set([
  'MODEL_SWITCH_CONFIRMATION_REQUIRED',
  'MODEL_SWITCH_INSUFFICIENT_BALANCE',
  'MODEL_SWITCH_QUOTE_CHANGED',
  'MODEL_SWITCH_REQUEST_ID_REQUIRED',
  'ERR_INSUFFICIENT_CREDITS',
  'INSUFFICIENT_CREDITS',
  'MODEL_NOT_AVAILABLE',
  'MODEL_AUTHORITY_REJECTED',
  'DESKTOP_REQUIRES_REMOTE_POOL_MODEL',
  'UNAUTHORIZED_MODEL',
  'UNRESOLVED_AGENT_MODEL',
  'AGENT_NOT_FOUND',
  'INVALID_REQUEST',
  'INVALID_BIND_PAYLOAD',
  'INVALID_SESSION_ID',
  'ERR_FRAME_TOO_BIG',
])

export function promptQueueDispositionForCode(code: string): 'retryable' | 'user_action_required' {
  const normalized = typeof code === 'string' ? code.trim().toUpperCase() : ''
  return userActionRequiredCodes.has(code) || userActionRequiredCodes.has(normalized)
    ? 'user_action_required'
    : 'retryable'
}

/** OCV5-391: what a refused scheduler replay does with its recovery job. A refusal the user has
 * to act on (retired or unauthorized model, credits, agent, invalid input) never succeeds by
 * waiting, so the job stops; anything else waits for the next attempt. */
export function _recoveryRefusalAction(code: string): 'pause' | 'requeue' {
  return promptQueueDispositionForCode(code) === 'user_action_required' ? 'pause' : 'requeue'
}

export function shouldRejectCodexTurnForG7(
  hasActiveTurn: boolean,
  isPromptQueueDispatch: boolean,
): boolean {
  return hasActiveTurn && !isPromptQueueDispatch
}

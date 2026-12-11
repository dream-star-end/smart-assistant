/**
 * Engine-specific idle watchdog and silent backstop timeout selectors.
 *
 * Lives in `gateway-engines` (L2, `special-case` authority) so L3 `gateway-session`
 * modules (`sessionSubmit.ts`, `sessionTurnRunner.ts`, `sessionManager.ts`) consume
 * engine timeout policies downward without back-edges into `sessionManager.ts`.
 */
import { isBoxApiModel } from '@openclaude/protocol'
import type { GatewayTurnPhase } from '../ccbMessageParser.js'
import { isBoxGptWebCatalogModel } from './cursorBoxCcExec.js'

export const IDLE_TIMEOUT_TOOL_MS = 15 * 60_000
export const IDLE_TIMEOUT_DEFAULT_MS = 5 * 60_000
export const BOX_ACTIVE_TURN_IDLE_MS = 4 * 60 * 60_000 + 5 * 60_000
export const BOX_GPT_WEB_ACTIVE_TURN_IDLE_MS = 6 * 60 * 60_000 + 15 * 60_000

function isBoxActiveTurn(engineId?: string, modelId?: string): boolean {
  return engineId === 'ccb' && isBoxApiModel(modelId)
}

function isBoxGptWebActiveTurn(engineId?: string, modelId?: string): boolean {
  return (
    (engineId === 'cursor' || engineId === 'ccb' || engineId === undefined) &&
    isBoxGptWebCatalogModel(modelId)
  )
}

export function pickTurnSilentBackstopMs(engineId?: string, modelId?: string): number {
  if (isBoxGptWebActiveTurn(engineId, modelId)) return BOX_GPT_WEB_ACTIVE_TURN_IDLE_MS
  return isBoxActiveTurn(engineId, modelId) ? BOX_ACTIVE_TURN_IDLE_MS : 30 * 60_000
}

export function pickIdleTimeoutMs(
  currentTurnStatus: GatewayTurnPhase | undefined,
  pendingToolCalls: number,
  engineId?: string,
  modelId?: string,
): number {
  if (isBoxGptWebActiveTurn(engineId, modelId)) return BOX_GPT_WEB_ACTIVE_TURN_IDLE_MS
  if (isBoxActiveTurn(engineId, modelId)) return BOX_ACTIVE_TURN_IDLE_MS
  const inNonStreamingPhase =
    currentTurnStatus === 'compacting' ||
    (typeof currentTurnStatus === 'object' && currentTurnStatus !== null)
  if (
    pendingToolCalls > 0 ||
    inNonStreamingPhase ||
    engineId === 'ccb' ||
    engineId === 'codex' ||
    engineId === 'grok' ||
    engineId === 'cursor' ||
    engineId === 'zcode' ||
    engineId === 'antigravity' ||
    engineId === 'pi'
  ) {
    return IDLE_TIMEOUT_TOOL_MS
  }
  return IDLE_TIMEOUT_DEFAULT_MS
}

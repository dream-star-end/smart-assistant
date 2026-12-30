/**
 * Engine-specific idle watchdog and silent backstop timeout selectors.
 *
 * Lives in `gateway-engines` (L2, `special-case` authority) so L3 `gateway-session`
 * modules (`sessionSubmit.ts`, `sessionTurnRunner.ts`, `sessionManager.ts`) consume
 * engine timeout policies downward without back-edges into `sessionManager.ts`.
 */
import { type ModelAuthorityEngine, isBoxApiModel, isBoxGptWebModel } from '@openclaude/protocol'
import type { GatewayTurnPhase } from '../ccbMessageParser.js'
import type { EngineAdapter } from './engineAdapter.js'

// Active tools get a longer quiet window; ordinary inference, compaction
// and recovery after a native wake must still detect a stall promptly.
const IDLE_TIMEOUT_INFERENCE_MS = 15 * 60_000
export const IDLE_TIMEOUT_TOOL_MS = 30 * 60_000
export const IDLE_TIMEOUT_DEFAULT_MS = 5 * 60_000
export const IDLE_CHECK_INTERVAL_MS = 15_000
export const BOX_ACTIVE_TURN_IDLE_MS = 4 * 60 * 60_000 + 5 * 60_000
export const BOX_GPT_WEB_ACTIVE_TURN_IDLE_MS = 6 * 60 * 60_000 + 15 * 60_000

export type EngineWait = Pick<
  EngineAdapter,
  'waitingForUserInput' | 'restingUntil' | 'toolWaitUntil'
>

export function validWaitDeadline(at?: number): number | undefined {
  return at !== undefined && Number.isSafeInteger(at) && at > 0 ? at : undefined
}

/** A native wake is followed by the normal inference window. A tool already
 * has its own timeout: allow only one tick to receive its final result.
 * The submit watchdog, silent backstop and delegate all use the same facts.
 * No heartbeat, timer reset or write to lastActivityAt on behalf of a wait. */
export function isEngineWaitProtected(wait: EngineWait, now = Date.now()): boolean {
  const restingUntil = validWaitDeadline(wait.restingUntil)
  const toolWaitUntil = validWaitDeadline(wait.toolWaitUntil)
  return (
    wait.waitingForUserInput === true ||
    (restingUntil !== undefined && now - restingUntil < IDLE_TIMEOUT_INFERENCE_MS) ||
    (toolWaitUntil !== undefined && now - toolWaitUntil < IDLE_CHECK_INTERVAL_MS)
  )
}

/** Exhaustive per-engine idle timeout map covering every canonical engine id. */
export const ENGINE_IDLE_TIMEOUT_MS: Readonly<Record<ModelAuthorityEngine, number>> = {
  ccb: IDLE_TIMEOUT_INFERENCE_MS,
  codex: IDLE_TIMEOUT_INFERENCE_MS,
  grok: IDLE_TIMEOUT_INFERENCE_MS,
  cursor: IDLE_TIMEOUT_INFERENCE_MS,
  zcode: IDLE_TIMEOUT_INFERENCE_MS,
  antigravity: IDLE_TIMEOUT_INFERENCE_MS,
  pi: IDLE_TIMEOUT_INFERENCE_MS,
}

function isBoxActiveTurn(engineId?: string, modelId?: string): boolean {
  return engineId === 'ccb' && isBoxApiModel(modelId)
}

function isBoxGptWebActiveTurn(engineId?: string, modelId?: string): boolean {
  return (
    (engineId === 'cursor' || engineId === 'ccb' || engineId === undefined) &&
    isBoxGptWebModel(modelId)
  )
}

export function pickTurnSilentBackstopMs(engineId?: string, modelId?: string): number {
  if (isBoxGptWebActiveTurn(engineId, modelId)) return BOX_GPT_WEB_ACTIVE_TURN_IDLE_MS
  return isBoxActiveTurn(engineId, modelId) ? BOX_ACTIVE_TURN_IDLE_MS : 60 * 60_000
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
  if (pendingToolCalls > 0) return IDLE_TIMEOUT_TOOL_MS
  if (inNonStreamingPhase) return IDLE_TIMEOUT_INFERENCE_MS
  if (engineId && Object.prototype.hasOwnProperty.call(ENGINE_IDLE_TIMEOUT_MS, engineId)) {
    return ENGINE_IDLE_TIMEOUT_MS[engineId as ModelAuthorityEngine]
  }
  return IDLE_TIMEOUT_DEFAULT_MS
}

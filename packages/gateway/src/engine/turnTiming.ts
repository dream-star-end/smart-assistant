import { dispatchTimingFields, PassiveStageTiming, type StageIdentity } from '../contracts/engineStageTiming.js'
import type { TurnParams } from './engineAdapter.js'
import type { EngineEvent } from './engineEvents.js'

/** Adapter-relative, not provider TTFT. Never pass the prompt, route, or RPC
 * record to the log sink. Dispatch attempts and engine retries are distinct. */
export function startTurnTiming(
  engine: 'pi' | 'antigravity',
  params: Pick<TurnParams, 'timingDispatch' | 'traceId' | 'engineAttempt'>,
  model: string | undefined,
  sessionKey: string,
  emit: (fields: StageIdentity & { stage: string; elapsedMs: number }) => void,
): PassiveStageTiming {
  return new PassiveStageTiming({
    engine, generation: 1, traceId: params.traceId, sessionKey, model,
    engineAttempt: params.engineAttempt, ...dispatchTimingFields(params.timingDispatch),
  }, emit)
}

export function markFirstDisplayable(timing: PassiveStageTiming, event: EngineEvent): void {
  if (event.kind !== 'block') return
  const block = event.block
  if (block.kind === 'tool_use' ||
      ((block.kind === 'text' || block.kind === 'thinking') && Boolean(block.text))) {
    timing.once('first_displayable')
  }
}

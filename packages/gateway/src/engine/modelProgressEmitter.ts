import { unifiedModelProgress as isUnifiedModelProgressEnabled } from '../gatewayRuntimeSettings.js'
import type { ModelProgressPhase } from '../ccbParserTypes.js'

export type { ModelProgressPhase }

export interface ModelProgressEmitterOptions {
  /** Guard evaluated before emitting (e.g. turn already finalized or superseded). */
  readonly isFinalized?: () => boolean
  /** Injectable clock for deterministic testing. */
  readonly nowMs?: () => number
  /** Injectable env map for rollback switch testing. */
  readonly env?: NodeJS.ProcessEnv
}

/**
 * OCV5-1146 (P0-2c): Env rollback switch. Set `OC_GATEWAY_UNIFIED_MODEL_PROGRESS=0`
 * to disable unified non-CCB `model_progress` heartbeat emissions immediately.
 */
export { unifiedModelProgress as isUnifiedModelProgressEnabled } from '../gatewayRuntimeSettings.js'

/**
 * Per-turn edge-triggered & flood-gated `model_progress` heartbeat state machine.
 *
 * Contract (aligned with `ccbAdapter.ts` + `session/turnEvents.ts:handleModelProgress`):
 * - Must be instantiated per turn (NEVER shared on a persistent adapter instance) so
 *   turn N+1 always emits fresh `'call_start'` / `'thinking_start'` / `'thinking_stop'` edges.
 * - `'call_start'` fires at most once per turn (clears cold-start `engine_starting` / `engine_resuming`).
 * - `'thinking_start'` and `'thinking_stop'` are strictly edge-triggered: repeated delta chunks
 *   never cause an event storm.
 * - `markContentOrTool()` closes an open thinking block (`'thinking_stop'`) and ensures
 *   `'call_start'` has been emitted before non-thinking content or tool execution.
 * - `finalize()` closes any active thinking block and locks the emitter against late emissions.
 */
export class ModelProgressEmitter {
  private callStarted = false
  private inThinking = false
  private lastEmitAtMs = 0
  private finalized = false
  private readonly emitPhase: (phase: ModelProgressPhase) => void
  private readonly isFinalizedFn?: () => boolean
  private readonly nowMs: () => number
  private readonly env: NodeJS.ProcessEnv | undefined

  constructor(
    emitPhase: (phase: ModelProgressPhase) => void,
    opts?: ModelProgressEmitterOptions,
  ) {
    this.emitPhase = emitPhase
    this.isFinalizedFn = opts?.isFinalized
    this.nowMs = opts?.nowMs ?? Date.now
    this.env = opts?.env
  }

  get isCallStarted(): boolean {
    return this.callStarted
  }

  get isInThinking(): boolean {
    return this.inThinking
  }

  get lastEmitTimestampMs(): number {
    return this.lastEmitAtMs
  }

  get isFinalized(): boolean {
    return this.finalized || this.isFinalizedFn?.() === true
  }

  private canEmit(): boolean {
    if (this.finalized || this.isFinalizedFn?.() === true) return false
    return isUnifiedModelProgressEnabled(this.env)
  }

  markCallStart(): boolean {
    if (!this.canEmit() || this.callStarted) return false
    this.callStarted = true
    this.lastEmitAtMs = this.nowMs()
    this.emitPhase('call_start')
    return true
  }

  markThinkingStart(): boolean {
    if (!this.canEmit()) return false
    this.markCallStart()
    if (this.inThinking) return false
    this.inThinking = true
    this.lastEmitAtMs = this.nowMs()
    this.emitPhase('thinking_start')
    return true
  }

  markThinkingStop(): boolean {
    if (!this.inThinking || !this.canEmit()) return false
    this.inThinking = false
    this.lastEmitAtMs = this.nowMs()
    this.emitPhase('thinking_stop')
    return true
  }

  markContentOrTool(): void {
    if (!this.canEmit()) return
    if (this.inThinking) {
      this.markThinkingStop()
    }
    this.markCallStart()
  }

  /**
   * Emits a final `'thinking_stop'` if currently in thinking, then permanently
   * locks the emitter for this turn so late/post-terminal events never fire.
   */
  finalize(): void {
    if (this.finalized) return
    if (this.inThinking && !this.isFinalizedFn?.() && isUnifiedModelProgressEnabled(this.env)) {
      this.inThinking = false
      this.lastEmitAtMs = this.nowMs()
      this.emitPhase('thinking_stop')
    } else {
      this.inThinking = false
    }
    this.finalized = true
  }
}

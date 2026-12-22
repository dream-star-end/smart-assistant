// Identity is shared across boot, in-flight and newly imported turn code.
export class TurnIdleTimeoutError extends Error {
  readonly code = 'TURN_IDLE_TIMEOUT'
}

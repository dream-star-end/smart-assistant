/**
 * Gateway singleton & helpers for Sticky Antigravity Failover (OCV5-1090).
 *
 * Active on selfhost (`isEngineLocalTurnExempt(env)`) unless explicitly disabled
 * via `OC_ANTIGRAVITY_FAILOVER=off`. Keeps commercial deployments unaffected unless
 * opted in via `OC_ANTIGRAVITY_FAILOVER=on`.
 */
import {
  AntigravityFailoverController,
  formatAntigravityFailoverNotice,
  isRecoverableFailoverError,
  resolveAntigravityFailoverChain,
  type AntigravityFailoverReason,
  type FailoverSelectionResult,
} from '@openclaude/protocol'
import { isEngineLocalTurnExempt } from './modelAuthority.js'

export {
  AntigravityFailoverController,
  formatAntigravityFailoverNotice,
  isRecoverableFailoverError,
  resolveAntigravityFailoverChain,
  type AntigravityFailoverReason,
  type FailoverSelectionResult,
}

export function isAntigravityFailoverEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.OC_ANTIGRAVITY_FAILOVER ?? '').trim().toLowerCase()
  if (raw === '0' || raw === 'off' || raw === 'false') return false
  if (raw === '1' || raw === 'on' || raw === 'true') return true
  return isEngineLocalTurnExempt(env)
}

let defaultController = new AntigravityFailoverController()

export function getGatewayAntigravityFailover(): AntigravityFailoverController {
  return defaultController
}

/** Test-only reset helper so unit tests run with clean breaker + session pins. */
export function resetGatewayAntigravityFailoverForTests(
  controller?: AntigravityFailoverController,
): void {
  defaultController = controller ?? new AntigravityFailoverController()
}

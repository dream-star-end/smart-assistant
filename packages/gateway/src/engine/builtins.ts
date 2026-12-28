/**
 * Local engine boot order is significant: the CCB factory finishes registering
 * the guarded backend before the remote driver's wrappers capture it. Both
 * session boot and SDK import execute this one module, including when only a
 * subset of engines is enabled. Pi needs session services and is bound last.
 */
import './ccbFactory.js'
import './codexAdapter.js'
import './grokAdapter.js'
import './zcodeAdapter.js'
import './antigravityAdapter.js'
import type { PiSessionServices } from './piAdapter.js'
import { classifyRunError } from '../execEnv/errorClassify.js'

export function bindPiSessionServices(
  session: Pick<PiSessionServices, 'persistRunContextSnapshot' | 'projectPiPlatform'>,
  buildPromptContext: PiSessionServices['buildPromptContext'],
): Readonly<PiSessionServices> {
  const pi: PiSessionServices = {
    ...session,
    buildPromptContext,
    classifyError: detail => classifyRunError(detail).code,
  }
  return Object.freeze(pi)
}

export {
  isBoxContinuationRejectedDetail, isCcbUserCancellationDiagnostic, classifyCcbErrorKind, asCcbSessionTotals,
  FENCED_TURN_LEASE_CODES, FENCED_TURN_SHUTDOWN_GRACE_MS, type CcbSessionTotals, CcbAdapter,
} from './ccbAdapter.js'
export { classifyCodexErrorKind, buildCodexBillingEvent, CodexAdapter } from './codexAdapter.js'
export { GrokAdapter, readLatestGrokNativeHandoff, type GrokRouteOverride } from './grokAdapter.js'
export { ZcodeAdapter, ZCODE_MAX_PROMPT_ARG_BYTES, type ZcodeRouteOverride } from './zcodeAdapter.js'

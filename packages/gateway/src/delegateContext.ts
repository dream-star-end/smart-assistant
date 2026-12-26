// Compatibility API for existing delegate consumers. All entrypoints share the same
// process key, refresh scope and caller-receipt verifier in callerIdentity.
import { DELEGATE_CONTEXT_HEADER } from './contracts/launchNames.js'
export { DELEGATE_CONTEXT_HEADER }
export {
  DELEGATE_CONTEXT_TTL_MS,
  type DelegateContextClaimsV1,
  type DelegateContextClaimsV2,
  isValidConsultReceipt,
  type DelegateContextClaims,
  CONSULT_INVOCATION_HEADER,
  resetDelegateContextKeyForTests,
  setDelegateContextKeyForTests,
  type McpCallerScope,
  withinMcpCallerScope,
  refreshScopedMcpCaller,
  issueDelegateContextToken,
  issueMcpCallerToken,
  issueConsultTurnToken,
  issueParentCallerToken,
  isConsultTurnClaims,
  hashConsultTurnToken,
  resolveConsultTokenReceipt,
  encodeStoredConsultReceipt,
  matchesStoredConsultReceipt,
  decodeConsultTurnClaims,
  inspectConsultTurnToken,
  verifyDelegateContextToken,
} from './callerIdentity.js'

export function readDelegateContextHeader(headers: Record<string, unknown> | undefined): string | undefined {
  if (!headers) return undefined
  const direct = headers[DELEGATE_CONTEXT_HEADER]
  if (typeof direct === 'string') return direct
  const lower = headers[DELEGATE_CONTEXT_HEADER.toLowerCase()]
  return typeof lower === 'string' ? lower : undefined
}

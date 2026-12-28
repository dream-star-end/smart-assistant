/**
 * Engine capability predicates for billed commercial delegation (OCV5-895 / OCV5-897).
 *
 * Encapsulated inside `gateway-engines` so `localExecution.ts`,
 * `delegateModelCatalogPrompt.ts`, and `teamMode.ts` share a single source of
 * truth without branching on raw engine literals outside the adapter layer (R3-special-case).
 */

import { getCatalogEngineCapabilities } from './engineAdapter.js'

/** A separate provider-specific CCB proof is required for proxy advisors.
 * Only these two advisor routes use master admission with an engine proof. */
export function isBilledAdvisorMasterAdmittedEngine(engine: unknown): engine is 'codex' | 'antigravity' {
  if (typeof engine !== 'string') return false
  const capabilities = getCatalogEngineCapabilities(engine)
  return capabilities?.supportsAdvisor === true &&
    (capabilities.advisorConsultKind === 'codex_route' || capabilities.advisorConsultKind === 'antigravity_lease')
}

/** Shared by team panels, roundtable planning, plan validation and roster
 * fallback. Callers still own routing, model allowlists and local-only gates. */
export function isDeliberationCandidate(model: { readonly engine: string; readonly available: boolean }): boolean {
  return Boolean(model.available) && model.engine !== 'cursor'
}

/** Engines eligible for commercial `billed_delegate` preflight & prompt advertisement. */
const COMMERCIAL_BILLED_DELEGATE_ENGINES: ReadonlySet<string> = new Set([
  'ccb',
  'grok',
  'codex',
  'antigravity',
])

/**
 * Engine-reported engines (non-CCB) that admit master billing + provider route
 * before local execution under `kind === 'billed_delegate'`.
 */
const BILLED_DELEGATE_MASTER_ADMITTED_ENGINES: ReadonlySet<string> = new Set([
  'grok',
  'codex',
  'antigravity',
])

export function isCommercialBilledDelegateEngine(engine: string): boolean {
  return COMMERCIAL_BILLED_DELEGATE_ENGINES.has(engine)
}

export function isBilledDelegateMasterAdmittedEngine(engine: string): boolean {
  return BILLED_DELEGATE_MASTER_ADMITTED_ENGINES.has(engine)
}

/** CCB advisors require a provider-specific profile proof, not master engine admission. */
export function advisorNeedsProfileProof(engine: unknown): engine is 'ccb' {
  return engine === 'ccb'
}

/** A master billing lane alone cannot create a remote driver. In particular Grok
 * has master billing but is not a supported remote-lane execution backend. */
export function isRemoteDelegateEngine(engine: unknown): engine is 'ccb' | 'codex' | 'antigravity' {
  return engine === 'ccb' || engine === 'codex' || engine === 'antigravity'
}

/** Keep raw engine identity separate from the two reporting vocabularies. */
export const delegateUsagePolicy = {
  isCodexAuthorityEngine: (engine?: string) => engine === 'codex',
  resolveFinalGoalUsageEngine: (engineId?: string): 'codex' | 'ccb' => engineId === 'codex' ? 'codex' : 'ccb',
  resolveBillingGoalUsageEngine: (engine?: string): 'cursor' | 'codex' => engine === 'cursor' ? 'cursor' : 'codex',
} as const

/** The CCB subprocess is the only engine available to synthetic jobs
 * without a dedicated master-admitted native provider route. */
export function supportsSyntheticSubprocess(engine: unknown): engine is 'ccb' {
  return engine === 'ccb'
}

/** Grok alone requires an execution descriptor bound to the route token. */
export function requiresDelegateRouteProof(engine: unknown): engine is 'grok' {
  return engine === 'grok'
}

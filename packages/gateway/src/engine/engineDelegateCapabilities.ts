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

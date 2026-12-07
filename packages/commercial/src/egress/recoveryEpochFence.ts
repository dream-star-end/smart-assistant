/**
 * OCV5-961 — Egress-side same-epoch remote-pool recovery observer.
 *
 * Chains onto `ModelCatalogCache.onRebuild` so background `model_catalog_changed` rebuilds
 * triggered by pure remote-pool auto-recoveries (`pool_auto_disabled: true -> false`,
 * `disabled -> active` without bumping `model_security_epoch`) preserve bounded same-epoch
 * predecessor snapshots for `modelAuthorityGate`. Any epoch advance or tightening/disable
 * immediately clears prior snapshots (fail-closed).
 */
import type { ModelCatalogCache, ModelCatalogSnapshot } from '../billing/modelCatalog.js'
import {
  type SameEpochRecoveryHistory,
  getOrCreateRecoveryHistory,
} from '../http/proxy/modelAuthorityGate.js'

export interface RecoveryEpochHistoryHandle {
  readonly history: SameEpochRecoveryHistory
  readonly detach: () => void
}

export function attachRecoveryEpochHistory(
  catalog: Pick<ModelCatalogCache, 'assertFresh' | 'peek' | 'onRebuild'>,
): RecoveryEpochHistoryHandle {
  const history = getOrCreateRecoveryHistory(catalog)
  history.observe(catalog.peek())

  const prevOnRebuild = catalog.onRebuild
  const wrappedOnRebuild = (snapshot: ModelCatalogSnapshot): void => {
    history.observe(snapshot)
    prevOnRebuild(snapshot)
  }
  catalog.onRebuild = wrappedOnRebuild

  return {
    history,
    detach: () => {
      if (catalog.onRebuild === wrappedOnRebuild) {
        catalog.onRebuild = prevOnRebuild
      }
    },
  }
}

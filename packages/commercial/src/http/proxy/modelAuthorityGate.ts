/**
 * HTTP compatibility endpoint. The native turn receipt paths and proxy requests
 * must observe identical rejection classes and the same per-catalog history.
 */
export {
  AUTHORITY_HEADER, TURN_LEASE_HEADER, LOCAL_CATALOG_HEADER, LOCAL_CATALOG_KIND,
  encodeLocalCatalogToken, parseLocalCatalogToken, ModelGateReject,
  isPureRemotePoolRecoveryTransition, SameEpochRecoveryHistory, getOrCreateRecoveryHistory,
  enforceModelAuthority, enforceRemoteNativeModelAuthority,
  type AuthorityKind, type LocalCatalogToken, type GateRejectKind,
  type ModelAuthorityDecision, type CatalogSource, type EnforceArgs,
} from "../../providers/modelRequestAuthority.js";

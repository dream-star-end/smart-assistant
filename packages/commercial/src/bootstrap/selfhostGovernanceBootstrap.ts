/**
 * OCV5-914 — Selfhost governance service composition helper (L6 commercial-bootstrap).
 * Prod (`deployEnv=prod`) instances strictly receive `undefined` (routes fail-closed 404).
 */
import {
  createSelfhostGovernanceService,
  type SelfhostGovernanceService,
} from "../admin/selfhostGovernanceService.js";
import { isDogfoodEnv, type DeployEnvIdentityLike } from "../flavor/assertFlavor.js";
import { loadSelfhostGovernanceEnvConfig } from "../runtimeCapabilities.js";

export function createOptionalSelfhostGovernance(
  runtimeChannel: string,
  flavorIdentity: DeployEnvIdentityLike,
): SelfhostGovernanceService | undefined {
  if (runtimeChannel !== "v5" || !isDogfoodEnv(flavorIdentity)) {
    return undefined;
  }
  return createSelfhostGovernanceService(loadSelfhostGovernanceEnvConfig());
}

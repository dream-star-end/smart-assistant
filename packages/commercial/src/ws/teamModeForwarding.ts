import {
  DEFAULT_CODEX_ENGINE_MODEL,
  normalizeCollabMode,
  type CodexEngineModelId,
} from "@openclaude/protocol";
import { resolveAuthorizedTeamLeaderModel } from "../billing/modelCatalogTeamLeader.js";

export { LEGACY_TEAM_LEADER_FALLBACK_MODEL, resolveAuthorizedTeamLeaderModel } from "../billing/modelCatalogTeamLeader.js";

/**
 * Resolve whether an inbound frame requests team mode, honoring four-state
 * `collabMode` precedence over legacy `teamMode` / `swarmMode` booleans.
 */
export function isTeamCollabTurn(frame: {
  collabMode?: unknown;
  teamMode?: unknown;
  swarmMode?: unknown;
}): boolean {
  return normalizeCollabMode(frame) === "team";
}

export function resolveBridgeTeamLeaderModel(
  pricing: { get(modelId: string): { enabled?: boolean } | null | undefined } | undefined,
  checker: { isAllowed(modelId: string): boolean } | null,
): CodexEngineModelId {
  if (checker === null) return DEFAULT_CODEX_ENGINE_MODEL;
  return resolveAuthorizedTeamLeaderModel(
    (m) => (pricing ? Boolean(pricing.get(m)?.enabled) : true) && checker.isAllowed(m),
  );
}

/**
 * Apply only when a team turn has neither an explicit `frame.model` nor a
 * resolved agent/session model and therefore falls back to the authorized
 * team leader model. Preserves any explicit `agentId` and `effortLevel`.
 */
export function applyTeamLeaderForwarding(
  frame: Record<string, unknown>,
  model: string = DEFAULT_CODEX_ENGINE_MODEL,
): void {
  if (typeof frame.model !== "string" || frame.model.trim() === "") {
    frame.model = model;
  }
  if (typeof frame.agentId !== "string" || frame.agentId.trim() === "") {
    frame.agentId = "main";
  }
}

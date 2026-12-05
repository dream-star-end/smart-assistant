import {
  DEFAULT_CODEX_ENGINE_MODEL,
  normalizeCollabMode,
  type CodexEngineModelId,
} from "@openclaude/protocol";

export const LEGACY_TEAM_LEADER_FALLBACK_MODEL: CodexEngineModelId = "gpt-6-astra";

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

/**
 * Prefer DEFAULT_CODEX_ENGINE_MODEL; only during staggered rollout when it is
 * not yet user-allowed while the legacy Codex leader remains active/allowed,
 * fall back to gpt-6-astra so non-admin teamMode turns keep working.
 */
export function resolveAuthorizedTeamLeaderModel(
  isAllowed: ((modelId: string) => boolean) | null | undefined,
): CodexEngineModelId {
  if (
    isAllowed &&
    !isAllowed(DEFAULT_CODEX_ENGINE_MODEL) &&
    isAllowed(LEGACY_TEAM_LEADER_FALLBACK_MODEL)
  ) {
    return LEGACY_TEAM_LEADER_FALLBACK_MODEL;
  }
  return DEFAULT_CODEX_ENGINE_MODEL;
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

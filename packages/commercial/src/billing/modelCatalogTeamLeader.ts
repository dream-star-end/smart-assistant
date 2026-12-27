import { DEFAULT_CODEX_ENGINE_MODEL, type CodexEngineModelId } from "@openclaude/protocol";
import { LEGACY_TEAM_LEADER_FALLBACK_MODEL } from "../platformDefaults.js";

export { LEGACY_TEAM_LEADER_FALLBACK_MODEL };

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

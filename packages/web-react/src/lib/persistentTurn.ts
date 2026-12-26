import { isCodexLocalPersistentModel } from "@openclaude/protocol/browser";
import { parsePlatformReasoningEffort } from "@openclaude/protocol/engineModels";
import type { ChatRoutingSnapshot } from "./chat/model";
import { codexTurnModel } from "./modelPreferences";
import type { PublicModel } from "./types";

/** Keep Persistent out of preference, preheat, and delegated effort lists. */
export function canRunPersistent(model: PublicModel | null | undefined, mode: string, speed?: string | null) {
  return !speed && (mode === "solo" || mode === "team" || mode === "swarm") &&
    isCodexLocalPersistentModel(codexTurnModel(model, "persistent"));
}

/** Preserve one-turn persistent effort on explicit replay without mutating saved preferences. */
export function replayEffort(routing: ChatRoutingSnapshot) {
  if (routing.effortLevel === "persistent") {
    return { effortLevel: "persistent" as const };
  }
  return { effortLevel: routing.effortLevel === null ? null : parsePlatformReasoningEffort(routing.effortLevel) };
}

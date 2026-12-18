import { isCodexLocalPersistentModel } from "@openclaude/protocol/browser";
import { parsePlatformReasoningEffort } from "@openclaude/protocol/engineModels";
import type { ChatRoutingSnapshot } from "./chat/model";
import type { PublicModel } from "./types";

/** Keep Persistent out of preference, preheat, and delegated effort lists. */
export function canRunPersistent(model: PublicModel | null | undefined, mode: string, speed?: string | null) {
  return !speed && (mode === "solo" || mode === "team" || mode === "swarm") &&
    model?.engine === "codex" && model.placement !== "remote_pool" && !model.degraded && isCodexLocalPersistentModel(model.id);
}

/** The gateway rejects missing limits. Never substitute a fresh or larger budget. */
export function replayEffort(routing: ChatRoutingSnapshot) {
  if (routing.effortLevel === "persistent") {
    return { effortLevel: "persistent" as const, persistentLimits: routing.persistentLimits };
  }
  return { effortLevel: routing.effortLevel === null ? null : parsePlatformReasoningEffort(routing.effortLevel) };
}

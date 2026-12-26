import { parsePlatformReasoningEffort } from "@openclaude/protocol/engineModels";
import type { ChatRoutingSnapshot } from "./chat/model";
import { supportsTurnEffort } from "./turnEffortCapabilities";
import type { PublicModel } from "./types";

/** Keep Persistent out of preference, preheat, and delegated effort lists. */
export function canRunPersistent(model: PublicModel | null | undefined, mode: string, speed?: string | null) {
  return !speed && (mode === "solo" || mode === "team" || mode === "swarm") &&
    model?.placement !== "remote_pool" && !model?.degraded && supportsTurnEffort(model, "persistent");
}

/** Preserve one-turn persistent effort on explicit replay without mutating saved preferences. */
export function replayEffort(routing: ChatRoutingSnapshot) {
  if (routing.effortLevel === "persistent") {
    return { effortLevel: "persistent" as const };
  }
  return { effortLevel: routing.effortLevel === null ? null : parsePlatformReasoningEffort(routing.effortLevel) };
}

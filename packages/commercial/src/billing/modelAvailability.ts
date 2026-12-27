import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FlavorIdentity } from "../flavor/assertFlavor.js";
import { initializeModelAvailability } from "../configRegistry/modelAvailability.js";

export {
  isLocalAnthropicClaudeModelId,
  isLocalCcDisabled,
  isSelfhostLocalCcDisabled,
  isGrokEnabled,
  modelAvailableByPolicy,
  modelAvailableForIdentity,
  isModelAvailable,
} from "../configRegistry/modelAvailability.js";

/** Sealed bootstrap entry: read only the policy in the verified release.
 * The registry calls this reader solely for the selfhost legacy fallback. */
export function configureModelAvailability(identity: FlavorIdentity): void {
  initializeModelAvailability(identity, (manifestPath) => {
    const file = join(dirname(manifestPath), "deploy/v5-selfhost/model-availability.json");
    const policy: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!policy || typeof policy !== "object" || !("grokEnabled" in policy) ||
        typeof policy.grokEnabled !== "boolean") {
      throw new Error("Selfhost model policy requires boolean grokEnabled");
    }
    return policy.grokEnabled;
  });
}

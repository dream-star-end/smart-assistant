import {
  isCodexLocalPersistentModel,
  isCodexLocalUltraModel,
  isCodexManagedProbeModel,
} from "@openclaude/protocol/engineModels";
import type { PublicModel } from "./types";

type TurnEffort = "sessionUltra" | "managedProbe" | "persistent";
type Engine = NonNullable<PublicModel["engine"]>;
type Eligibility = Record<TurnEffort, (id: string) => boolean>;

// Protocol owns each distinct cohort. These are not interchangeable: a managed
// one-turn offer, a session setting and persistent execution have different IDs.
// Keep the model catalog out of lightweight display hints and never infer an
// execution engine from a fallback ID. Scope, speed and consent remain caller-owned.
const TURN_EFFORTS: Partial<Record<Engine, Eligibility>> = {
  codex: {
    sessionUltra: isCodexLocalUltraModel,
    managedProbe: isCodexManagedProbeModel,
    persistent: isCodexLocalPersistentModel,
  },
};

export function supportsTurnEffort(
  model: { id: string; engine?: string } | null | undefined,
  effort: TurnEffort,
): boolean {
  if (!model || typeof model.engine !== "string" || !Object.hasOwn(TURN_EFFORTS, model.engine)) return false;
  return TURN_EFFORTS[model.engine as Engine]?.[effort](model.id) ?? false;
}

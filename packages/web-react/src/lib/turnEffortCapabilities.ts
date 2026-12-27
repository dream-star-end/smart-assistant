import {
  isCodexLocalPersistentModel,
  isCodexLocalUltraModel,
  isCodexManagedProbeModel,
  remoteCodexBaseId,
} from "@openclaude/protocol/engineModels";
import { isRemotePoolModel } from "./modelExecutionEnv";
import type { PublicModel } from "./types";

type TurnEffort = "sessionUltra" | "managedProbe" | "persistent";
type Engine = NonNullable<PublicModel["engine"]>;
type TurnModel = Pick<PublicModel, "id" | "placement" | "degraded" | "remote_codex_options"> & { engine?: string };
type Eligibility = Record<TurnEffort, (id: string) => boolean> & {
  remoteBaseId: (id: string) => string | undefined;
};

// Protocol owns each distinct cohort. These are not interchangeable: a managed
// one-turn offer, a session setting and persistent execution have different IDs.
// Keep the model catalog out of lightweight display hints and never infer an
// execution engine from a fallback ID. Scope, speed and consent remain caller-owned.
const TURN_EFFORTS: Partial<Record<Engine, Eligibility>> = {
  codex: {
    sessionUltra: isCodexLocalUltraModel,
    managedProbe: isCodexManagedProbeModel,
    persistent: isCodexLocalPersistentModel,
    remoteBaseId: remoteCodexBaseId,
  },
};

function policyFor(model: TurnModel): Eligibility | undefined {
  const engine = model.engine;
  if (model.degraded || typeof engine !== "string" || !Object.hasOwn(TURN_EFFORTS, engine)) return undefined;
  return TURN_EFFORTS[engine as Engine];
}

/** A projected remote sibling can be checked against a cohort; it is never a route or a grant. */
export function remoteTurnBaseId(model: TurnModel): string | undefined {
  return model.placement === "remote_pool" ? policyFor(model)?.remoteBaseId(model.id) : undefined;
}

export function codexTurnModel(
  model: TurnModel | null | undefined,
  option: "ultra" | "persistent",
): string | undefined {
  if (!model) return undefined;
  if (!isRemotePoolModel(model)) return policyFor(model) ? model.id : undefined;
  return model.remote_codex_options?.[option] === true ? remoteTurnBaseId(model) : undefined;
}

export function supportsTurnEffort(
  model: TurnModel | null | undefined,
  effort: TurnEffort,
): boolean {
  if (!model) return false;
  const policy = policyFor(model);
  if (!policy) return false;
  // Managed one-turn offers use the exact model, never an inherited remote cohort.
  if (effort === "managedProbe") return !isRemotePoolModel(model) && policy.managedProbe(model.id);
  const id = codexTurnModel(model, effort === "sessionUltra" ? "ultra" : "persistent");
  return id !== undefined && policy[effort](id);
}

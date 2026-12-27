import { resolveConfigWithLegacy } from "./legacyCompat.js";

export function isSelfhostEgressFlavor(env: NodeJS.ProcessEnv): boolean {
  return env.SELFHOST_CURSOR_EGRESS === "1" || env.OC_SELFHOST_CURSOR_EGRESS === "1";
}

/** A request pins its environment, not resolved values. Keep the original
 * object for the registry's process-vs-injected distinction, and expose only
 * the four deployment overrides to the policy enforcing the ceilings. */
export function boxCapacityInputs(env: NodeJS.ProcessEnv = process.env) {
  return {
    get profile() {
      return resolveConfigWithLegacy<"default" | "high-concurrency">(
        "box_egress_capacity_profile",
        () => (isSelfhostEgressFlavor(env) ? "high-concurrency" : undefined),
        { env },
      );
    },
    overrides: {
      get OC_BOX_MAX_RUNS_PER_ACCOUNT() { return env.OC_BOX_MAX_RUNS_PER_ACCOUNT; },
      get OC_BOX_MAX_RUNS_PER_USER() { return env.OC_BOX_MAX_RUNS_PER_USER; },
      get OC_BOX_PROXY_MAX_CONCURRENT() { return env.OC_BOX_PROXY_MAX_CONCURRENT; },
      get OC_BOX_PROXY_RATE_PER_MIN() { return env.OC_BOX_PROXY_RATE_PER_MIN; },
    },
  };
}

export type BoxCapacityInputs = ReturnType<typeof boxCapacityInputs>;

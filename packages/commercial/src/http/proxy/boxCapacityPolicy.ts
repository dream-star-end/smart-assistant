/** OCV5-297 Box capacity policy. One source for the in-process invocation
 * registry, the durable journal admission cap, and the Box proxy pool.
 *
 * Commercial defaults keep the previous single-run behavior and add no Box
 * proxy pool. The `high-concurrency` profile (ConfigRegistry `box_egress_capacity_profile`,
 * legacy `SELFHOST_CURSOR_EGRESS` flag while unset) allows ten concurrent Box sessions per
 * account. Every knob can be overridden by env within a fixed ceiling; an
 * invalid value is reported and ignored so a typo cannot stop egress startup.
 */
import { boxCapacityInputs, type BoxCapacityInputs } from "../../configRegistry/boxCapacity.js";
import { rootLogger } from "../../logging/logger.js";

const log = rootLogger.child({ subsys: "box-capacity" });

/** Hard ceiling for runs per account / per user. Not an env knob. */
export const BOX_RUNS_CEILING = 16;
const PROXY_CONCURRENCY_CEILING = 64;
const RATE_MIN = 30;
const RATE_MAX = 1200;

export interface BoxRunCapacity {
  readonly maxRunsPerAccount: number;
  readonly maxRunsPerUser: number;
}

export interface BoxCapacityPolicy extends BoxRunCapacity {
  /** Concurrent Box proxy requests per uid. Null keeps Box on the shared pool. */
  readonly proxyConcurrency: number | null;
  /** Box proxy requests per uid per minute. Null keeps the shared rate limit. */
  readonly proxyRatePerMinute: number | null;
}

const COMMERCIAL: BoxCapacityPolicy = {
  maxRunsPerAccount: 1, maxRunsPerUser: 1, proxyConcurrency: null, proxyRatePerMinute: null,
};
const HIGH_CONCURRENCY: BoxCapacityPolicy = {
  maxRunsPerAccount: 10, maxRunsPerUser: 10, proxyConcurrency: 20, proxyRatePerMinute: 120,
};

export { isSelfhostEgressFlavor } from "../../configRegistry/boxCapacity.js";

export function validRunCapacity(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1
    && (value as number) <= BOX_RUNS_CEILING;
}

function readInt(env: BoxCapacityInputs, name: keyof BoxCapacityInputs["overrides"], min: number, max: number,
  fallback: number | null): number | null {
  const raw = env.overrides[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = /^[0-9]{1,6}$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    log.error("box_capacity_env_invalid", { name, min, max, fallback });
    return fallback;
  }
  return value;
}

export function resolveBoxCapacityPolicy(env?: NodeJS.ProcessEnv): BoxCapacityPolicy {
  return resolveCapacity(boxCapacityInputs(env));
}

/** Keep the source selected at request start; resolve overrides after the await. */
export function boxCapacityReader(env?: NodeJS.ProcessEnv): () => BoxCapacityPolicy {
  const inputs = boxCapacityInputs(env);
  return () => resolveCapacity(inputs);
}

function resolveCapacity(env: BoxCapacityInputs): BoxCapacityPolicy {
  const profile = env.profile;
  const base = profile === "high-concurrency" ? HIGH_CONCURRENCY : COMMERCIAL;
  const maxRunsPerAccount = readInt(env, "OC_BOX_MAX_RUNS_PER_ACCOUNT", 1, BOX_RUNS_CEILING,
    base.maxRunsPerAccount)!;
  const maxRunsPerUser = readInt(env, "OC_BOX_MAX_RUNS_PER_USER", 1, BOX_RUNS_CEILING,
    base.maxRunsPerUser)!;
  const proxyConcurrency = readInt(env, "OC_BOX_PROXY_MAX_CONCURRENT", 1,
    PROXY_CONCURRENCY_CEILING, base.proxyConcurrency);
  const proxyRatePerMinute = readInt(env, "OC_BOX_PROXY_RATE_PER_MIN", RATE_MIN, RATE_MAX,
    base.proxyRatePerMinute);
  return { maxRunsPerAccount, maxRunsPerUser, proxyConcurrency, proxyRatePerMinute };
}

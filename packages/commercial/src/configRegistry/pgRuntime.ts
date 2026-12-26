/** PostgreSQL and tape L0 settings. Resolve on use, not at module initialization. */
import { createLimitRegistry } from "@openclaude/kernel";
const limits = createLimitRegistry();
limits.registerMany([
  {
    id: "commercial.pg_pool.default_pg_pool_max", value: 50,
    domain: "commercial.pg_pool", tier: "L2_budget", owner: "commercial-db",
    unit: "connections", onHit: "fail_loud",
    rationale: "Default pool ceiling when the operator provides no override",
  },
  {
    id: "commercial.pg_pool.min_pg_pool_max", value: 5,
    domain: "commercial.pg_pool", tier: "L2_budget", owner: "commercial-db",
    unit: "connections", onHit: "fail_loud",
    rationale: "Reserve concurrent query slots for web and background work",
  },
  {
    id: "commercial.pg_pool.max_pg_pool_max", value: 50,
    domain: "commercial.pg_pool", tier: "L2_budget", owner: "commercial-db",
    unit: "connections", onHit: "fail_loud",
    rationale: "Reject oversized pools to bound PostgreSQL connections per worker",
  },
]);

export const DEFAULT_PG_POOL_MAX = limits.resolve("commercial.pg_pool.default_pg_pool_max");
export const MIN_PG_POOL_MAX = limits.resolve("commercial.pg_pool.min_pg_pool_max");
export const MAX_PG_POOL_MAX = limits.resolve("commercial.pg_pool.max_pg_pool_max");

export function resolvePgPoolMax(
  envValue: string | number | undefined = process.env.COMMERCIAL_PG_POOL_MAX,
): number {
  if (envValue === undefined || envValue === "") return DEFAULT_PG_POOL_MAX;
  const raw = typeof envValue === "number" ? envValue : Number(String(envValue).trim());
  if (!Number.isInteger(raw) || raw < MIN_PG_POOL_MAX || raw > MAX_PG_POOL_MAX) {
    throw new RangeError(
      `COMMERCIAL_PG_POOL_MAX must be an integer in [${MIN_PG_POOL_MAX}, ${MAX_PG_POOL_MAX}], got ${String(envValue)}`,
    );
  }
  return raw;
}

/**
 * Emergency fallback switch: set COMMERCIAL_PG_LISTEN_HUB_DISABLED=1 to revert
 * pricing/modelCatalog to dedicated per-cache LISTEN clients.
 */
export function isSharedPgListenHubDisabled(
  envValue: string | undefined = process.env.COMMERCIAL_PG_LISTEN_HUB_DISABLED,
): boolean {
  return envValue === "1";
}

/**
 * Check whether tape write-side gzip compression is enabled.
 * Enabled by default; set COMMERCIAL_TAPE_COMPRESS_WRITE=0 (or false) to fall back to raw writes.
 */
export function isTapeCompressWriteEnabled(
  envValue: string | undefined = process.env.COMMERCIAL_TAPE_COMPRESS_WRITE,
): boolean {
  if (envValue === undefined) return true;
  const trimmed = envValue.trim().toLowerCase();
  return trimmed !== "0" && trimmed !== "false";
}

export function resolveTapeColdCasDir(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.COMMERCIAL_TAPE_COLD_CAS_DIR?.trim() || null;
}

/** Runner detection and CLI opt-in are separate signals, not migration authorization. */
export function hasMigrationRunnerTestEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.NODE_TEST_CONTEXT) || env.NODE_ENV === "test";
}

export function hasMigrationCliTestEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === "test" || Boolean(env.TEST_DATABASE_URL);
}

/** Runtime path/label normalization only; no path probing or module-load snapshots. */
import { createLimitRegistry } from "@openclaude/kernel";
import { basename as pathPosixBasename } from "node:path/posix";

export const DEFAULT_CC5_BASE_ROOT = "/run/oc-cc5-t1555u";

export function resolveCc5BaseRoot(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.OC_REMOTE_RELAY_BASE_ROOT?.trim();
  if (raw && raw.startsWith("/") && raw.length > 1 && !raw.split("/").includes("..")) {
    return raw.replace(/\/+$/, "");
  }
  return DEFAULT_CC5_BASE_ROOT;
}

const limits = createLimitRegistry();
limits.registerMany([
  {
    id: "commercial.turn_traces.max_runtime_release_chars", value: 160,
    domain: "commercial.turn_traces", tier: "L1_protocol", owner: "commercial-observability",
    unit: "chars", onHit: "truncate_with_ref",
    rationale: "Bound the stored label to migration 0235 while retaining the authoritative release path separately",
  },
]);

const MAX_RUNTIME_RELEASE_CHARS = limits.resolve("commercial.turn_traces.max_runtime_release_chars");

/**
 * Normalize a container runtime release label or `OC_RUNTIME_RELEASE` path to
 * the bounded string stored in `turn_traces.runtime_release` (<= 160 chars per
 * migration 0235 CHECK constraint).
 */
export function normalizeRuntimeRelease(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const label = trimmed.startsWith("/")
    ? pathPosixBasename(trimmed.replace(/\/+$/, ""))
    : trimmed;
  if (label.length === 0 || label === "/") return null;
  return label.slice(0, MAX_RUNTIME_RELEASE_CHARS);
}

export function resolveRuntimeRelease(
  explicit?: string | null,
  envRelease: string | undefined = process.env.OC_RUNTIME_RELEASE,
): string | null {
  return normalizeRuntimeRelease(explicit) ?? normalizeRuntimeRelease(envRelease);
}

/** Unknown values keep the marketplace's legacy disabled behavior.
 * Do not use this display/feature selector for container ownership. */
export function resolveMarketplaceChannel(env: NodeJS.ProcessEnv = process.env): string {
  return env.OC_RUNTIME_CHANNEL?.trim() || "v3";
}

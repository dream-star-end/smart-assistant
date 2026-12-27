/** Preserve ConfigRegistry provenance: injected envs are used by isolated
 * setups; in the running master, the registry (including DB overrides) wins. */
import { configRegistry, resolveConfigWithLegacy } from "./index.js";

/**
 * Personal V5 selfhost opt-in: enable automatic continuation for `SERVICE_RESTART`
 * turns whose owning docker container is authoritatively confirmed vanished/replaced
 * in PG. Disabled unless `service_restart_auto_continue` is set (or the legacy selfhost default applies).
 */
export function resolveConfirmedContainerRebuildAutoResumeEnabled(
  flavorIdentity: { readonly status: string; readonly flavor?: string },
  runtimeChannel: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (runtimeChannel !== "v5") return false;
  // OCV5-1166: ConfigRegistry `service_restart_auto_continue` is authoritative; while unset the legacy
  // selfhost-flavor default (opt-out via OC_SELFHOST_CONTAINER_REBUILD_AUTO_RESUME=0) applies.
  return resolveConfigWithLegacy<boolean>(
    "service_restart_auto_continue",
    () => (flavorIdentity.status === "ok" && flavorIdentity.flavor === "selfhost"
      ? env.OC_SELFHOST_CONTAINER_REBUILD_AUTO_RESUME !== "0"
      : undefined),
    { env },
  );
}

export function parseSchedulerIntervalMs(
  rawValue: string | undefined,
  minMs: number,
  fallbackMs: number,
): number {
  const raw = Number(rawValue);
  return Number.isFinite(raw) && raw >= minMs ? raw : fallbackMs;
}

export function isIdleSweepEnabled(env: NodeJS.ProcessEnv): boolean {
  return env !== process.env
    ? env.OC_IDLE_SWEEP_DISABLED !== "1"
    : configRegistry.get<boolean>("idle_sweep_enabled");
}

export function isProviderHealthDisabled(env: NodeJS.ProcessEnv): boolean {
  return env !== process.env
    ? env.OC_PROVIDER_HEALTH_DISABLED === "1"
    : configRegistry.get<boolean>("provider_health_disabled");
}

// Read separately: disabled schedulers never resolve the interval.
export function resolveProviderHealthIntervalMs(env: NodeJS.ProcessEnv): number {
  return env !== process.env
    ? parseSchedulerIntervalMs(env.OC_PROVIDER_HEALTH_INTERVAL_MS, 10_000, 60_000)
    : Math.max(10_000, configRegistry.get<number>("provider_health_interval_ms"));
}

/** Keep process registry overrides separate from isolated caller settings. */
export function isSystemActionsEnabled(env: NodeJS.ProcessEnv): boolean {
  return env !== process.env
    ? env.OC_SYSTEM_ACTIONS_ENABLED === "1"
    : configRegistry.get<boolean>("system_actions_enabled");
}

/** Only an isolated injected source bypasses the live database-backed switch. */
export function communityBlogEnabled(env?: NodeJS.ProcessEnv): boolean {
  if (env !== undefined && env !== process.env) {
    const raw = env.OC_COMMUNITY_BLOG_ENABLED?.trim().toLowerCase()
    return raw === '1' || raw === 'true'
  }
  return configRegistry.get<boolean>('community_blog_enabled')
}

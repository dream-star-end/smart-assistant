/**
 * P1 desktop virtual container feature flags.
 *
 * env 关 → settings 无权打开(fail-closed, L0 gate `OC_DESKTOP_VIRTUAL_CONTAINER=1`)。
 * 统一由 ConfigRegistry + ConfigSyncBus 内存热同步驱动（零 30s TTL 漂移）。
 */

import { configRegistry } from "../configRegistry/index.js";

export const DESKTOP_APP_ID = "chat.claudeai.clarvy";
export const DESKTOP_SPIFFE_PREFIX = "spiffe://openclaude/desktop-device/";
export const DESKTOP_TOKEN_TTL_SEC = 3600;
export const DESKTOP_ENROLL_TTL_MS = 10 * 60 * 1000;
export const DESKTOP_PENDING_GLOBAL_CAP = 10_000;
export const DESKTOP_PENDING_IP_CAP = 20;
export const DESKTOP_IDENTITY_PUBLIC_MESSAGE = "container identity verification failed";

export interface DesktopFlagSnapshot {
  /** OC_DESKTOP_VIRTUAL_CONTAINER === "1" */
  envEnabled: boolean;
  /** OC_DESKTOP_KIND_KILLSWITCH === "1" */
  killSwitch: boolean;
  /** system_settings.desktop_virtual_container */
  settingsOn: boolean;
  allowlist: readonly number[];
  /** True when desktop_allowlist contains "*" (all active users entitled). */
  allowAll?: boolean;
  /** env on AND settings on */
  assembled: boolean;
}

type SettingsLoader = () => Promise<{
  settingsOn: boolean;
  allowlist: readonly number[];
  allowAll?: boolean;
}>;

let loader: SettingsLoader | null = null;

export function readDesktopEnvFlags(env?: NodeJS.ProcessEnv): {
  envEnabled: boolean;
  killSwitch: boolean;
  simEnroll: boolean;
} {
  if (env) {
    return {
      envEnabled: env.OC_DESKTOP_VIRTUAL_CONTAINER === "1",
      killSwitch: env.OC_DESKTOP_KIND_KILLSWITCH === "1",
      simEnroll: env.OC_DESKTOP_SIM_ENROLL === "1" || env.NODE_ENV === "test",
    };
  }
  return {
    envEnabled: configRegistry.get<string | undefined>("OC_DESKTOP_VIRTUAL_CONTAINER") === "1",
    killSwitch: configRegistry.get<string | undefined>("OC_DESKTOP_KIND_KILLSWITCH") === "1",
    simEnroll:
      configRegistry.get<string | undefined>("OC_DESKTOP_SIM_ENROLL") === "1" ||
      configRegistry.get<string | undefined>("NODE_ENV") === "test",
  };
}

export function setDesktopSettingsLoader(fn: SettingsLoader | null): void {
  loader = fn;
}

export function resetDesktopFlagCache(): void {
  // No-op: production reads directly from ConfigRegistry + ConfigSyncBus in-memory snapshot.
}

async function loadSettings(): Promise<{
  settingsOn: boolean;
  allowlist: readonly number[];
  allowAll: boolean;
}> {
  if (loader) {
    const loaded = await loader();
    return { ...loaded, allowAll: loaded.allowAll === true };
  }
  const settingsOn = configRegistry.get<boolean>("desktop_virtual_container") === true;
  const rawList = configRegistry.get<string[]>("desktop_allowlist");
  const allowAll = Array.isArray(rawList) && rawList.some((v) => typeof v === "string" && v.trim() === "*");
  const allowlist = Array.isArray(rawList)
    ? rawList.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0)
    : [];
  return { settingsOn, allowlist, allowAll };
}

export async function getDesktopFlagSnapshot(_now = Date.now()): Promise<DesktopFlagSnapshot> {
  const env = readDesktopEnvFlags();
  const settings = env.envEnabled
    ? await loadSettings()
    : { settingsOn: false, allowlist: [] as const, allowAll: false };
  return {
    envEnabled: env.envEnabled,
    killSwitch: env.killSwitch,
    settingsOn: settings.settingsOn,
    allowlist: settings.allowlist,
    allowAll: settings.allowAll,
    assembled: env.envEnabled && settings.settingsOn,
  };
}

export function isSimEnrollAllowed(platform: string, env?: NodeJS.ProcessEnv): boolean {
  if (platform !== "sim") return true;
  return readDesktopEnvFlags(env).simEnroll;
}

export function isDesktopEntitled(
  uid: number,
  role: string,
  allowlist: readonly number[],
  allowAll = false,
): boolean {
  if (role === "admin") return true;
  if (allowAll === true) return true;
  return allowlist.includes(uid);
}

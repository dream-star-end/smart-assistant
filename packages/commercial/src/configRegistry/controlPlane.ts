import type { CommercialConfig } from "../config.js";
import { commercialBootChannel } from "./bootSettings.js";
import { configRegistry } from "./registry.js";

/**
 * 控制面 leader 判定(单一权威,可测)。返回 true = 本实例是控制面 leader
 * (controlPlaneEnabled),运行 shared 域后台 mutator。
 *
 * 判定优先级:
 *   - OC_CONTROL_PLANE_LEADER="1" → leader(true)
 *   - OC_CONTROL_PLANE_LEADER="0" → follower(false,应急 kill-switch)
 *   - 未设 → 回落旧 channel 派生:runtimeChannel==="v5" → follower;其它 channel(v3)→ 默认 leader,
 *     除非 COMMERCIAL_CONTROL_PLANE_DISABLED=1。
 */
export function resolveControlPlaneLeader(
  env: Record<string, string | undefined>,
  runtimeChannel: string,
): boolean {
  const explicit = env.OC_CONTROL_PLANE_LEADER?.trim();
  if (explicit === "1") return true;
  if (explicit === "0") return false;
  if (runtimeChannel === "v5") return false;
  if (env !== process.env) {
    return env.COMMERCIAL_CONTROL_PLANE_DISABLED !== "1";
  }
  return !configRegistry.get<boolean>("commercial_control_plane_disabled");
}

export function isProcessControlPlaneLeader(runtimeChannel: string): boolean {
  return resolveControlPlaneLeader(process.env, runtimeChannel);
}

/**
 * The channel and leader decision must be identical before and after the
 * migration barrier. Bind the module environment only once that barrier has
 * completed: the registry distinguishes the real process from injected maps
 * by identity (a copy would silently disable database overrides).
 */
export function commercialRegistrationPlan(cfg: CommercialConfig) {
  const runtimeChannel = commercialBootChannel();
  const controlPlaneEnabled = isProcessControlPlaneLeader(runtimeChannel);
  return {
    runtimeChannel,
    controlPlaneEnabled,
    moduleSettings(autoMigrateEffective: boolean) {
      return { cfg, runtimeChannel, controlPlaneEnabled, autoMigrateEffective, env: process.env };
    },
  };
}

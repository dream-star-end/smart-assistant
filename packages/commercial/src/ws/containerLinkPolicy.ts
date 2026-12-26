import { containerLinkOverride } from "../configRegistry/experienceSettings.js";
import { flavorToDeployEnv, isFlavor, type DeployEnv, type Flavor } from "../flavor/assertFlavor.js";

/** Only the boot-verified flavor supplies the default; runtime channel is shared. */
export function containerLinkEnabled(flavorOrEnv?: Flavor | DeployEnv, env?: NodeJS.ProcessEnv): boolean {
  const override = containerLinkOverride(env);
  if (override !== undefined) return override;
  // Default-on only for a proven dogfood env (legacy flavor=selfhost maps to dogfood).
  const deployEnv = isFlavor(flavorOrEnv) ? flavorToDeployEnv(flavorOrEnv) : flavorOrEnv;
  return deployEnv === "dogfood";
}

/** Transport / engine traffic is not a browser subscription for idleSweep. */
export function hasBrowserActivity(detached: boolean, readyState: number): boolean {
  return !detached && readyState === 1;
}

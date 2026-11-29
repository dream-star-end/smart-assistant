/**
 * CCB baseline readiness resolution and startup logging for V3/V5 runtime supervisor.
 * Extracted from runtimeSupervisorBootstrap.ts (OCV5-944) to preserve module size hygiene.
 */
import {
  DEFAULT_V3_CCB_BASELINE_DIR,
  resolveCcbBaselineMounts,
  type V3RuntimeTuple,
} from "../agent-sandbox/index.js";
import { rootLogger } from "../logging/logger.js";

function isOptionalFlagEnabled(raw: string | undefined): boolean {
  const normalized = raw?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function resolveCcbBaselineReadinessForTuple(
  env: NodeJS.ProcessEnv,
  runtimeTuple: V3RuntimeTuple | undefined,
): {
  baselineDir: string;
  resolved: ReturnType<typeof resolveCcbBaselineMounts>;
  optionalFlagOn: boolean;
} {
  const baselineDir = env.OC_V3_CCB_BASELINE_DIR?.trim() || DEFAULT_V3_CCB_BASELINE_DIR;
  const resolved = resolveCcbBaselineMounts(baselineDir);
  const optionalFlagOn = isOptionalFlagEnabled(env.OC_V3_CCB_BASELINE_OPTIONAL);
  if (runtimeTuple) {
    runtimeTuple.ccbBaselineReady = Boolean(resolved) || optionalFlagOn;
    if (resolved) {
      runtimeTuple.skillsDirResolvedPath = resolved.skillsDirHostPath;
    }
  }
  return { baselineDir, resolved, optionalFlagOn };
}

export function logCcbBaselineStatus(
  baselineDir: string,
  resolved: ReturnType<typeof resolveCcbBaselineMounts>,
  optionalFlagOn: boolean,
): void {
  if (resolved) {
    rootLogger.info("[commercial] v3 ccb baseline ready", {
      baselineDir,
      claudeMd: resolved.claudeMdHostPath,
      skillsDir: resolved.skillsDirHostPath,
      optional: optionalFlagOn,
    });
  } else if (optionalFlagOn) {
    rootLogger.warn(
      "[commercial] v3 ccb baseline missing (OPTIONAL=1) — new containers will spawn WITHOUT platform guardrails",
      { baselineDir },
    );
  } else {
    rootLogger.error(
      "[commercial] v3 ccb baseline MISSING — next provisionV3Container will FAIL (fail-closed). Fix baseline rsync or set OC_V3_CCB_BASELINE_OPTIONAL=1 for dev only.",
      { baselineDir },
    );
  }
}

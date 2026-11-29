/**
 * CCB baseline readiness resolution and startup logging for V3/V5 runtime supervisor.
 * Extracted from runtimeSupervisorBootstrap.ts (OCV5-944) to preserve module size hygiene.
 */
import {
  DEFAULT_V3_CCB_BASELINE_DIR,
  resolveCcbBaselineMounts,
  type V3RuntimeTuple,
} from "../agent-sandbox/index.js";
import { markContainerStopTainted } from "../dispatch/containerStopFence.js";
import { rootLogger } from "../logging/logger.js";
import { getRuntimeChannel } from "../runtimeChannel.js";

export async function hydrateDurableRetiringContainers(
  pool: { query: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }> },
  log: {
    info?: (msg: string, meta?: Record<string, unknown>) => void;
    warn?: (msg: string, meta?: Record<string, unknown>) => void;
  } = rootLogger,
): Promise<number> {
  try {
    const r = await pool.query<{ id: string }>(
      `SELECT id::text AS id
         FROM agent_containers
        WHERE state = 'active'
          AND runtime_channel = $1::text
          AND runtime_kind = 'docker'
          AND update_required = true`,
      [getRuntimeChannel()],
    );
    for (const row of r.rows) {
      markContainerStopTainted(Number.parseInt(row.id, 10));
    }
    if (r.rows.length > 0) {
      log.info?.("[commercial] hydrated durable retiring container stop fences", {
        count: r.rows.length,
      });
    }
    return r.rows.length;
  } catch (err) {
    log.warn?.("[commercial] durable retiring container fence hydration failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}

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

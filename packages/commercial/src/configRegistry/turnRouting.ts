/** Master turn routing switches. The exact legacy spellings differ per flag.
 * These decisions are made per turn and also accept explicitly supplied environments.
 */
export function isMasterEngineLocalTurnExempt(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_SELFHOST_ENGINE_LOCAL_TURNS === "1";
}

export function isMasterAntigravityFailoverEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.OC_ANTIGRAVITY_FAILOVER ?? "").trim().toLowerCase();
  if (raw === "0" || raw === "off" || raw === "false") return false;
  if (raw === "1" || raw === "on" || raw === "true") return true;
  return isMasterEngineLocalTurnExempt(env);
}

/**
 * OCV5-1146 (P0-2b): Feature flag controlling PG-only migration install convergence.
 * Defaults to enabled; set `OC_V5_PG_ONLY_MIGRATION_INSTALL=0` for immediate rollback
 * to the legacy in-memory `pendingMigrationInstalls` Map gate.
 */
export function isPgOnlyMigrationInstallEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_V5_PG_ONLY_MIGRATION_INSTALL !== "0";
}

/**
 * Env rollback switch: set `OC_V5_PERSIST_BACKLOG_PROBE=0` to revert
 * `turnDispatchReconciler` to the legacy `persistBacklogUndetermined: false` behavior.
 */
export function isPersistBacklogProbeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_V5_PERSIST_BACKLOG_PROBE !== "0";
}

export function isRoundtableRuntimeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OPENCLAUDE_ROUNDTABLE_RUNTIME !== "0";
}

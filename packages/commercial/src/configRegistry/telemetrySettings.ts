/** Keep telemetry settings live for emergency rollback. */
export function metricRollupsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_DURABLE_METRIC_ROLLUPS === "1";
}

/** Keep whitespace and explicit empty strings; only bound label sizes for storage. */
export function metricRollupLabels(env: NodeJS.ProcessEnv = process.env) {
  return {
    instanceId: (env.OC_INSTANCE_ID ?? "unknown").slice(0, 128),
    slot: (env.OC_SLOT ?? "unknown").slice(0, 32),
    component: env.OC_EGRESS_PROCESS === "1" ? "egress" : "master",
  } as const;
}

/** The sweeper still validates table names against its explicit registry. */
export function retentionOverrides(env: NodeJS.ProcessEnv = process.env): string {
  return env.COMMERCIAL_AUDIT_RETENTION_OVERRIDES ?? "";
}

export function metricsScrapeBearer(env: NodeJS.ProcessEnv = process.env): string {
  return env.COMMERCIAL_METRICS_BEARER ?? ''
}

/** Shared master/egress health rollout. Do not sample, cache or start probes here. */
export function enforceProviderHealth(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_PROVIDER_HEALTH_ENFORCE === "1";
}

export function successSampleRate(): number {
  const raw = Number(process.env.OC_PROVIDER_HEALTH_SUCCESS_SAMPLE_RATE);
  if (!Number.isFinite(raw) || raw < 0 || raw > 1) return 0.1;
  return raw;
}

const DEFAULT_RECHECK_MS = 30 * 60_000;
export function configuredRecheckMs(): number {
  const raw = Number(process.env.OC_PROVIDER_QUOTA_RECHECK_MS);
  return Number.isFinite(raw) && raw >= 1_000 ? Math.floor(raw) : DEFAULT_RECHECK_MS;
}

function probeInterval(raw: string | undefined, fallbackMs: number, minMs: number): number {
  const n = Number(raw ?? fallbackMs);
  return Math.min(Math.max(Number.isFinite(n) && n > 0 ? n : fallbackMs, minMs), 3_600_000);
}

/** null means disabled; avoid consulting interval settings in that case. */
export function latencyProbeIntervalMs(env: NodeJS.ProcessEnv = process.env): number | null {
  if (env.COMMERCIAL_LATENCY_PROBE_DISABLED === "1") return null;
  return probeInterval(env.COMMERCIAL_LATENCY_PROBE_INTERVAL_MS, 300_000, 30_000);
}

export function recoveryProbeIntervalMs(env: NodeJS.ProcessEnv = process.env): number | null {
  if (env.OC_PROVIDER_HEALTH_RECOVERY_PROBE_DISABLED === "1") return null;
  return probeInterval(env.OC_PROVIDER_HEALTH_RECOVERY_PROBE_INTERVAL_MS, 60_000, 15_000);
}

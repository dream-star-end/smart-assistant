/** The bridge owns its frame ceiling and minimum. Invalid values trigger its default. */
export function bridgeFrameBytesOverride(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OC_WS_MAX_PAYLOAD_BYTES?.trim();
  return raw && /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
}

/** The scheduler's lease floor and the WS bridge must parse the same session timeout. */
export function codexSessionDurationMs(fallback: number, raw = process.env.CODEX_SESSION_MAX_MS): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1000 ? n : fallback;
}

function drainDurationMs(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 50 ? n : fallback;
}

export function billingDrainDurationMs(fallback: number): number {
  return drainDurationMs(process.env.DRAIN_BILLING_MS, fallback);
}

export function dispatchDrainDurationMs(fallback: number, maxMs: number): number {
  return Math.min(drainDurationMs(process.env.OC_DISPATCH_DRAIN_MS, fallback), maxMs);
}

export function accountQuotaBackoffPct(
  fallback: number,
  raw = process.env.CLAUDE_ACCOUNT_QUOTA_BACKOFF_PCT,
): number {
  if (!raw || !/^[1-9]\d*$/.test(raw)) return fallback;
  const n = Number.parseInt(raw, 10);
  return n < 1 || n > 100 ? fallback : n;
}

export function maxConcurrentPerAccount(
  fallback: number,
  raw = process.env.CLAUDE_ACCOUNT_MAX_CONCURRENT,
): number {
  if (!raw || !/^[1-9]\d*$/.test(raw)) return fallback;
  return Number.parseInt(raw, 10);
}

/**
 * 解析 `ACCOUNT_SLOT_LEASE_TTL_MS`:纯正整数字符串(ms)才采用,否则 undefined(交 sanitize 回落)。
 */
export function parseSlotLeaseTtlEnv(
  raw: string | undefined = process.env.ACCOUNT_SLOT_LEASE_TTL_MS,
): number | undefined {
  if (!raw || !/^[1-9]\d*$/.test(raw)) return undefined
  const n = Number.parseInt(raw, 10)
  return Number.isSafeInteger(n) ? n : undefined
}

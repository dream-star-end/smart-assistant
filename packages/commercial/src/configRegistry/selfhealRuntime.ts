// ─── 数值 env 收口(B3)────────────────────────────────────────────────

function intEnv(name: string, def: number, min: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw >= min ? Math.trunc(raw) : def;
}

/** reconciler/sweeper tick 间隔(OC_SELFHEAL_TICK_MS,默认 10s,下限 2s)。 */
export function selfhealTickMs(): number {
  return intEnv("OC_SELFHEAL_TICK_MS", 10_000, 2_000);
}

/** 同 event_type 派单冷却(OC_SELFHEAL_REPAIR_COOLDOWN_MS,默认 30min;0=关)。 */
export function repairCooldownMs(): number {
  return intEnv("OC_SELFHEAL_REPAIR_COOLDOWN_MS", 30 * 60 * 1000, 0);
}

/** dispatched→ack 预算(OC_SELFHEAL_ACK_BUDGET_MS,默认 5min,下限 30s)。 */
export function ackBudgetMs(): number {
  return intEnv("OC_SELFHEAL_ACK_BUDGET_MS", 5 * 60 * 1000, 30_000);
}

/** 修复总预算(OC_SELFHEAL_TOTAL_BUDGET_MS,默认 90min,下限 60s)。 */
export function totalBudgetMs(): number {
  return intEnv("OC_SELFHEAL_TOTAL_BUDGET_MS", 90 * 60 * 1000, 60_000);
}

/** done/verify 后探测确认预算(OC_SELFHEAL_VERIFY_BUDGET_MS,默认 6min,下限 60s)。 */
export function verifyBudgetMs(): number {
  return intEnv("OC_SELFHEAL_VERIFY_BUDGET_MS", 6 * 60 * 1000, 60_000);
}

/** 入站自愈 webhook 最大请求体字节数(OC_SELFHEAL_MAX_BODY_BYTES,默认 8 KiB,下限 1 KiB)。 */
export function selfhealWebhookMaxBodyBytes(): number {
  return intEnv("OC_SELFHEAL_MAX_BODY_BYTES", 8 * 1024, 1024);
}

/** 入站自愈 webhook HMAC 共享密钥(OC_SELFHEAL_WEBHOOK_HMAC,为空表示未启用接收端)。 */
export function selfhealWebhookHmac(): string | undefined {
  const s = rawSelfhealWebhook()?.trim();
  return s && s.length > 0 ? s : undefined;
}

/** 派单总闸:默认视为禁用;仅 OC_SELFHEAL_DISPATCH_DISABLED 显式 '0'/'false' 才启用。 */
export function isSelfhealDispatchDisabled(): boolean {
  const v = (process.env.OC_SELFHEAL_DISPATCH_DISABLED ?? "1").trim().toLowerCase();
  return v !== "0" && v !== "false";
}


// Callers doing a byte-for-byte comparison must not receive a normalized secret.
export function rawSelfhealWebhook(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OC_SELFHEAL_WEBHOOK_HMAC;
}

export function selfhealMasterSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OC_SELFHEAL_MASTER_SECRET;
}

export function selfhealDispatchUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OC_SELFHEAL_DISPATCH_URL;
}

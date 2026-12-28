/** Shared status read for both web ingress and real-time chat. Caller-specific
 * authorization checks are intentionally not part of this process cache. */
import { createLimitRegistry } from "@openclaude/kernel";
import { getSystemSetting } from "./systemSettings.js";

// ─── 60s 进程内缓存 ───────────────────────────────────────────────────
let _cachedValue: boolean | null = null;
let _cachedAt = 0;
const maintenanceLimits = createLimitRegistry();
maintenanceLimits.register({
  id: "commercial.maintenance.status_cache_ttl_ms",
  domain: "commercial.maintenance", owner: "commercial-admin",
  value: 60_000, unit: "ms", tier: "L2_budget", onHit: "backpressure",
  rationale: "Bound maintenance status staleness to one minute while pooling HTTP and chat reads per process",
});
const CACHE_TTL_MS = maintenanceLimits.resolve("commercial.maintenance.status_cache_ttl_ms");

/**
 * 读 maintenance_mode 开关,60s 进程内缓存。
 *
 * 出错 fail-open:读取失败(DB 挂)→ false,避免维护模式误触发把站打挂。
 * 如果真想维护,admin 照常生效 DB 恢复后自然拿到 true。
 */
export async function isInMaintenance(): Promise<boolean> {
  const now = Date.now();
  if (_cachedValue !== null && now - _cachedAt < CACHE_TTL_MS) {
    return _cachedValue;
  }
  try {
    const r = await getSystemSetting("maintenance_mode");
    _cachedValue = r.value === true;
    _cachedAt = now;
    return _cachedValue;
  } catch {
    // DB 故障 → fail-open(别把网站关掉只因 DB hiccup)
    _cachedValue = false;
    _cachedAt = now;
    return false;
  }
}

/**
 * 清空缓存(测试用)。生产代码不应调,让 60s 自然过期即可。
 */
export function _clearMaintenanceCache(): void {
  _cachedValue = null;
  _cachedAt = 0;
}

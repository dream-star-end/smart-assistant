/**
 * v3 反关联根治 — 灰度型 feature flag 的运行时读取层(v1.0.207)。
 *
 * 把 `phase6_account_uuid_enforce` / `session_pin_mode` 从 commercial.env(restart
 * 才生效)迁到 `system_settings` 表(管理后台 admin UI 立即可改),需要解决
 * **热路径不能每请求一次 DB 读**的问题 — pickUpstream 是 chat request hot path,
 * 每秒几十~上百 QPS,直查 system_settings 即使 1-2ms 也累计浪费。
 *
 * 设计:
 *   - 单 key in-process 30s TTL cache(Map<SystemSettingKey, {value, expiresAt}>)
 *   - `getSessionPinMode()` / `getPhase6AccountUuidEnforce()` 作为 deps getter
 *     注入到 makeAnthropicProxyHandler,pickUpstream 入口 await 一次后冻结到局部
 *     常量(保留 scheduler.pick 与 hook 闭包同值的竞态防护设计,plan §5.5.4)
 *   - 管理后台 PUT /api/admin/settings/:key 成功后调 `invalidateRuntimeFlagsCache()`,
 *     本机进程立即看到新值;跨 master 进程走 30s TTL 自然收敛(KL 当前单 master prod,
 *     无跨进程问题。未来双活可再引入 LISTEN/NOTIFY)
 *
 * 为什么不放在 systemSettings.getSystemSetting 里加 cache:
 *   - 其它 key(maintenance_mode / allow_registration 等)的 admin 改动期待**立即**
 *     生效,不能容忍 30s 延迟。此处 cache 只针对灰度 flag,narrow scope。
 */

import { configRegistry } from "../configRegistry/index.js";
import type { SystemSettingKey, SystemSettingValue } from "./systemSettings.js";
import { DEFAULTS } from "./systemSettings.js";

const TTL_MS = 30_000;

type CacheEntry = { value: unknown; expiresAt: number };

const cache = new Map<SystemSettingKey, CacheEntry>();

/**
 * Internal seam — 测试通过 `__setReaderForTest(fakeReader)` 注入假的 DB 读取器,
 * 不需要 node:test 实验性 module mock。production 直接由 ConfigRegistry + ConfigSyncBus
 * 内存快照同步驱动（Master 与 Egress <200ms 收敛，零 30s TTL 漂移）。
 */
type Reader = <K extends SystemSettingKey>(
  key: K,
) => Promise<{ value: SystemSettingValue<K> }>;

let readerOverride: Reader | null = null;

async function readCached<K extends SystemSettingKey>(
  key: K,
): Promise<SystemSettingValue<K>> {
  if (!readerOverride) {
    return configRegistry.get<SystemSettingValue<K>>(key);
  }
  const now = Date.now();
  const entry = cache.get(key);
  if (entry && entry.expiresAt > now) {
    return entry.value as SystemSettingValue<K>;
  }
  let row: { value: SystemSettingValue<K> };
  try {
    row = await readerOverride(key);
  } catch {
    return DEFAULTS[key];
  }
  cache.set(key, { value: row.value, expiresAt: now + TTL_MS });
  return row.value;
}

export function getSessionPinMode(): Promise<SystemSettingValue<"session_pin_mode">> {
  return readCached("session_pin_mode");
}

export function getPhase6AccountUuidEnforce(): Promise<
  SystemSettingValue<"phase6_account_uuid_enforce">
> {
  return readCached("phase6_account_uuid_enforce");
}

export function invalidateRuntimeFlagsCache(): void {
  cache.clear();
}

export function __setReaderForTest(r: Reader | null): void {
  readerOverride = r;
}

export const __test_only_cache = cache;
export const __test_only_TTL_MS = TTL_MS;

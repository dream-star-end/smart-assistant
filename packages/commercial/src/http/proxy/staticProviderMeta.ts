import { findRouteProviderForModel, type StaticProviderId, type StaticProviderKeys } from "@openclaude/protocol";
import { PLATFORM_DEFAULT_MODEL } from "../../platformDefaults.js";

import { STATIC_PROVIDER_META, type StaticProviderCommercialMeta } from "../../types/staticProviderCommercial.js";
export { STATIC_PROVIDER_META, type StaticProviderCommercialMeta };

/**
 * fail-closed guard：若平台全局默认模型(PLATFORM_DEFAULT_MODEL)路由到某静态 key
 * provider，但生产 env 未配该 provider 的 key → **throw**，让 master 装配 internal proxy 的启动路径
 * loud fail，而非全员默认模型静默 503(Codex plan review #4)。
 *
 * 触发面限定：只在 master 装配 internal anthropic proxy / agent runtime 的启动路径调用一次。
 * unit test / external API-key proxy harness / 不装配 agent runtime 的本地进程不调用本函数，不受影响。
 *
 * 默认模型若走 OAuth(findRouteProviderForModel 返回 undefined)→ 无静态 key 依赖，直接放行。
 */
export function assertPlatformDefaultModelConfigured(cfg: {
  DEEPSEEK_API_KEY?: string;
  MINIMAX_TOKEN_PLAN_KEY?: string;
  ARK_CODING_PLAN_KEY?: string;
  ARK_AGENT_PLAN_KEY?: string;
  OPENCODE_GO_API_KEY?: string;
  MOONSHOT_CODING_PLAN_KEY?: string;
  BAILIAN_TOKEN_PLAN_KEY?: string;
  SCNET_TOKEN_PLAN_KEY?: string;
}, opts: {
  /** OCV5-424:服务池(pool_api_keys)里已有该 provider 的非停用成员也算已配置。 */
  apiKeyPoolConfigured?: (service: string) => boolean;
} = {}): void {
  const provider = findRouteProviderForModel(PLATFORM_DEFAULT_MODEL);
  if (!provider) return;
  const meta = STATIC_PROVIDER_META[provider.id];
  const key = cfg[meta.keyConfigField];
  if ((key === undefined || key.trim() === "") && opts.apiKeyPoolConfigured?.(provider.id) !== true) {
    throw new Error(
      `PLATFORM_DEFAULT_MODEL="${PLATFORM_DEFAULT_MODEL}" 路由到静态 provider "${provider.id}"，` +
        `但其 key(${meta.keyConfigField})未在生产 env 配置。拒绝启动 internal proxy(loud fail)，` +
        `避免全员默认模型静默 503。请先在 systemd EnvironmentFile 写入(旋转后的) ${meta.keyConfigField} 再部署。`,
    );
  }
}

/**
 * provider id → platform static key, derived from `keyConfigField` (OCV5-455). The one
 * mapping for the master proxy, the egress proxy/probers and the API-key pool import;
 * they used to hand-copy it, so each new provider had to be added in three places.
 * Blank or whitespace-only values are left out (treated as not configured).
 */
export function staticProviderKeysFromConfig(
  cfg: Partial<Record<StaticProviderCommercialMeta["keyConfigField"], string | undefined>>,
): StaticProviderKeys {
  const keys: StaticProviderKeys = {};
  for (const id of Object.keys(STATIC_PROVIDER_META) as StaticProviderId[]) {
    const raw = cfg[STATIC_PROVIDER_META[id].keyConfigField];
    if (typeof raw === "string" && raw.trim()) keys[id] = raw;
  }
  return keys;
}
